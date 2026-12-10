use std::{
    fs::{self, File},
    path::{Path, PathBuf},
};

use axum::{
    body::Body,
    extract::Request,
    http::{HeaderValue, StatusCode as Status},
    response::IntoResponse,
};
use futures_util::StreamExt;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Serialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;
use tokio::io::AsyncWriteExt;
use tower::ServiceExt;
use tower_http::services::ServeFile;

use super::{
    access::{self, Action, Credential, Grant},
    blob_path, path_valid, within,
};
use crate::{
    framed,
    public::encode,
    server::{App, AppState, HttpError, HttpResult, RequestInfo, error, header_str, iso_now},
    upload::Published,
};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: Option<String>,
    pub path: String,
    #[serde(rename = "isDirectory")]
    pub directory: bool,
    pub size: i64,
    pub etag: String,
    pub content_type: String,
    pub encrypted: bool,
    pub created_at: String,
    pub updated_at: String,
    pub source_key: Option<String>,
    pub display_name: Option<String>,
    #[serde(skip)]
    pub(crate) blob: Option<String>,
    #[serde(skip)]
    wrapped: Option<String>,
}

impl Entry {
    fn row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            path: row.get(1)?,
            directory: row.get(2)?,
            size: row.get(3)?,
            etag: row.get(4)?,
            content_type: row.get(5)?,
            encrypted: row.get(6)?,
            created_at: row.get(7)?,
            updated_at: row.get(8)?,
            source_key: row.get(9)?,
            display_name: row.get(10)?,
            blob: row.get(11)?,
            wrapped: row.get(12)?,
        })
    }

    fn implicit(path: &str, created: &str) -> Self {
        Self {
            id: None,
            path: path.into(),
            directory: true,
            size: 0,
            etag: String::new(),
            content_type: "httpd/unix-directory".into(),
            encrypted: false,
            created_at: created.into(),
            updated_at: created.into(),
            source_key: None,
            display_name: None,
            blob: None,
            wrapped: None,
        }
    }

    pub fn name(&self) -> &str {
        self.path.rsplit('/').next().unwrap_or(&self.path)
    }
}

const FIELDS: &str = "e.id,e.path,e.is_dir,e.size,e.etag,e.content_type,e.encrypted,e.created_at,e.updated_at,x.source_key,x.display_name,e.blob_rel_path,e.wrapped_key";
const JOIN: &str = "storage_entries e LEFT JOIN storage_silo_objects x ON x.entry_id=e.id";

pub fn exact(db: &Connection, vault: &str, path: &str) -> Result<Option<Entry>, HttpError> {
    Ok(db
        .query_row(
            &format!("SELECT {FIELDS} FROM {JOIN} WHERE e.vault_id=?1 AND e.path=?2"),
            params![vault, path],
            Entry::row,
        )
        .optional()?)
}

pub fn by_id(db: &Connection, vault: &str, id: &str) -> Result<Entry, HttpError> {
    db.query_row(
        &format!("SELECT {FIELDS} FROM {JOIN} WHERE e.vault_id=?1 AND e.id=?2"),
        params![vault, id],
        Entry::row,
    )
    .optional()?
    .ok_or_else(missing)
}

pub fn lookup(db: &Connection, g: &Grant, path: &str) -> Result<Option<Entry>, HttpError> {
    if path.is_empty() {
        return Ok(Some(Entry::implicit("", &g.created)));
    }
    if let Some(entry) = exact(db, &g.vault, path)? {
        return Ok(Some(entry));
    }
    let has = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM storage_entries WHERE vault_id=?1 AND path>=?2 AND path<?3)",
        params![g.vault, format!("{path}/"), format!("{path}0")],
        |row| row.get::<_, bool>(0),
    )?;
    Ok(has.then(|| Entry::implicit(path, &g.created)))
}

pub fn missing() -> HttpError {
    error(Status::NOT_FOUND, "Vault entry not found")
}

