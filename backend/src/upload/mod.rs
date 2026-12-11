mod options;
mod partial;

use std::{
    fs::{self, File},
    io,
    path::{Path, PathBuf},
};

use axum::{
    Extension, Router,
    extract::{Path as RoutePath, Request, State},
    http::StatusCode as Status,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use tempfile::NamedTempFile;
use tokio::io::AsyncWriteExt;

use crate::{
    auth, framed, media,
    public::{self, Folder},
    security,
    server::{
        App, AppState, HttpError, HttpResult, RequestInfo, error, header_str, iso_at, iso_now,
        json_body, now_ms, number_setting, setting, setup_required,
    },
};
use options::Options;

const MAX_FILES: i64 = 20;
const MULTIPART_SLACK: i64 = 1024 * 1024;
const DRAIN_LIMIT: usize = 256 * 1024;
const FOLDER_DROP_RATE_LIMIT: u32 = 300;

pub(super) async fn drain_small_body(request: Request) {
    let content_length = header_str(request.headers(), "content-length")
        .parse::<usize>()
        .ok();
    if content_length.is_none_or(|len| len <= DRAIN_LIMIT) {
        let _ = tokio::time::timeout(
            std::time::Duration::from_millis(250),
            axum::body::to_bytes(request.into_body(), DRAIN_LIMIT),
        )
        .await;
    }
}

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/upload", post(upload))
        .route("/api/upload/partial", post(partial::receive))
        .route("/api/user/files/incomplete", get(partial::incomplete))
        .route("/api/public/folders/{token}/upload", post(drop_upload))
        .route("/api/config", get(config))
        .route("/api/quota", get(quota))
}

#[derive(Clone)]
enum Source {
    Upload,
    Drop(String),
}

struct Owner {
    id: String,
    username: String,
    quota: i64,
    max: i64,
    files: i64,
    public: bool,
    folder: Option<Folder>,
}

fn context(
    app: &AppState,
    db: &Connection,
    req: &RequestInfo,
    source: &Source,
) -> Result<Owner, HttpError> {
    let lockdown = setting(db, "lockdown")?.as_deref() == Some("1");
    let (id, public, folder) = match source {
        Source::Upload => {
            if let Some(user) = &req.user {
                if lockdown && !user.admin {
                    return Err(error(Status::UNAUTHORIZED, "no authorization"));
                }
                (user.id.clone(), false, None)
            } else {
                if lockdown
                    || !setting(db, "public_uploads")?.map_or(app.public_uploads, |s| s == "1")
                {
                    return Err(error(Status::UNAUTHORIZED, "no authorization"));
                }
                let owner=db.query_row("SELECT id FROM users WHERE role='admin' AND status='active' ORDER BY created_at LIMIT 1",[],|r|r.get(0)).optional()?
                    .ok_or_else(||error(Status::SERVICE_UNAVAILABLE,"public uploads are enabled but no administrator exists"))?;
                (owner, true, None)
            }
        }
        Source::Drop(token) => {
            let folder = Folder::lookup(db, token, true)?
                .ok_or_else(|| error(Status::NOT_FOUND, "upload link not found"))?;
            (folder.owner.clone(), false, Some(folder))
        }
    };
    let (username,quota,max,files):(String,i64,i64,i64)=db.query_row(
        "SELECT username,quota_bytes,max_upload_bytes,file_limit FROM users WHERE id=?1 AND status='active'",
        [&id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))
    ).optional()?.ok_or_else(||error(Status::LOCKED,if folder.is_some() {"the folder owner account is not active"} else {"account is not active"}))?;
    let (max, quota, files) = if public {
        (
            number_setting(db, "public_max_upload_bytes", app.max_upload)?.max(1),
            number_setting(db, "public_quota_bytes", app.quota)?,
            number_setting(db, "public_file_limit", app.file_limit)?,
        )
    } else {
        let max = if max > 0 {
            app.max_upload.min(max)
        } else {
            app.max_upload
        };
        let drop_max = if folder.is_some() {
            number_setting(db, "folder_public_upload_max_bytes", 0)?
        } else {
            0
        };
        (
            if drop_max > 0 { max.min(drop_max) } else { max },
            quota,
            files,
        )
    };
    Ok(Owner {
        id,
        username,
        quota,
        max,
        files,
        public,
        folder,
    })
}

