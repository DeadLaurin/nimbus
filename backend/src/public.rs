use std::{
    fs,
    path::{Path as FsPath, PathBuf},
    time::UNIX_EPOCH,
};

use axum::{
    Extension, Form, Router,
    body::Body,
    extract::{Path, Request, State},
    http::{HeaderValue, StatusCode as Status, header},
    response::{Html, IntoResponse, Response},
    routing::get,
};
use percent_encoding::{AsciiSet, CONTROLS, utf8_percent_encode};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::json;
use subtle::ConstantTimeEq;
use tower::ServiceExt;
use tower_http::services::{ServeDir, ServeFile};

use crate::{
    security,
    server::{
        App, AppState, HttpResult, RequestInfo, cookie, error, header_str, iso_at, iso_now,
        json_body, now_ms, number_setting, parse_date, set_cookie, setting,
    },
};

const URL_COMPONENT: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'$')
    .add(b'%')
    .add(b'&')
    .add(b'+')
    .add(b',')
    .add(b'/')
    .add(b':')
    .add(b';')
    .add(b'<')
    .add(b'=')
    .add(b'>')
    .add(b'?')
    .add(b'@')
    .add(b'[')
    .add(b'\\')
    .add(b']')
    .add(b'^')
    .add(b'`')
    .add(b'{')
    .add(b'|')
    .add(b'}');
const CONTENT_SANDBOX: &str =
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; media-src 'self'; sandbox";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Asset {
    Raw,
    Thumbnail,
    Frame,
}

struct File {
    id: String,
    owner: String,
    name: String,
    original: Option<String>,
    mime: String,
    path: String,
    thumbnail: Option<String>,
    frame: Option<String>,
    expires: Option<String>,
    max_views: i64,
    views: i64,
    protected: bool,
    secret_hash: Option<String>,
    quarantined: bool,
    size: i64,
    uploaded_public: bool,
    caption: Option<String>,
    frame_mode: Option<String>,
    frame_css: Option<String>,
    frame_slice: i64,
    frame_width: i64,
    page_css: Option<String>,
    encrypted: bool,
    wrapped_key: Option<String>,
}

impl File {
    const FIELDS: &str = "id,user_id,name,original_name,mime,path,thumbnail,frame_image,expires_at,max_views,views,protected,password_hash,quarantined,size,uploaded_public,page_caption,frame_mode,frame_css,frame_slice,frame_width,page_css,encrypted,wrapped_key";