pub fn children(
    db: &Connection,
    g: &Grant,
    path: &str,
    after: &str,
    limit: i64,
    search: &str,
) -> Result<Vec<Entry>, HttpError> {
    g.check(path, Action::Read)?;
    let parent = lookup(db, g, path)?.ok_or_else(missing)?;
    if !parent.directory {
        return Err(error(Status::CONFLICT, "Vault entry is a file"));
    }
    let lower = if path.is_empty() {
        String::new()
    } else {
        format!("{path}/")
    };
    // An ancestor listing of a restricted key reveals only the branch to its prefix.
    if !within(path, &g.prefix) {
        let next = g
            .prefix
            .strip_prefix(&lower)
            .unwrap_or_default()
            .split('/')
            .next()
            .unwrap_or_default();
        let branch = format!("{lower}{next}");
        return if branch.as_str() > after && next.to_lowercase().contains(&search.to_lowercase()) {
            Ok(lookup(db, g, &branch)?.into_iter().collect())
        } else {
            Ok(Vec::new())
        };
    }
    let upper = if path.is_empty() {
        None
    } else {
        Some(format!("{path}0"))
    };
    let mut statement=db.prepare(
        "WITH candidates AS (
           SELECT path, substr(path,length(?2)+1) rest FROM storage_entries WHERE vault_id=?1 AND path>=?2 AND (?3 IS NULL OR path<?3)
         ), children AS (
           SELECT DISTINCT CASE WHEN instr(rest,'/')=0 THEN path ELSE ?2||substr(rest,1,instr(rest,'/')-1) END child
           FROM candidates WHERE rest<>''
         ) SELECT child FROM children WHERE child>?4 AND instr(lower(substr(child,length(?2)+1)),lower(?6))>0 ORDER BY child LIMIT ?5"
    )?;
    let paths = statement
        .query_map(params![g.vault, lower, upper, after, limit, search], |r| {
            r.get::<_, String>(0)
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut rows = Vec::with_capacity(paths.len());
    for path in paths {
        rows.push(
            exact(db, &g.vault, &path)?.unwrap_or_else(|| Entry::implicit(&path, &g.created)),
        );
    }
    Ok(rows)
}

pub fn recursive(
    db: &Connection,
    g: &Grant,
    prefix: &str,
    after: &str,
    limit: i64,
) -> Result<Vec<Entry>, HttpError> {
    g.check(prefix.trim_end_matches('/'), Action::Read)?;
    let mut statement = db.prepare(&format!(
        "SELECT {FIELDS} FROM {JOIN} WHERE e.vault_id=?1
        AND substr(e.path,1,length(?2))=?2 AND e.path>?3
        AND (?4='' OR e.path=?4 OR (e.path>=?4||'/' AND e.path<?4||'0'))
        ORDER BY e.path LIMIT ?5"
    ))?;
    let rows = statement
        .query_map(params![g.vault, prefix, after, g.prefix, limit], Entry::row)?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}

pub fn validate(path: &str, root: bool) -> Result<(), HttpError> {
    if (path.is_empty() && root) || path_valid(path) {
        Ok(())
    } else {
        Err(error(Status::BAD_REQUEST, "invalid Vault path"))
    }
}

fn parent(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(parent, _)| parent)
}

fn parent_exists(db: &Connection, g: &Grant, path: &str) -> Result<(), HttpError> {
    if lookup(db, g, parent(path))?.is_some_and(|entry| entry.directory) {
        Ok(())
    } else {
        Err(error(Status::CONFLICT, "parent folder does not exist"))
    }
}

pub fn read_check(g: &Grant, entry: &Entry) -> Result<(), HttpError> {
    g.check(&entry.path, Action::Read)?;
    if !entry.directory && !within(&entry.path, &g.prefix) {
        return Err(error(
            Status::FORBIDDEN,
            "Vault access denied for this path or action",
        ));
    }
    Ok(())
}

pub fn blob(data: &Path, ref_path: &str) -> anyhow::Result<PathBuf> {
    let root = data.join("storage").join("blobs");
    let file = data.join(ref_path).canonicalize()?;
    anyhow::ensure!(
        file.starts_with(root) && file.is_file(),
        "Vault file is outside the blob directory"
    );
    Ok(file)
}