fn usage(db: &Connection, owner: &Owner, exclude: Option<&str>) -> anyhow::Result<(i64, i64)> {
    let (files, bytes): (i64, i64) = db.query_row(
        "SELECT count(*),coalesce(sum(size),0) FROM files WHERE uploaded_public=?1 AND (?1 OR user_id=?2)",
        params![owner.public, owner.id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let (pending, reserved): (i64, i64) = db.query_row(
        "SELECT count(*),coalesce(sum(total),0) FROM partial_uploads
         WHERE coalesce(json_extract(headers,'$.publicUpload'),0)=?1 AND (?1 OR user_id=?2)
         AND expires_at>?3 AND (?4 IS NULL OR id<>?4)",
        params![owner.public, owner.id, now_ms(), exclude],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    Ok((
        files.saturating_add(pending),
        bytes.saturating_add(reserved),
    ))
}

fn allow_size(
    db: &Connection,
    owner: &Owner,
    size: i64,
    exclude: Option<&str>,
) -> Result<(), HttpError> {
    if size > owner.max {
        return Err(error(
            Status::PAYLOAD_TOO_LARGE,
            format!("file size too big for this account ({} bytes)", owner.max),
        ));
    }
    let (files, bytes) = usage(db, owner, exclude)?;
    if owner.quota > 0 && bytes.saturating_add(size) > owner.quota {
        return Err(error(
            Status::PAYLOAD_TOO_LARGE,
            "storage quota exceeded for this account",
        ));
    }
    if owner.files > 0 && files >= owner.files {
        return Err(error(
            Status::PAYLOAD_TOO_LARGE,
            format!("file limit reached for this account ({})", owner.files),
        ));
    }
    Ok(())
}

fn available_drop(owner: &Owner, db: &Connection) -> Result<Option<Response>, HttpError> {
    if let Some(folder) = &owner.folder
        && let Some((code, message)) = folder.drop_state(db)?.reason
    {
        return Ok(Some(
            (
                Status::FORBIDDEN,
                axum::Json(json!({"error":message,"reason":code})),
            )
                .into_response(),
        ));
    }
    Ok(None)
}

struct Incoming {
    name: String,
    mime: String,
    size: i64,
    staged: NamedTempFile,
}

fn multipart_error(err: multer::Error) -> HttpError {
    match err {
        multer::Error::FieldSizeExceeded { .. } | multer::Error::StreamSizeExceeded { .. } => {
            error(Status::PAYLOAD_TOO_LARGE, "file too big")
        }
        _ => error(Status::BAD_REQUEST, err.to_string()),
    }
}

async fn read_parts(
    app: &AppState,
    request: Request,
    max: i64,
    files: i64,
    body_limit: i64,
) -> Result<(Vec<Incoming>, Option<bool>), HttpError> {
    let boundary = multer::parse_boundary(header_str(request.headers(), "content-type"))
        .map_err(multipart_error)?;
    let constraints = multer::Constraints::new().size_limit(
        multer::SizeLimit::new()
            .whole_stream(body_limit as u64)
            .per_field(MULTIPART_SLACK as u64)
            .for_field("file", max as u64),
    );
    let mut parts = multer::Multipart::with_constraints(
        request.into_body().into_data_stream(),
        boundary,
        constraints,
    );
    let mut uploaded = Vec::new();
    let mut fields = 0;
    let mut encrypt = None;
    while let Some(mut part) = parts.next_field().await.map_err(multipart_error)? {
        let name = part.name().unwrap_or_default();
        if let Some(filename) = part.file_name() {
            if name != "file" {
                return Err(error(Status::BAD_REQUEST, "unexpected upload field"));
            }
            if uploaded.len() >= files as usize {
                return Err(error(Status::BAD_REQUEST, "too many files"));
            }
            let name = options::safe_name(filename);
            let mime = options::mime(
                &name,
                part.content_type().map_or("", |mime| mime.essence_str()),
            );
            let staged = NamedTempFile::new_in(app.data.join("tmp"))?;
            let mut output = tokio::fs::File::from_std(staged.reopen()?);
            let mut size = 0;
            while let Some(bytes) = part.chunk().await.map_err(multipart_error)? {
                size += bytes.len() as i64;
                output.write_all(&bytes).await?;
            }
            output.flush().await?;
            uploaded.push(Incoming {
                name,
                mime,
                size,
                staged,
            });
        } else {
            fields += 1;
            if fields > 20 {
                return Err(error(Status::BAD_REQUEST, "too many upload fields"));
            }
            if name == "encrypt" {
                let value = part.text().await.map_err(multipart_error)?;
                encrypt = Some(options::truth(&value));
            }
        }
    }
    Ok((uploaded, encrypt))
}

struct Prepared {
    file: Incoming,
    ext: String,
    media: media::Details,
    cipher: Option<(NamedTempFile, String)>,
    size: i64,
}

fn prepare(app: &AppState, file: Incoming, options: &Options) -> Result<Prepared, HttpError> {
    let extension = options.file_extension(&file.name, &file.mime);
    let temp = app.data.join("tmp");
    let details = media::inspect(
        file.staged.path(),
        &temp,
        &file.mime,
        options.strip_metadata,
        !options.encrypted,
    );
    let original = details.sanitized.as_ref().unwrap_or(&file.staged);
    let cipher = if options.encrypted {
        let mut output = NamedTempFile::new_in(&temp)?;
        let key = framed::encrypt_file(
            File::open(original.path())?,
            output.as_file_mut(),
            &app.secret,
        )?;
        Some((output, key))
    } else {
        None
    };
    let size = i64::try_from(original.as_file().metadata()?.len())?;
    Ok(Prepared {
        file,
        ext: extension,
        media: details,
        cipher,
        size,
    })
}

pub(crate) struct Published {
    files: Vec<PathBuf>,
    directories: Vec<PathBuf>,
    keep: bool,
}

impl Published {
    pub fn new() -> Self {
        Self {
            files: Vec::new(),
            directories: Vec::new(),
            keep: false,
        }
    }
    pub fn add(&mut self, source: &NamedTempFile, path: &Path) -> io::Result<()> {
        self.link(source.path(), path)
    }

    pub fn link(&mut self, source: &Path, path: &Path) -> io::Result<()> {
        File::open(source)?.sync_all()?;
        fs::hard_link(source, path)?;
        self.files.push(path.to_owned());
        if let Some(parent) = path.parent()
            && !self.directories.iter().any(|dir| dir == parent)
        {
            self.directories.push(parent.to_owned());
        }
        Ok(())
    }
    pub fn sync(&self) -> io::Result<()> {
        for dir in &self.directories {
            File::open(dir)?.sync_all()?;
        }
        Ok(())
    }
    pub fn keep(mut self) {
        self.keep = true;
    }
}

impl Drop for Published {
    fn drop(&mut self) {
        if !self.keep {
            for path in &self.files {
                let _ = fs::remove_file(path);
            }
        }
    }
}

struct UploadTarget<'a> {
    req: &'a RequestInfo,
    owner: &'a Owner,
    options: &'a Options,
}

fn save(
    app: &AppState,
    db: &Connection,
    target: UploadTarget<'_>,
    prepared: Prepared,
    exclude: Option<&str>,
    published: &mut Published,
) -> Result<Value, HttpError> {
    let UploadTarget {
        req,
        owner,
        options,
    } = target;
    let Prepared {
        file,
        ext,
        media,
        cipher,
        size,
    } = prepared;
    allow_size(db, owner, size, exclude)?;
    let blocked = setting(db, "blocked_file_types")?.unwrap_or_default();
    media::check_blocked(file.staged.path(), &blocked, &file.mime, &ext)?;
    let initial = options::extension(&file.name);
    if !initial.is_empty() && initial != ext {
        media::check_blocked(file.staged.path(), &blocked, &file.mime, &initial)?;
    }
    let folder_id = owner
        .folder
        .as_ref()
        .map(|f| f.id.clone())
        .or_else(|| options.folder_id.clone());
    let folder_id = if let Some(folder) = folder_id {
        db.query_row(
            "SELECT id FROM folders WHERE id=?1 AND user_id=?2",
            params![folder, owner.id],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    } else {
        None
    };
    let id = security::random_id(10);
    let stem = options.stem(&file.name);
    let source = cipher
        .as_ref()
        .map(|(temp, _)| temp)
        .or(media.sanitized.as_ref())
        .unwrap_or(&file.staged);
    let mut candidate = None;
    for n in 1..=100_000 {
        let name = if n == 1 {
            format!("{stem}.{ext}")
        } else {
            format!("{stem}-{n}.{ext}")
        };
        if db.query_row(
            "SELECT EXISTS(SELECT 1 FROM files WHERE name=?1)",
            [&name],
            |r| r.get::<_, bool>(0),
        )? {
            continue;
        }
        let path = app.data.join("uploads").join(&name);
        match published.add(source, &path) {
            Ok(()) => {
                candidate = Some((name, path));
                break;
            }
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err.into()),
        }
    }
    let (name, path) = candidate.ok_or_else(|| error(Status::CONFLICT, "no available filename"))?;
    let thumbnail = if let Some(thumb) = &media.thumbnail {
        let path = app.data.join("thumbnails").join(format!("{id}.webp"));
        published.add(thumb, &path)?;
        Some(path)
    } else {
        None
    };
    let wrapped = cipher.as_ref().map(|(_, key)| key.as_str());
    let created = iso_now();
    db.execute(
        "INSERT INTO files (id,user_id,name,original_name,ext,mime,size,width,height,path,thumbnail,created_at,expires_at,max_views,password_hash,
           protected,removed_gps,folder_id,upload_ip,upload_user_agent,uploaded_public,folder_drop,encrypted,wrapped_key)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24)",
        params![id,owner.id,name,file.name,ext,file.mime,size,media.width,media.height,path.to_str(),
            thumbnail.as_ref().and_then(|path|path.to_str()),created,options.deletes_at,options.max_views,options.password_hash,
            options.password_hash.is_some(),media.sanitized.is_some(),folder_id,req.ip.to_string(),req.agent,owner.public,
            owner.folder.is_some(),wrapped.is_some(),wrapped],
    )?;
    let action = if owner.folder.is_some() {
        "folder.drop_upload"
    } else {
        "file.upload"
    };
    db.execute(
        "INSERT INTO audit_log (id,user_id,username,action,target_type,target_id,ip,user_agent,meta,created_at)
         VALUES (?1,?2,(SELECT username FROM users WHERE id=?2),?3,?4,?5,?6,?7,?8,?9)",
        params![security::random_id(12),req.user.as_ref().map(|u|&u.id),action,if owner.folder.is_some() {"folder"} else {"file"},
            owner.folder.as_ref().map_or(id.as_str(),|folder|folder.id.as_str()),req.ip.to_string(),req.agent,
            json!({"fileId":id,"name":name,"bytes":size,"ownerId":owner.id,"viaPublic":owner.public}).to_string(),created],
    )?;
    let site = app.site_url(db, req)?;
    let base = options.domain.as_deref().unwrap_or(&site);
    let raw_segment = if options.extensionless {
        name.rsplit_once('.')
            .map_or(name.as_str(), |(stem, _)| stem)
    } else {
        &name
    };
    let raw_path = format!("/u/{}", public::encode(raw_segment));
    let raw = format!("{base}{raw_path}");
    let preview = (setting(db, "preview_pages")?.as_deref() != Some("0"))
        .then(|| format!("{base}/p/{}", public::encode(&name)));
    let thumbnail = thumbnail
        .is_some()
        .then(|| format!("{site}/t/{}", public::encode(&name)));
    let prefer_preview = req
        .user
        .as_ref()
        .map(|u| auth::public_preferences(db, &u.id))
        .transpose()?
        .is_some_and(|preferences| preferences["default_link_mode"] == "preview");
    let share = if prefer_preview {
        preview.as_deref().unwrap_or(&raw)
    } else {
        &raw
    };
    let kind = if file.mime.starts_with("image/") {
        "image"
    } else if file.mime.starts_with("video/") {
        "video"
    } else if file.mime.starts_with("audio/") {
        "audio"
    } else if ["pdf", "txt", "md", "csv", "json"].contains(&ext.as_str()) {
        "document"
    } else {
        "file"
    };
    let mut result = json!({
        "id":id,"name":name,"originalName":file.name,"ext":ext,"mime":file.mime,"type":file.mime,"kind":kind,
        "size":size,"width":media.width,"height":media.height,"url":raw,"rawUrl":raw,"previewUrl":preview,"shareUrl":share,
        "path":raw_path,"thumbnailUrl":thumbnail,"createdAt":created,"expiresAt":options.deletes_at,
        "maxViews":options.max_views,"views":0,"protected":options.password_hash.is_some(),"encrypted":wrapped.is_some(),
        "removedGps":media.sanitized.is_some(),"ownerId":owner.id,"ownerName":owner.username,
        "quarantined":false,"folderId":folder_id,"folderName":null,"frame":null,
    });
    if req.is_admin() || owner.public {
        result["uploadIp"] = json!(req.ip.to_string());
        result["uploadUserAgent"] = json!(req.agent);
        result["viaPublic"] = json!(owner.public);
        result["quarantinedAt"] = Value::Null;
        result["quarantineReason"] = Value::Null;
    }
    Ok(result)
}