    fn read(r: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: r.get(0)?,
            owner: r.get(1)?,
            name: r.get(2)?,
            original: r.get(3)?,
            mime: r.get(4)?,
            path: r.get(5)?,
            thumbnail: r.get(6)?,
            frame: r.get(7)?,
            expires: r.get(8)?,
            max_views: r.get(9)?,
            views: r.get(10)?,
            protected: r.get(11)?,
            secret_hash: r.get(12)?,
            quarantined: r.get(13)?,
            size: r.get(14)?,
            uploaded_public: r.get(15)?,
            caption: r.get(16)?,
            frame_mode: r.get(17)?,
            frame_css: r.get(18)?,
            frame_slice: r.get::<_, Option<i64>>(19)?.unwrap_or(22),
            frame_width: r.get::<_, Option<i64>>(20)?.unwrap_or(18),
            page_css: r.get(21)?,
            encrypted: r.get(22)?,
            wrapped_key: r.get(23)?,
        })
    }

    fn lookup(db: &Connection, name: &str) -> anyhow::Result<Option<Self>> {
        let direct = db
            .query_row(
                &format!("SELECT {} FROM files WHERE name=?1", Self::FIELDS),
                [name],
                Self::read,
            )
            .optional()?;
        if direct.is_some() {
            return Ok(direct);
        }
        let prefix = format!("{name}.");
        let mut stmt = db.prepare(&format!(
            "SELECT {} FROM files WHERE name>=?1 AND name<?2 ORDER BY name",
            Self::FIELDS
        ))?;
        let mut candidates = stmt.query(params![prefix, format!("{name}/")])?;
        while let Some(row) = candidates.next()? {
            let file = Self::read(row)?;
            if file
                .name
                .rsplit_once('.')
                .is_some_and(|(stem, _)| stem == name)
            {
                return Ok(Some(file));
            }
        }
        Ok(None)
    }

    fn raw_url(&self) -> String {
        format!("/u/{}", encode(&self.name))
    }
    fn label(&self) -> &str {
        self.original
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.name)
    }
    fn expired(&self) -> bool {
        self.expires
            .as_deref()
            .and_then(parse_date)
            .is_some_and(|date| date <= now_ms())
    }
    fn exhausted(&self) -> bool {
        self.max_views > 0 && self.views >= self.max_views
    }
    fn cache(&self) -> &'static str {
        if self.encrypted || self.max_views > 0 || self.expires.is_some() || self.protected {
            "private, no-store"
        } else {
            "public, max-age=60, must-revalidate"
        }
    }
    fn unlock_cookie(&self) -> String {
        format!("nimbus_unlock_{}", self.id)
    }
    fn unlocked(&self, app: &AppState, provided: Option<String>) -> bool {
        !self.protected
            || self
                .secret_hash
                .as_deref()
                .zip(provided)
                .is_some_and(|(hash, provided)| {
                    bool::from(
                        provided
                            .as_bytes()
                            .ct_eq(security::unlock_token(&app.secret, &self.id, hash).as_bytes()),
                    )
                })
    }
}

pub fn routes() -> Router<App> {
    Router::new()
        .route("/u/{name}", get(raw))
        .route("/u/{name}/unlock", axum::routing::post(unlock))
        .route("/t/{name}", get(thumbnail))
        .route("/fr/{name}", get(frame))
        .route("/p/{name}", get(preview))
        .route("/f/{id}", get(gallery))
        .route("/s/{code}", get(short_link))
        .route("/d/{token}", get(drop_page))
        .route("/api/public/folders/{token}", get(drop_details))
        .route("/api/avatars/{id}", get(avatar))
        .route("/robots.txt", get(robots))
        .route("/ai.txt", get(robots))
        .route("/agents.txt", get(robots))
}

pub fn encode(value: &str) -> String {
    utf8_percent_encode(value, URL_COMPONENT).to_string()
}

fn escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn tag(response: &mut Response, name: &'static str, value: &str) -> anyhow::Result<()> {
    response
        .headers_mut()
        .insert(name, HeaderValue::from_str(value)?);
    Ok(())
}

fn redirect(status: Status, target: &str) -> HttpResult {
    let mut response = status.into_response();
    tag(&mut response, "location", target)?;
    Ok(response)
}

fn page(title: &str, body: &str) -> Response {
    Html(format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>{}</title></head><body>{body}</body></html>",
        escape(title),
    )).into_response()
}

fn no_cache(response: &mut Response) {
    for name in [
        "cache-control",
        "cdn-cache-control",
        "cloudflare-cdn-cache-control",
    ] {
        response
            .headers_mut()
            .insert(name, HeaderValue::from_static("private, no-store"));
    }
}

fn locked(db: &Connection) -> anyhow::Result<bool> {
    Ok(setting(db, "lockdown")?.as_deref() == Some("1"))
}

fn unavailable(
    db: &Connection,
    file: &File,
    req: &RequestInfo,
) -> anyhow::Result<Option<Response>> {
    Ok(if file.expired() {
        Some((Status::GONE, "File expired").into_response())
    } else if file.quarantined && !req.is_admin() {
        Some((Status::NOT_FOUND, "File not found").into_response())
    } else if locked(db)? && !req.is_admin() {
        Some((Status::SERVICE_UNAVAILABLE, "Lockdown active").into_response())
    } else {
        None
    })
}