pub async fn serve_blob(
    app: &AppState,
    entry: Entry,
    mut request: Request,
    inline: bool,
) -> HttpResult {
    let Some(relative) = entry.blob.as_deref().filter(|_| !entry.directory) else {
        return Err(missing());
    };
    let file = blob(&app.data, relative)?;
    let metadata = fs::metadata(&file)?;
    let etag = quoted(&entry.etag);
    let if_range = header_str(request.headers(), "if-range");
    if !if_range.is_empty() {
        let fresh = if_range == etag
            || httpdate::parse_http_date(if_range)
                .ok()
                .zip(metadata.modified().ok())
                .is_some_and(|(date, updated)| {
                    updated
                        .duration_since(date)
                        .map_or(true, |d| d.as_secs() == 0)
                });
        if !fresh {
            request.headers_mut().remove("range");
        }
        request.headers_mut().remove("if-range");
    }
    let is_not_modified = matches_etag(
        header_str(request.headers(), "if-none-match"),
        Some(&entry),
        true,
    );
    if !header_str(request.headers(), "if-match").is_empty()
        && !matches_etag(
            header_str(request.headers(), "if-match"),
            Some(&entry),
            false,
        )
    {
        return Ok(Status::PRECONDITION_FAILED.into_response());
    }
    let mut response = if is_not_modified {
        Status::NOT_MODIFIED.into_response()
    } else if let Some(key) = &entry.wrapped {
        framed::asset(
            request,
            &file,
            u64::try_from(entry.size)?,
            key,
            &app.secret,
            &metadata,
        )
        .await?
    } else {
        ServeFile::new(file)
            .oneshot(request)
            .await
            .unwrap()
            .map(Body::new)
    };
    let mime = HeaderValue::from_str(&entry.content_type)
        .unwrap_or(HeaderValue::from_static("application/octet-stream"));
    let safe = matches!(
        entry.content_type.as_str(),
        "image/png"
            | "image/jpeg"
            | "image/webp"
            | "image/gif"
            | "image/avif"
            | "application/pdf"
            | "text/plain"
    ) || entry.content_type.starts_with("video/")
        || entry.content_type.starts_with("audio/");
    let disposition = if inline && safe {
        "inline"
    } else {
        "attachment"
    };
    let name = entry
        .display_name
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| entry.name());
    let headers = response.headers_mut();
    headers.insert("etag", HeaderValue::from_str(&etag)?);
    headers.insert("content-type", mime);
    headers.insert(
        "content-disposition",
        HeaderValue::from_str(&format!(
            "{disposition}; filename*=UTF-8''{}",
            encode(name).replace('\'', "%27")
        ))?,
    );
    headers.insert(
        "cache-control",
        HeaderValue::from_static("private, no-store"),
    );
    headers.insert(
        "content-security-policy",
        HeaderValue::from_static("default-src 'none'; sandbox"),
    );
    Ok(response)
}

pub fn quoted(etag: &str) -> String {
    format!("\"{etag}\"")
}

fn matches_etag(condition: &str, entry: Option<&Entry>, weak: bool) -> bool {
    let Some(entry) = entry else {
        return false;
    };
    let tag = quoted(&entry.etag);
    condition.split(',').map(str::trim).any(|s| {
        s == "*"
            || if weak {
                s.trim_start_matches("W/") == tag
            } else {
                s == tag
            }
    })
}

#[derive(Default)]
pub struct Conditions {
    matching: String,
    nonmatching: String,
}

impl Conditions {
    pub fn read(request: &Request) -> Result<Self, HttpError> {
        if request.headers().contains_key("if") {
            return Err(error(
                Status::PRECONDITION_FAILED,
                "WebDAV lock conditions are unavailable",
            ));
        }
        Ok(Self {
            matching: header_str(request.headers(), "if-match").into(),
            nonmatching: header_str(request.headers(), "if-none-match").into(),
        })
    }
    pub fn check(&self, entry: Option<&Entry>) -> Result<(), HttpError> {
        if (!self.matching.is_empty() && !matches_etag(&self.matching, entry, false))
            || matches_etag(&self.nonmatching, entry, true)
        {
            return Err(error(Status::PRECONDITION_FAILED, "Vault entry changed"));
        }
        Ok(())
    }
}

fn temp(app: &AppState) -> Result<NamedTempFile, HttpError> {
    let root = app.data.join("storage");
    let dir = root.join("tmp");
    fs::create_dir_all(&dir)?;
    if dir.canonicalize()? != dir {
        return Err(anyhow::anyhow!("Vault temp directory contains a symbolic link").into());
    }
    Ok(NamedTempFile::new_in(dir)?)
}