fn response(files: Vec<Value>, options: &Options) -> Response {
    if options.no_json {
        let key = match options.share_mode.as_str() {
            "preview" => "previewUrl",
            "raw" => "url",
            _ => "shareUrl",
        };
        return files
            .iter()
            .filter_map(|file| file[key].as_str().or(file["url"].as_str()))
            .collect::<Vec<_>>()
            .join("\n")
            .into_response();
    }
    json_body(json!({
        "urls":files.iter().map(|f|f["url"].clone()).collect::<Vec<_>>(),
        "expiresAt":files.first().map(|f|f["expiresAt"].clone()),
        "deletesAt":files.first().map(|f|f["expiresAt"].clone()),
        "removed_gps":files.first().is_some_and(|f|f["removedGps"]==true),
        "files":files,"partialSuccess":false,
    }))
}

async fn upload(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    request: Request,
) -> HttpResult {
    files(app, req, request, Source::Upload).await
}

async fn drop_upload(
    State(app): State<App>,
    RoutePath(token): RoutePath<String>,
    Extension(req): Extension<RequestInfo>,
    request: Request,
) -> HttpResult {
    files(app, req, request, Source::Drop(token)).await
}

enum Preflight {
    Closed(Response),
    Ready {
        max: i64,
        count: i64,
        limit: i64,
        options: Options,
    },
}