fn gate(file: &File, bad_password: bool) -> Response {
    let message = if bad_password {
        "<p>That password does not match.</p>"
    } else {
        ""
    };
    let mut response = page(
        "Protected file",
        &format!(
            "<main><h1>Protected file</h1>{message}<form action=\"{}/unlock\" method=\"post\"><label>Password <input type=\"password\" name=\"password\" autocomplete=\"current-password\" required></label><button>Unlock</button></form></main>",
            file.raw_url(),
        ),
    );
    *response.status_mut() = Status::UNAUTHORIZED;
    no_cache(&mut response);
    response
}

#[derive(Deserialize)]
struct PasswordForm {
    #[serde(default)]
    password: String,
}

async fn unlock(
    State(app): State<App>,
    Path(name): Path<String>,
    Extension(req): Extension<RequestInfo>,
    Form(form): Form<PasswordForm>,
) -> HttpResult {
    app.run(move |app, db| {
        let Some(file) = File::lookup(db, &name)? else {
            return Ok((Status::NOT_FOUND, "File not found").into_response());
        };
        if file.expired() || (file.quarantined && !req.is_admin()) {
            return Ok((Status::NOT_FOUND, "File not found").into_response());
        }
        if locked(db)? && !req.is_admin() {
            return Ok((Status::SERVICE_UNAVAILABLE, "Lockdown active").into_response());
        }
        let mut response = redirect(Status::SEE_OTHER, &file.raw_url())?;
        if !file.protected {
            return Ok(response);
        }
        let ip_key = format!("unlock-ip:{}", req.ip);
        let file_key = format!("unlock-file:{}:{}", req.ip, file.id);
        let limits = [(ip_key.as_str(), 100), (file_key.as_str(), 10)];
        if !app.reserve(&limits) {
            return Ok((
                Status::TOO_MANY_REQUESTS,
                "Too many password attempts. Try again later.",
            )
                .into_response());
        }
        let Some(hash) = file
            .secret_hash
            .as_deref()
            .filter(|hash| security::verify_password(&form.password, hash))
        else {
            return Ok(gate(&file, true));
        };
        app.return_attempts(&limits);
        let value = security::unlock_token(&app.secret, &file.id, hash);
        set_cookie(
            &mut response,
            &file.unlock_cookie(),
            &value,
            3600,
            app.secure_cookies || req.https || app.site_url(db, &req)?.starts_with("https://"),
        )?;
        no_cache(&mut response);
        Ok(response)
    })
    .await
}

async fn raw(
    State(app): State<App>,
    Path(name): Path<String>,
    Extension(req): Extension<RequestInfo>,
    request: Request,
) -> HttpResult {
    serve_asset(app, name, req, request, Asset::Raw).await
}
async fn thumbnail(
    State(app): State<App>,
    Path(name): Path<String>,
    Extension(req): Extension<RequestInfo>,
    request: Request,
) -> HttpResult {
    serve_asset(app, name, req, request, Asset::Thumbnail).await
}
async fn frame(
    State(app): State<App>,
    Path(name): Path<String>,
    Extension(req): Extension<RequestInfo>,
    request: Request,
) -> HttpResult {
    serve_asset(app, name, req, request, Asset::Frame).await
}

enum AssetReply {
    Serve(Box<File>, PathBuf, fs::Metadata),
    Response(Response),
}

fn asset_path(
    app: &AppState,
    folder: &str,
    stored: impl AsRef<FsPath>,
) -> Option<(PathBuf, fs::Metadata)> {
    let root = app.data.join(folder);
    let path = stored.as_ref().canonicalize().ok()?;
    if !path.starts_with(&root) {
        return None;
    }
    let metadata = path.metadata().ok()?;
    metadata.is_file().then_some((path, metadata))
}