fn publish(
    app: &AppState,
    id: &str,
    published: &mut Published,
    source: &Path,
) -> Result<String, HttpError> {
    let destination = blob_path(&app.data, id);
    let parent = destination.parent().context("missing Vault blob parent")?;
    fs::create_dir_all(parent)?;
    if parent.canonicalize()? != parent {
        return Err(anyhow::anyhow!("Vault blob directory contains a symbolic link").into());
    }
    published.link(source, &destination)?;
    for directory in parent.ancestors().take(4) {
        File::open(directory)?.sync_all()?;
    }
    Ok(destination
        .strip_prefix(&app.data)?
        .to_str()
        .context("Vault blob path is not UTF-8")?
        .into())
}

use anyhow::Context;

struct Staged {
    input: NamedTempFile,
    size: i64,
    etag: String,
    mime: String,
}

async fn read_body(app: &AppState, request: Request) -> Result<Staged, HttpError> {
    let mime = header_str(request.headers(), "content-type")
        .split(';')
        .next()
        .filter(|s| s.contains('/'))
        .unwrap_or("application/octet-stream")
        .to_owned();
    if header_str(request.headers(), "content-length")
        .parse::<i64>()
        .is_ok_and(|n| n > app.max_upload)
    {
        return Err(error(
            Status::PAYLOAD_TOO_LARGE,
            "Vault file exceeds the server upload limit",
        ));
    }
    let input = temp(app)?;
    let mut output = tokio::fs::File::from_std(input.reopen()?);
    let mut body = request.into_body().into_data_stream();
    let mut sha = Sha256::new();
    let mut size: i64 = 0;
    while let Some(chunk) = body.next().await {
        let chunk = chunk.map_err(|_| error(Status::BAD_REQUEST, "incomplete Vault upload"))?;
        size = size.saturating_add(chunk.len() as i64);
        if size > app.max_upload {
            return Err(error(
                Status::PAYLOAD_TOO_LARGE,
                "Vault file exceeds the server upload limit",
            ));
        }
        output.write_all(&chunk).await?;
        sha.update(&chunk);
    }
    output.flush().await?;
    Ok(Staged {
        input,
        size,
        etag: format!("{:x}", sha.finalize()),
        mime,
    })
}

pub(crate) fn quota(
    db: &Connection,
    g: &Grant,
    added: i64,
    reclaimed: i64,
) -> Result<(), HttpError> {
    if g.quota > 0 {
        let used = db.query_row(
            "SELECT coalesce(sum(size),0) FROM storage_entries WHERE vault_id=?1",
            [&g.vault],
            |r| r.get::<_, i64>(0),
        )?;
        let reserved = db
            .query_row(
                "SELECT coalesce(sum(size),0) FROM storage_upload_sessions WHERE vault_id=?1 AND expires_at>?2",
                params![&g.vault, crate::server::now_ms()],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0);
        if used
            .saturating_add(reserved)
            .saturating_sub(reclaimed)
            .saturating_add(added)
            > g.quota
        {
            return Err(error(Status::INSUFFICIENT_STORAGE, "Vault quota exceeded"));
        }
    }
    Ok(())
}

pub(crate) fn purge(app: &AppState, prev: impl IntoIterator<Item = String>) {
    for old in prev {
        if let Ok(path) = blob(&app.data, &old)
            && let Err(error) = fs::remove_file(path)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            eprintln!("could not remove replaced Vault blob: {error}");
        }
    }
}