async fn files(app: App, req: RequestInfo, request: Request, source: Source) -> HttpResult {
    let _slot = app.upload_slots.acquire().await?;
    let headers = request.headers().clone();
    let who = req.clone();
    let origin = source.clone();
    let preflight = app
        .run(move |app, db| {
            if matches!(origin, Source::Drop(_)) && !who.is_admin() {
                let key = format!("folder-drop:{}", who.ip);
                if !app.reserve(&[(&key, FOLDER_DROP_RATE_LIMIT)]) {
                    return Err(error(
                        Status::TOO_MANY_REQUESTS,
                        "too many upload attempts, try again later",
                    ));
                }
            }
            let owner = context(app, db, &who, &origin)?;
            if let Some(response) = available_drop(&owner, db)? {
                return Ok(Preflight::Closed(response));
            }
            let (used, bytes) = usage(db, &owner, None)?;
            if owner.files > 0 && used >= owner.files {
                return Err(error(
                    Status::PAYLOAD_TOO_LARGE,
                    format!("file limit reached for this account ({})", owner.files),
                ));
            }
            let mut count = if owner.files > 0 {
                MAX_FILES.min(owner.files - used)
            } else {
                MAX_FILES
            };
            if let Some(folder) = &owner.folder {
                let state = folder.drop_state(db)?;
                if state.max > 0 {
                    count = count.min(state.max - state.used);
                }
            }
            let per_file = owner.max.max(1);
            let mut limit = per_file
                .saturating_mul(count)
                .saturating_add(MULTIPART_SLACK);
            if owner.quota > 0 {
                let remaining = owner.quota.saturating_sub(bytes);
                if remaining <= 0 {
                    return Err(error(
                        Status::PAYLOAD_TOO_LARGE,
                        "storage quota exceeded for this account",
                    ));
                }
                limit = limit.min(remaining.saturating_add(MULTIPART_SLACK));
            }
            if header_str(&headers, "content-length")
                .parse::<i64>()
                .is_ok_and(|bytes| bytes > limit)
            {
                return Err(error(
                    Status::PAYLOAD_TOO_LARGE,
                    "file too big: upload exceeds the account limits",
                ));
            }
            let options = if owner.folder.is_some() {
                Options {
                    format: "name".into(),
                    ..Options::default()
                }
            } else {
                let default = who
                    .user
                    .as_ref()
                    .map(|u| auth::public_preferences(db, &u.id))
                    .transpose()?
                    .is_some_and(|prefs| prefs["encrypt_uploads"] == true);
                Options::from_headers(&headers, owner.public, default)?
            };
            Ok(Preflight::Ready {
                max: per_file,
                count,
                limit,
                options,
            })
        })
        .await;
    let preflight = match preflight {
        Ok(preflight) => preflight,
        Err(err) => {
            drain_small_body(request).await;
            return Err(err);
        }
    };
    let (max, count, limit, mut options) = match preflight {
        Preflight::Closed(message) => {
            drain_small_body(request).await;
            return Ok(message);
        }
        Preflight::Ready {
            max,
            count,
            limit,
            options,
        } => (max, count, limit, options),
    };
    let encrypt_header = request.headers().contains_key("x-nimbus-encrypt");
    let (incoming, encrypt) = read_parts(&app, request, max, count, limit).await?;
    if incoming.is_empty() {
        return Err(error(Status::BAD_REQUEST, "no files"));
    }
    if !encrypt_header
        && matches!(source, Source::Upload)
        && let Some(encrypt) = encrypt
    {
        options.encrypted = encrypt;
    }
    let _media = app.media_slots.acquire().await?;
    app.run(move |app,db| {
        let blocked=setting(db,"blocked_file_types")?.unwrap_or_default();
        let mut prepared=Vec::new();
        for (index,file) in incoming.into_iter().enumerate() {
            if file.size==0 {return Err(error(Status::BAD_REQUEST,format!("file[{index}]: empty file")));}
            let ext=options.file_extension(&file.name,&file.mime);
            media::check_blocked(file.staged.path(),&blocked,&file.mime,&ext)?;
            prepared.push(prepare(app,file,&options)?);
        }
        let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let owner=context(app,&tx,&req,&source)?;
        if owner.public!=options.public_upload {return Err(error(Status::CONFLICT,"upload permissions changed; retry the request"));}
        if let Some(response)=available_drop(&owner,&tx)? {return Ok(response);}
        let mut published=Published::new();
        let mut files=Vec::new();
        let mut stopped=None;
        for item in prepared {
            if let Some(folder)=&owner.folder && let Some((_,message))=folder.drop_state(&tx)?.reason {
                stopped=Some(message);
                break;
            }
            files.push(save(app,&tx,UploadTarget {req:&req,owner:&owner,options:&options},item,None,&mut published)?);
        }
        let drop=owner.folder.as_ref().map(|folder|folder.drop_state(&tx).map(|state|json!({
            "name":folder.name,"uploadedFiles":state.used,"maxFiles":state.max,"open":state.reason.is_none(),"closesAt":state.close.map(iso_at),
        }))).transpose()?;
        published.sync()?;
        tx.commit()?;
        published.keep();
        if let Some(folder)=drop {
            Ok(json_body(json!({"urls":files.iter().map(|f|f["url"].clone()).collect::<Vec<_>>(),"files":files,"folder":folder,"stopped":stopped})))
        } else {Ok(response(files,&options))}
    }).await
}