async fn serve_asset(
    app: App,
    name: String,
    info: RequestInfo,
    request: Request,
    kind: Asset,
) -> HttpResult {
    let authenticated = info.user.is_some();
    let headers = request.headers().clone();
    let reply = app.run(move |app,db| {
        let missing = || AssetReply::Response((Status::NOT_FOUND, if kind == Asset::Frame {"No frame for this file"} else {"File not found"}).into_response());
        let Some(file)=File::lookup(db,&name)? else {return Ok(missing());};
        if kind == Asset::Frame && file.frame.is_none() {return Ok(missing());}
        if let Some(response)=unavailable(db,&file,&info)? {return Ok(AssetReply::Response(response));}
        let owner = info.user.as_ref().is_some_and(|user|user.admin||user.id==file.owner);
        if kind != Asset::Frame && !owner && !file.unlocked(app,cookie(&headers,&file.unlock_cookie())) {
            return Ok(AssetReply::Response(if kind == Asset::Thumbnail {
                (Status::UNAUTHORIZED,"Protected file").into_response()
            } else {gate(&file,false)}));
        }
        let (directory,source)=match kind {
            Asset::Raw => ("uploads",file.path.as_str()),
            Asset::Thumbnail => {
                let Some(thumb)=file.thumbnail.as_deref() else { return Ok(AssetReply::Response((Status::NOT_FOUND,"No thumbnail for this file").into_response())); };
                ("thumbnails",thumb)
            }
            Asset::Frame => ("frames",file.frame.as_deref().unwrap()),
        };
        if kind != Asset::Frame && file.exhausted() {return Ok(AssetReply::Response((Status::GONE,"View limit reached").into_response()));}
        let Some((path, metadata))=asset_path(app,directory,source) else {
            return Ok(AssetReply::Response((Status::NOT_FOUND,if kind==Asset::Frame {"Frame missing from storage"} else {"File missing from storage"}).into_response()));
        };
        if kind == Asset::Raw {
            let tx=db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            if tx.execute("UPDATE files SET views=views+1 WHERE id=?1 AND (max_views<=0 OR views<max_views)",[&file.id])? != 1 {
                return Ok(AssetReply::Response((Status::GONE,"View limit reached").into_response()));
            }
            tx.execute("INSERT INTO audit_log (id,user_id,username,action,target_type,target_id,ip,user_agent,meta,created_at)
                VALUES (?1,?2,(SELECT username FROM users WHERE id=?2),'file.view','file',?3,?4,?5,?6,?7)",
                params![security::random_id(12),info.user.as_ref().map(|u|&u.id),file.id,info.ip.to_string(),info.agent,
                json!({"name":file.name,"bytes":file.size,"viaPublic":file.uploaded_public}).to_string(),iso_now()])?;
            tx.commit()?;
        }
        Ok(AssetReply::Serve(Box::new(file),path,metadata))
    }).await?;
    let (file, path, metadata) = match reply {
        AssetReply::Serve(file, path, metadata) => (file, path, metadata),
        AssetReply::Response(response) => return Ok(response),
    };
    let mut response = if kind == Asset::Raw && file.encrypted {
        let wrapped = file
            .wrapped_key
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("encrypted file is missing its key"))?;
        crate::framed::asset(
            request,
            &path,
            u64::try_from(file.size)?,
            wrapped,
            &app.secret,
            &metadata,
        )
        .await?
    } else {
        send_file(request, path, &metadata).await?
    };
    if response.status().is_success() {
        let mime = if kind == Asset::Raw && !file.mime.is_empty() {
            file.mime.as_str()
        } else if kind == Asset::Raw {
            "application/octet-stream"
        } else {
            "image/webp"
        };
        tag(&mut response, "content-type", mime)?;
        if kind == Asset::Raw {
            let inline = (mime.starts_with("image/") && mime != "image/svg+xml")
                || mime.starts_with("video/")
                || mime.starts_with("audio/")
                || mime == "application/pdf";
            let disposition = if inline { "inline" } else { "attachment" };
            let filename = encode(file.label()).replace('\'', "%27");
            tag(
                &mut response,
                "content-disposition",
                &format!("{disposition}; filename*=UTF-8''{filename}"),
            )?;
        } else if kind == Asset::Thumbnail {
            tag(&mut response, "content-disposition", "inline")?;
        }
    }
    tag(&mut response, "content-security-policy", CONTENT_SANDBOX)?;
    tag(
        &mut response,
        "cache-control",
        if authenticated {
            "private, no-store"
        } else {
            file.cache()
        },
    )?;
    Ok(response)
}