pub async fn put(
    app: App,
    info: RequestInfo,
    cred: Credential,
    vault: String,
    path: String,
    request: Request,
) -> Result<(Entry, bool), HttpError> {
    validate(&path, false)?;
    let conditions = Conditions::read(&request)?;
    let before = cred.clone();
    let target = vault.clone();
    let pathname = path.clone();
    app.run(move |_, db| {
        let grant = access::grant(db, &before, &target)?;
        grant.check(&pathname, Action::Write)?;
        parent_exists(db, &grant, &pathname)?;
        Ok(())
    })
    .await?;
    let _slot = app.upload_slots.acquire().await?;
    let staged = read_body(&app, request).await?;
    app.run(move |app,db| {
        let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let grant=access::grant(&tx,&cred,&vault)?;
        grant.check(&path,Action::Write)?;
        parent_exists(&tx,&grant,&path)?;
        let previous=lookup(&tx,&grant,&path)?;
        if previous.as_ref().is_some_and(|e|e.directory) {
            return Err(error(Status::CONFLICT,"a folder occupies the destination"));
        }
        conditions.check(previous.as_ref())?;
        quota(&tx,&grant,staged.size,previous.as_ref().map_or(0,|e|e.size))?;
        let mut published=Published::new();
        let encrypted=if grant.encrypted || previous.as_ref().is_some_and(|entry|entry.encrypted) {
            let mut out=temp(app)?;
            let key=framed::encrypt_file(File::open(staged.input.path())?,out.as_file_mut(),&app.secret)?;
            Some((out,key))
        } else {None};
        let source=encrypted.as_ref().map_or(&staged.input,|(f,_)|f);
        let reference=publish(app,&hex_id(),&mut published,source.path())?;
        let id=previous.as_ref().and_then(|entry|entry.id.clone()).unwrap_or_else(hex_id);
        let now=iso_now();
        let wrapped=encrypted.as_ref().map(|(_,key)|key);
        let status=previous.is_none();
        tx.execute("INSERT INTO storage_entries (id,vault_id,path,size,etag,content_type,blob_rel_path,encrypted,wrapped_key,uploaded_by,created_at,updated_at)
            VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?11)
            ON CONFLICT(vault_id,path) DO UPDATE SET size=excluded.size,etag=excluded.etag,content_type=excluded.content_type,
            blob_rel_path=excluded.blob_rel_path,encrypted=excluded.encrypted,wrapped_key=excluded.wrapped_key,updated_at=excluded.updated_at",
            params![id,vault,path,staged.size,staged.etag,staged.mime,reference,wrapped.is_some(),wrapped,grant.actor,now])?;
        access::audit(&tx,&grant,&info,"vault.put",&path,json!({"bytes":staged.size}))?;
        let entry=by_id(&tx,&vault,&id)?;
        published.sync()?;
        tx.commit()?;
        published.keep();
        purge(app,previous.and_then(|entry|entry.blob));
        Ok((entry,status))
    }).await
}

pub fn hex_id() -> String {
    use rand::{RngCore, rngs::OsRng};
    let mut bytes = [0u8; 16];
    OsRng.fill_bytes(&mut bytes);
    data_encoding::HEXLOWER.encode(&bytes)
}