async fn config(State(app): State<App>, Extension(req): Extension<RequestInfo>) -> HttpResult {
    let identity = auth::require_user(&req)?.clone();
    app.run(move |app,db| {
        let owner=context(app,db,&req,&Source::Upload)?;
        let url=app.site_url(db,&req)?;
        let lockdown=setting(db,"lockdown")?.as_deref()==Some("1");
        Ok(json_body(json!({
            "version":crate::server::VERSION,"siteName":setting(db,"site_name")?.unwrap_or_else(||"Nimbus".into()),
            "siteUrl":url,"publicUrl":url,"maxUploadBytes":owner.max,"storageQuotaBytes":owner.quota,"fileLimit":owner.files,
            "chunkSize":number_setting(db,"chunk_size_bytes",app.chunk_size)?,
            "publicUploads":!lockdown&&setting(db,"public_uploads")?.map_or(app.public_uploads,|s|s=="1"),
            "folderPublicUploads":!lockdown&&setting(db,"folder_public_uploads")?.as_deref()!=Some("0"),
            "folderPublicUploadLimits":{"maxUploadBytes":number_setting(db,"folder_public_upload_max_bytes",0)?,
                "maxFiles":number_setting(db,"folder_public_upload_max_files",0)?,"maxDays":number_setting(db,"folder_public_upload_max_days",0)?},
            "lockdown":lockdown,"setupRequired":setup_required(db)?,"authType":if identity.session {"session"} else {"token"},
            "user":auth::public_user(db,&identity.id)?,"preferences":auth::public_preferences(db,&identity.id)?,
        })))
    }).await
}