async fn send_file(mut request: Request, path: PathBuf, metadata: &fs::Metadata) -> HttpResult {
    let modified = metadata.modified().ok();
    let millis = modified
        .and_then(|m| m.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis());
    let etag = format!("W/\"{:x}-{:x}\"", metadata.len(), millis);
    let none_match = header_str(request.headers(), "if-none-match");
    let matched = none_match
        .split(',')
        .map(str::trim)
        .any(|tag| tag == "*" || tag.trim_start_matches("W/") == etag.trim_start_matches("W/"));
    let mut response = if matched {
        Status::NOT_MODIFIED.into_response()
    } else {
        if !none_match.is_empty() {
            request.headers_mut().remove(header::IF_MODIFIED_SINCE);
        }
        let range_tag = header_str(request.headers(), "if-range");
        if !range_tag.is_empty()
            && !httpdate::parse_http_date(range_tag)
                .ok()
                .zip(modified)
                .is_some_and(|(date, updated)| {
                    updated
                        .duration_since(date)
                        .map_or(true, |d| d.as_secs() == 0)
                })
        {
            request.headers_mut().remove(header::RANGE);
        }
        ServeFile::new(path)
            .oneshot(request)
            .await
            .unwrap()
            .map(Body::new)
    };
    tag(&mut response, "etag", &etag)?;
    if let Some(modified) = modified {
        tag(
            &mut response,
            "last-modified",
            &httpdate::fmt_http_date(modified),
        )?;
    }
    Ok(response)
}

async fn preview(
    State(app): State<App>,
    Path(name): Path<String>,
    Extension(req): Extension<RequestInfo>,
    headers: axum::http::HeaderMap,
) -> HttpResult {
    app.run(move |app,db| {
        let Some(file)=File::lookup(db,&name)? else { return Ok((Status::NOT_FOUND,"File not found").into_response()); };
        if let Some(response)=unavailable(db,&file,&req)? {return Ok(response);}
        if setting(db,"preview_pages")?.as_deref()==Some("0") || !file.unlocked(app,cookie(&headers,&file.unlock_cookie())) {
            let mut response=redirect(Status::FOUND,&file.raw_url())?;
            no_cache(&mut response);
            return Ok(response);
        }
        let raw=file.raw_url();
        let title=escape(file.label());
        let thumb=if file.thumbnail.is_some() {format!("/t/{}",encode(&file.name))} else {raw.clone()};
        let base=escape(&app.site_url(db,&req)?);
        let media=if file.mime.starts_with("image/")&&file.mime!="image/svg+xml" {format!("<img src=\"{raw}\" alt=\"{title}\">")}
            else if file.mime.starts_with("video/") {format!("<video src=\"{raw}\" controls playsinline></video>")}
            else if file.mime.starts_with("audio/") {format!("<audio src=\"{raw}\" controls></audio>")}
            else if file.mime=="application/pdf" {format!("<iframe title=\"{title}\" src=\"{raw}\"></iframe>")}
            else {String::new()};
        let caption=file.caption.as_deref().map(str::trim).filter(|s|!s.is_empty());
        let note=caption.map(|c|format!("<p class=\"note\">{}</p>",escape(c))).unwrap_or_default();
        let frame_css=match file.frame_mode.as_deref() {
            Some("image") if file.frame.is_some() => {
                let ver=file.frame.as_deref()
                    .and_then(|p| std::path::Path::new(p).file_stem().and_then(|s| s.to_str()))
                    .and_then(|s|s.rsplit('-').next())
                    .unwrap_or("1");
                let url=format!("/fr/{}?v={}",encode(&file.name),encode(ver)).replace('"',"%22");
                let width=file.frame_width.clamp(1,100);
                let slice=file.frame_slice.clamp(1,49);
                Some(format!("border:{width}px solid transparent;border-image:url(\"{url}\") {slice}% / {width}px stretch;background:transparent"))
            }
            Some("css") => file.frame_css.as_deref().map(str::trim).filter(|s|!s.is_empty()).map(str::to_string),
            _ => None,
        };
        let page_css=file.page_css.as_deref().map(str::trim).filter(|s|!s.is_empty());
        let mut style=String::new();
        if let Some(css)=&frame_css {
            style.push_str(&format!(".framed{{{css}}}"));
        }
        if let Some(css)=page_css {
            style.push_str(&format!("body{{{css}}}"));
        }
        let style_tag=if style.is_empty() {String::new()} else {format!("<style>{style}</style>")};
        let fig_class=if frame_css.is_some() {" class=\"framed\""} else {""};
        let mut response=Html(format!(
            "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>{title}</title><meta property=\"og:title\" content=\"{title}\"><meta property=\"og:image\" content=\"{base}{thumb}\"><meta property=\"og:url\" content=\"{base}/p/{}\"><meta name=\"robots\" content=\"noindex,nofollow,noarchive\">{style_tag}</head><body><main><h1>{title}</h1><figure{fig_class}>{media}<figcaption><strong>{title}</strong></figcaption></figure>{note}<a href=\"{raw}\" download>Download</a></main></body></html>",
            encode(&file.name),
        )).into_response();
        no_cache(&mut response);
        Ok(response)
    }).await
}