pub async fn mkdir(
    app: App,
    info: RequestInfo,
    cred: Credential,
    vault: String,
    path: String,
) -> Result<Entry, HttpError> {
    validate(&path, false)?;
    app.run(move |_,db| {
        let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let grant=access::grant(&tx,&cred,&vault)?;
        grant.check(&path,Action::Write)?;
        parent_exists(&tx,&grant,&path)?;
        if lookup(&tx,&grant,&path)?.is_some() {return Err(error(Status::METHOD_NOT_ALLOWED,"Vault entry already exists"));}
        let id=hex_id();
        tx.execute("INSERT INTO storage_entries (id,vault_id,path,is_dir,size,etag,content_type,uploaded_by,created_at,updated_at)
            VALUES (?1,?2,?3,1,0,'','httpd/unix-directory',?4,?5,?5)",params![id,vault,path,grant.actor,iso_now()])?;
        access::audit(&tx,&grant,&info,"vault.mkdir",&path,json!(null))?;
        let entry=by_id(&tx,&vault,&id)?;
        tx.commit()?;
        Ok(entry)
    }).await
}

fn subtree(db: &Connection, vault: &str, path: &str) -> Result<Vec<Entry>, HttpError> {
    let mut statement = db.prepare(&format!(
        "SELECT {FIELDS} FROM {JOIN} WHERE e.vault_id=?1
         AND (e.path=?2 OR (e.path>=?2||'/' AND e.path<?2||'0')) ORDER BY e.path"
    ))?;
    Ok(statement
        .query_map(params![vault, path], Entry::row)?
        .collect::<rusqlite::Result<_>>()?)
}

fn delete_rows(db: &Connection, vault: &str, path: &str) -> Result<Vec<String>, HttpError> {
    let mut stmt = db.prepare(
        "DELETE FROM storage_entries WHERE vault_id=?1
        AND (path=?2 OR (path>=?2||'/' AND path<?2||'0')) RETURNING blob_rel_path",
    )?;
    let paths = stmt
        .query_map(params![vault, path], |r| r.get::<_, Option<String>>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(paths.into_iter().flatten().collect())
}

pub async fn remove(
    app: App,
    info: RequestInfo,
    cred: Credential,
    vault: String,
    path: String,
    conditions: Conditions,
) -> Result<(), HttpError> {
    validate(&path, false)?;
    app.run(move |app, db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let grant = access::grant(&tx, &cred, &vault)?;
        grant.check(&path, Action::Delete)?;
        let existing = lookup(&tx, &grant, &path)?.ok_or_else(missing)?;
        conditions.check(Some(&existing))?;
        let deleted = delete_rows(&tx, &vault, &path)?;
        access::audit(&tx, &grant, &info, "vault.delete", &path, json!(null))?;
        tx.commit()?;
        purge(app, deleted);
        Ok(())
    })
    .await
}

pub struct Transfer {
    pub vault: String,
    pub from: String,
    pub to: String,
    pub copy: bool,
    pub overwrite: bool,
    pub shallow: bool,
}

pub async fn transfer(
    app: App,
    info: RequestInfo,
    cred: Credential,
    operation: Transfer,
) -> Result<bool, HttpError> {
    let Transfer {
        vault,
        from,
        to,
        copy,
        overwrite,
        shallow,
    } = operation;
    validate(&from, false)?;
    validate(&to, false)?;
    if within(&from, &to) || within(&to, &from) {
        return Err(error(Status::FORBIDDEN, "source and destination overlap"));
    }
    app.run(move |app,db| {
        let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let grant=access::grant(&tx,&cred,&vault)?;
        grant.check(&from,Action::Read)?;
        if !within(&from,&grant.prefix) {return Err(error(Status::FORBIDDEN,"source is outside the key scope"));}
        if !copy {grant.check(&from,Action::Delete)?;}
        grant.check(&to,Action::Write)?;
        parent_exists(&tx,&grant,&to)?;
        let source=lookup(&tx,&grant,&from)?.ok_or_else(missing)?;
        let existing=lookup(&tx,&grant,&to)?;
        if existing.is_some() && !overwrite {return Err(error(Status::PRECONDITION_FAILED,"destination already exists"));}
        let old=if existing.is_some() {
            grant.check(&to,Action::Delete)?;
            delete_rows(&tx,&vault,&to)?
        } else {Vec::new()};
        let mut published=Published::new();
        if copy {
            let entries=if shallow&&source.directory {vec![source]} else {subtree(&tx,&vault,&from)?};
            let added=entries.iter().fold(0i64,|sum,entry|sum.saturating_add(entry.size));
            // The deleted rows are already absent from aggregate usage in this transaction.
            quota(&tx,&grant,added,0)?;
            for entry in entries {
                let id=hex_id();
                let path=format!("{to}{}",&entry.path[from.len()..]);
                validate(&path,false)?;
                let reference=entry.blob.as_deref().map(|relative| {
                    let source=blob(&app.data,relative)?;
                    publish(app,&id,&mut published,&source)
                }).transpose()?;
                tx.execute("INSERT INTO storage_entries (id,vault_id,path,is_dir,size,etag,content_type,blob_rel_path,encrypted,wrapped_key,uploaded_by,created_at,updated_at)
                    VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?12)",
                    params![id,vault,path,entry.directory,entry.size,entry.etag,entry.content_type,reference,entry.encrypted,entry.wrapped,grant.actor,iso_now()])?;
                if let Some(source)=&entry.id {
                    tx.execute("INSERT INTO storage_dav_props (entry_id,namespace,name,xml)
                        SELECT ?1,namespace,name,xml FROM storage_dav_props WHERE entry_id=?2",params![id,source])?;
                }
            }
        } else {
            for entry in subtree(&tx,&vault,&from)? {
                validate(&format!("{to}{}",&entry.path[from.len()..]),false)?;
            }
            tx.execute("UPDATE storage_entries SET path=?3||substr(path,length(?2)+1),updated_at=?4 WHERE vault_id=?1
               AND (path=?2 OR (path>=?2||'/' AND path<?2||'0'))",
                params![vault,from,to,iso_now()])?;
        }
        access::audit(&tx,&grant,&info,if copy {"vault.copy"} else {"vault.move"},&from,json!({"destination":to}))?;
        published.sync()?;
        tx.commit()?;
        published.keep();
        purge(app,old);
        Ok(existing.is_none())
    }).await
}