async fn quota(State(app): State<App>, Extension(req): Extension<RequestInfo>) -> HttpResult {
    auth::require_user(&req)?;
    app.run(move |app,db| {
        let user=context(app,db,&req,&Source::Upload)?;
        let (files,bytes):(i64,i64)=db.query_row("SELECT count(*),coalesce(sum(size),0) FROM files WHERE user_id=?1 AND uploaded_public=0 AND (expires_at IS NULL OR expires_at>?2)",
            params![user.id,iso_now()],|r|Ok((r.get(0)?,r.get(1)?)))?;
        Ok(json_body(json!({"bytes":bytes,"quotaBytes":user.quota,"files":files,"fileLimit":user.files,"maxUploadBytes":user.max,"settings":setting(db,"site_name")?.unwrap_or_else(||"Nimbus".into())})))
    }).await
}

pub async fn prune_partials(app: App) {
    let mut timer = tokio::time::interval(std::time::Duration::from_secs(60));
    loop {
        timer.tick().await;
        let _result=app.run(|app,db| {
            let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let paths={
                let mut stmt=tx.prepare(
                    "DELETE FROM partial_uploads WHERE id IN (SELECT id FROM partial_uploads WHERE expires_at<=?1 LIMIT 128) RETURNING path"
                )?;
                stmt.query_map([now_ms()],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?
            };
            tx.commit()?;
            let parent=app.data.join("partials");
            for path in paths {
                if let Ok(path)=PathBuf::from(path).canonicalize()
                    && path.starts_with(&parent) && path.is_file()
                    && let Err(err)=fs::remove_file(path) && err.kind()!=io::ErrorKind::NotFound
                {
                    eprintln!("could not remove expired partial upload: {err}");
                }
            }
            Ok(())
        }).await;
    }
}