async fn short_link(
    State(app): State<App>,
    Path(code): Path<String>,
    Extension(req): Extension<RequestInfo>,
) -> HttpResult {
    app.run(move |_,db| {
        if locked(db)?&&!req.is_admin() {return Ok((Status::SERVICE_UNAVAILABLE,"Lockdown active").into_response());}
        let tx=db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let row: Option<(String,Option<String>,bool,i64,i64)>=tx.query_row("SELECT url,expires_at,active,max_clicks,clicks FROM short_links WHERE code=?1",[&code],
            |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))).optional()?;
        let Some((url,expires,active,max,clicks))=row else {return Ok((Status::NOT_FOUND,"Link not found").into_response());};
        if !active || expires.as_deref().and_then(parse_date).is_some_and(|t|t<=now_ms()) || (max>0&&clicks>=max) {
            let mut response=page("Link unavailable · Nimbus","<main><h1>Link unavailable</h1><p>This short link is disabled, expired, or has reached its click limit.</p></main>");
            *response.status_mut()=Status::GONE;
            return Ok(response);
        }
        let mut response=redirect(Status::FOUND,&url)?;
        no_cache(&mut response);
        tx.execute("UPDATE short_links SET clicks=clicks+1 WHERE code=?1",[&code])?;
        tx.commit()?;
        Ok(response)
    }).await
}

pub(crate) struct Folder {
    pub id: String,
    pub owner: String,
    pub name: String,
    username: String,
    display: Option<String>,
    pub public: bool,
    pub token: Option<String>,
    pub enabled: bool,
    pub closes: Option<String>,
    pub max: i64,
    pub created: Option<String>,
    owner_upload: i64,
    pub color: String,
    pub created_at: String,
}

impl Folder {
    pub(crate) fn lookup(
        db: &Connection,
        value: &str,
        by_token: bool,
    ) -> anyhow::Result<Option<Self>> {
        let predicate = if by_token {
            "f.public_upload_token=?1"
        } else {
            "f.id=?1"
        };
        Ok(db.query_row(&format!("SELECT f.id,f.name,u.username,u.display_name,f.is_public,f.public_upload_token,f.public_upload_enabled,
            f.public_upload_closes_at,f.public_upload_max_files,f.public_upload_created_at,u.max_upload_bytes,f.user_id,f.color,f.created_at
            FROM folders f JOIN users u ON u.id=f.user_id WHERE {predicate}"),[value],|r|Ok(Self{
                id:r.get(0)?,name:r.get(1)?,username:r.get(2)?,display:r.get(3)?,public:r.get(4)?,token:r.get(5)?,
                enabled:r.get(6)?,closes:r.get(7)?,max:r.get(8)?,created:r.get(9)?,owner_upload:r.get(10)?,owner:r.get(11)?,color:r.get(12)?,created_at:r.get(13)?,
            })).optional()?)
    }

    pub(crate) fn drop_state(&self, db: &Connection) -> anyhow::Result<DropState> {
        let used = db.query_row(
            "SELECT count(*) FROM files WHERE folder_id=?1 AND folder_drop=1",
            [&self.id],
            |r| r.get(0),
        )?;
        let admin_max = number_setting(db, "folder_public_upload_max_files", 0)?;
        let max = match (self.max, admin_max) {
            (own, admin) if own > 0 && admin > 0 => own.min(admin),
            (own, admin) => own.max(admin),
        };
        let configured = self.closes.as_deref().and_then(parse_date);
        let max_days = number_setting(db, "folder_public_upload_max_days", 0)?.clamp(0, 36_500);
        let lifetime = self
            .created
            .as_deref()
            .and_then(parse_date)
            .filter(|_| max_days > 0)
            .map(|t| t + max_days * 86_400_000);
        let close = match (configured, lifetime) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
        let reason = if locked(db)? || setting(db, "folder_public_uploads")?.as_deref() == Some("0")
        {
            Some((
                "disabled",
                "Public folder uploads are disabled by the administrator.",
            ))
        } else if !self.enabled {
            Some(("off", "This folder is not accepting uploads."))
        } else if close.is_some_and(|t| t <= now_ms()) {
            Some(("expired", "This upload link has expired."))
        } else if max > 0 && used >= max {
            Some(("full", "This upload link has reached its file limit."))
        } else {
            None
        };
        Ok(DropState {
            used,
            max,
            close,
            reason,
        })
    }
}

pub(crate) struct DropState {
    pub used: i64,
    pub max: i64,
    pub close: Option<i64>,
    pub reason: Option<(&'static str, &'static str)>,
}

async fn gallery(State(app): State<App>, Path(id): Path<String>) -> HttpResult {
    app.run(move |_,db| {
        if locked(db)? {return Ok((Status::SERVICE_UNAVAILABLE,"Lockdown active").into_response());}
        let Some(folder)=Folder::lookup(db,&id,false)?.filter(|folder|folder.public) else {return Ok((Status::NOT_FOUND,"Folder not found").into_response());};
        let previews=setting(db,"preview_pages")?.as_deref()!=Some("0");
        let mut stmt=db.prepare(&format!("SELECT {} FROM files WHERE folder_id=?1 AND quarantined=0 AND (expires_at IS NULL OR expires_at>?2) ORDER BY created_at DESC LIMIT 200",File::FIELDS))?;
        let files=stmt.query_map(params![id,iso_now()],File::read)?.collect::<rusqlite::Result<Vec<_>>>()?;
        let site=setting(db,"site_name")?.unwrap_or_else(||"Nimbus".into());
        let mut body=format!("<header><a class=\"brand\" href=\"/\">{}</a></header><main><h1>{}</h1><p>Shared by @{}</p>",escape(&site),escape(&folder.name),escape(&folder.username));
        if let Some(token)=folder.token.as_deref().filter(|_|folder.drop_state(db).is_ok_and(|state|state.reason.is_none())) {
            body.push_str(&format!("<p><a href=\"/d/{}\">Upload files</a></p>",encode(token)));
        }
        if files.is_empty() {body.push_str("<p>This folder is empty.</p>");}
        for file in files {
            let href=if previews {format!("/p/{}",encode(&file.name))} else {file.raw_url()};
            let visual=if !file.protected&&file.thumbnail.is_some() {format!("<img src=\"/t/{}\" alt=\"\" loading=\"lazy\">",encode(&file.name))} else {String::new()};
            body.push_str(&format!("<article><a href=\"{href}\">{visual}{}</a></article>",escape(file.label())));
        }
        body.push_str("</main>");
        let mut response=page(&folder.name,&body);
        no_cache(&mut response);
        Ok(response)
    }).await
}

async fn drop_details(State(app): State<App>, Path(token): Path<String>) -> HttpResult {
    app.run(move |app,db| {
        let folder=Folder::lookup(db,&token,true)?.ok_or_else(||error(Status::NOT_FOUND,"upload link not found"))?;
        let state=folder.drop_state(db)?;
        let max=number_setting(db,"folder_public_upload_max_bytes",0)?;
        let owner=if folder.owner_upload>0 {folder.owner_upload} else {number_setting(db,"default_max_upload_bytes",app.max_upload)?};
        let max=if max>0 {owner.min(max)} else {owner.min(app.max_upload)};
        let mut response=json_body(json!({"folder":{"id":folder.id,"name":folder.name,
            "owner":folder.display.as_deref().filter(|name|!name.is_empty()).unwrap_or(&folder.username),"ownerUsername":folder.username,
            "open":state.reason.is_none(),"reason":state.reason.map(|(code,_)|code),"message":state.reason.map(|(_,message)|message),
            "used":state.used,"maxFiles":state.max,"closesAt":state.close.map(iso_at),"maxUploadBytes":max,
        }}));
        no_cache(&mut response);
        Ok(response)
    }).await
}

async fn drop_page(State(app): State<App>, request: Request) -> HttpResult {
    spa(&app, request).await
}

async fn avatar(State(app): State<App>, Path(id): Path<String>, request: Request) -> HttpResult {
    let asset = app
        .run(move |app, db| {
            let name = db
                .query_row("SELECT avatar FROM users WHERE id=?1", [&id], |r| {
                    r.get::<_, Option<String>>(0)
                })
                .optional()?
                .flatten();
            Ok(name.and_then(|name| {
                FsPath::new(&name).file_name().and_then(|name| {
                    asset_path(app, "avatars", app.data.join("avatars").join(name))
                })
            }))
        })
        .await?;
    let Some((path, metadata)) = asset else {
        return Ok((Status::NOT_FOUND, "No avatar").into_response());
    };
    let mut response = send_file(request, path, &metadata).await?;
    tag(&mut response, "cache-control", "public, max-age=86400")?;
    Ok(response)
}

async fn robots() -> &'static str {
    "User-agent: *\nDisallow: /\n"
}

pub async fn fallback(State(app): State<App>, request: Request) -> HttpResult {
    let path = request.uri().path();
    if path.starts_with("/api/") {
        return Err(error(Status::NOT_FOUND, "not found"));
    }
    if !matches!(
        *request.method(),
        axum::http::Method::GET | axum::http::Method::HEAD
    ) || [
        "/u/", "/t/", "/fr/", "/p/", "/s/", "/f/", "/assets/", "/raw/",
    ]
    .iter()
    .any(|prefix| path.starts_with(prefix) && *prefix != "/assets/")
    {
        return Ok(Status::NOT_FOUND.into_response());
    }
    if path.starts_with("/assets/") {
        return Ok(ServeDir::new(&app.dist)
            .oneshot(request)
            .await
            .unwrap()
            .map(Body::new));
    }
    spa(&app, request).await
}

async fn spa(app: &AppState, request: Request) -> HttpResult {
    let mut response = ServeFile::new(app.dist.join("index.html"))
        .oneshot(request)
        .await
        .unwrap()
        .map(Body::new);
    no_cache(&mut response);
    Ok(response)
}
