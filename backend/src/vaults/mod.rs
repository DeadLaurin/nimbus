mod access;
mod dav;
pub mod install;
mod keys;
mod members;
mod ops;
mod uploads;

use std::path::{Path, PathBuf};

use axum::{
    Extension, Json, Router,
    extract::{Path as RoutePath, Query, Request, State},
    http::{HeaderMap, StatusCode as Status},
    response::IntoResponse,
    routing::{get, post, put},
};
use rusqlite::{Connection, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    auth,
    server::{App, HttpError, HttpResult, RequestInfo, error, iso_now, json_body, setting},
};
use access::Action;
use ops::Conditions;

pub fn init(db: &Connection) -> anyhow::Result<()> {
    db.execute_batch(include_str!("schema.sql"))?;
    Ok(())
}

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/storage/openapi.json", get(openapi_spec))
        .route("/llms.txt", get(llms_txt))
        .route("/api/storage/settings", put(settings))
        .route("/api/storage/vaults", get(list).post(create))
        .route(
            "/api/storage/vaults/{vault}",
            axum::routing::patch(update).delete(remove_vault),
        )
        .route(
            "/api/storage/vaults/{vault}/entries",
            get(entries).post(mkdir),
        )
        .route(
            "/api/storage/vaults/{vault}/files",
            put(put_file).delete(remove_entry),
        )
        .route("/api/storage/vaults/{vault}/transfer", post(transfer))
        .route(
            "/api/storage/vaults/{vault}/entries/{entry}/content",
            get(content),
        )
        .merge(keys::routes())
        .merge(members::routes())
        .merge(uploads::routes())
        .merge(dav::routes())
}

pub(crate) fn enabled(db: &Connection) -> anyhow::Result<bool> {
    Ok(setting(db, "storage_enabled")?.as_deref() == Some("1"))
}

fn active(db: &Connection) -> Result<(), HttpError> {
    if !enabled(db)? {
        return Err(error(Status::NOT_FOUND, "Vault storage is disabled"));
    }
    Ok(())
}

const ACCESS: &str = "(?2 OR v.owner_id=?1 OR a.user_id IS NOT NULL)";
const VAULTS: &str = "v.id,v.name,v.owner_id,v.encrypted,v.quota_bytes,v.created_at,
    CASE WHEN ?2 OR v.owner_id=?1 THEN 'owner' ELSE a.role END,
    (SELECT coalesce(sum(size),0) FROM storage_entries WHERE vault_id=v.id)";

fn vault_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id":row.get::<_,String>(0)?,"name":row.get::<_,String>(1)?,"ownerId":row.get::<_,String>(2)?,"encrypted":row.get::<_,bool>(3)?,
        "quotaBytes":row.get::<_,i64>(4)?,"createdAt":row.get::<_,String>(5)?,"role":row.get::<_,String>(6)?,"usedBytes":row.get::<_,i64>(7)?,
    }))
}

async fn list(State(app): State<App>, Extension(req): Extension<RequestInfo>) -> HttpResult {
    let identity = auth::require_session(&req)?.clone();
    app.run(move |_,db| {
        active(db)?;
        let mut stmt=db.prepare(&format!("SELECT {VAULTS} FROM storage_vaults v
            LEFT JOIN storage_acl a ON a.vault_id=v.id AND a.user_id=?1 WHERE {ACCESS} ORDER BY v.name"))?;
        let vaults=stmt.query_map(params![identity.id,identity.admin],vault_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(json_body(json!({"vaults":vaults})))
    }).await
}

fn name(value: &Value) -> Result<String, HttpError> {
    let name = value.as_str().unwrap_or_default().trim();
    if name.is_empty() || name.len() > 120 || name.chars().any(char::is_control) {
        return Err(error(
            Status::BAD_REQUEST,
            "Vault name must contain 1 to 120 bytes",
        ));
    }
    Ok(name.into())
}

fn require_admin(req: &RequestInfo) -> Result<&auth::Identity, HttpError> {
    let identity = auth::require_session(req)?;
    if !identity.admin {
        return Err(error(Status::FORBIDDEN, "administrator access required"));
    }
    Ok(identity)
}

async fn settings(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Json(input): Json<Value>,
) -> HttpResult {
    require_admin(&req)?;
    let enabled = input["enabled"]
        .as_bool()
        .ok_or_else(|| error(Status::BAD_REQUEST, "enabled must be a boolean"))?;
    app.run(move |_, db| {
        db.execute(
            "INSERT INTO settings (key,value,updated_at) VALUES ('storage_enabled',?1,?2)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
            params![if enabled { "1" } else { "0" }, iso_now()],
        )?;
        Ok(json_body(json!({"enabled":enabled})))
    })
    .await
}

async fn create(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Json(input): Json<Value>,
) -> HttpResult {
    let identity = require_admin(&req)?.clone();
    let name = name(&input["name"])?;
    let quota = input["quotaBytes"].as_i64().unwrap_or(0);
    if quota < 0 {
        return Err(error(
            Status::BAD_REQUEST,
            "Vault quota must be nonnegative",
        ));
    }
    app.run(move |_, db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        active(&tx)?;
        let id = ops::hex_id();
        let encrypted = input["encrypted"].as_bool().unwrap_or(false);
        if tx.execute(
            "INSERT INTO storage_vaults (id,name,owner_id,encrypted,quota_bytes,created_at)
            VALUES (?1,?2,?3,?4,?5,?6) ON CONFLICT(name) DO NOTHING",
            params![id, name, identity.id, encrypted, quota, iso_now()],
        )? == 0
        {
            return Err(error(
                Status::CONFLICT,
                "a Vault with that name already exists",
            ));
        }
        let grant = access::grant(&tx, &access::Credential::Session(identity), &id)?;
        access::audit(&tx, &grant, &req, "vault.create", "", Value::Null)?;
        tx.commit()?;
        Ok((
            Status::CREATED,
            Json(json!({"vault":{"id":id,"name":name}})),
        )
            .into_response())
    })
    .await
}

async fn update(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    RoutePath(vault): RoutePath<String>,
    Json(input): Json<Value>,
) -> HttpResult {
    let identity = auth::require_session(&req)?.clone();
    app.run(move |_, db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let admin = identity.admin;
        let grant = access::grant(&tx, &access::Credential::Session(identity), &vault)?;
        grant.check("", Action::Manage)?;
        if let Some(value) = input.get("name") {
            let name = name(value)?;
            if tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM storage_vaults WHERE id<>?1 AND name=?2)",
                params![vault, name],
                |r| r.get::<_, bool>(0),
            )? {
                return Err(error(
                    Status::CONFLICT,
                    "a Vault with that name already exists",
                ));
            }
            tx.execute(
                "UPDATE storage_vaults SET name=?1 WHERE id=?2",
                params![name, vault],
            )?;
        }
        if let Some(value) = input["encrypted"].as_bool() {
            tx.execute(
                "UPDATE storage_vaults SET encrypted=?1 WHERE id=?2",
                params![value, vault],
            )?;
        }
        if let Some(quota) = input["quotaBytes"].as_i64() {
            if !admin {
                return Err(error(
                    Status::FORBIDDEN,
                    "only administrators can change Vault quotas",
                ));
            }
            if quota < 0 {
                return Err(error(
                    Status::BAD_REQUEST,
                    "Vault quota must be nonnegative",
                ));
            }
            tx.execute(
                "UPDATE storage_vaults SET quota_bytes=?1 WHERE id=?2",
                params![quota, vault],
            )?;
        }
        access::audit(&tx, &grant, &req, "vault.update", "", Value::Null)?;
        tx.commit()?;
        Ok(json_body(json!({"ok":true})))
    })
    .await
}

async fn remove_vault(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    RoutePath(vault): RoutePath<String>,
) -> HttpResult {
    let cred = access::Credential::Session(auth::require_session(&req)?.clone());
    app.run(move |_, db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let grant = access::grant(&tx, &cred, &vault)?;
        grant.check("", Action::Manage)?;
        let occupied = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM storage_entries WHERE vault_id=?1)",
            [&vault],
            |r| r.get::<_, bool>(0),
        )?;
        if occupied {
            return Err(error(
                Status::CONFLICT,
                "empty the Vault before deleting it",
            ));
        }
        access::audit(&tx, &grant, &req, "vault.remove", "", Value::Null)?;
        tx.execute("DELETE FROM storage_vaults WHERE id=?1", [vault])?;
        tx.commit()?;
        Ok(Status::NO_CONTENT.into_response())
    })
    .await
}

#[derive(Deserialize)]
struct Listing {
    #[serde(default)]
    prefix: String,
    #[serde(default)]
    after: String,
    #[serde(default)]
    recursive: Option<bool>,
    #[serde(default)]
    search: String,
}

async fn entries(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    RoutePath(vault): RoutePath<String>,
    Query(query): Query<Listing>,
    headers: HeaderMap,
) -> HttpResult {
    let credential = access::rest(&req, &headers)?;
    let prefix = query
        .prefix
        .strip_suffix('/')
        .unwrap_or(&query.prefix)
        .to_owned();
    ops::validate(&prefix, true)?;
    app.run(move |_, db| {
        let grant = access::grant(db, &credential, &vault)?;
        let mut results = if query.recursive.unwrap_or(true) {
            ops::recursive(db, &grant, &query.prefix, &query.after, 501)?
        } else {
            ops::children(db, &grant, &prefix, &query.after, 501, &query.search)?
        };
        let next = if results.len() > 500 {
            results.pop();
            results.last().map(|entry| entry.path.clone())
        } else {
            None
        };
        Ok(json_body(json!({"entries":results,"next":next})))
    })
    .await
}

#[derive(Deserialize)]
struct FilePath {
    path: String,
}

async fn put_file(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    RoutePath(vault): RoutePath<String>,
    Query(query): Query<FilePath>,
    request: Request,
) -> HttpResult {
    let cred = access::rest(&req, request.headers())?;
    let (entry, created) = ops::put(app, req, cred, vault, query.path, request).await?;
    Ok((
        if created { Status::CREATED } else { Status::OK },
        Json(json!({"entry":entry})),
    )
        .into_response())
}

async fn mkdir(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    RoutePath(vault): RoutePath<String>,
    headers: HeaderMap,
    Json(query): Json<FilePath>,
) -> HttpResult {
    let cred = access::rest(&req, &headers)?;
    let entry = ops::mkdir(app, req, cred, vault, query.path).await?;
    Ok((Status::CREATED, Json(json!({"entry":entry}))).into_response())
}

async fn remove_entry(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    RoutePath(vault): RoutePath<String>,
    Query(query): Query<FilePath>,
    request: Request,
) -> HttpResult {
    let cred = access::rest(&req, request.headers())?;
    let conditions = Conditions::read(&request)?;
    ops::remove(app, req, cred, vault, query.path, conditions).await?;
    Ok(Status::NO_CONTENT.into_response())
}

#[derive(Deserialize)]
struct TransferBody {
    from: String,
    to: String,
    #[serde(default)]
    copy: bool,
    #[serde(default)]
    overwrite: bool,
}

async fn transfer(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    RoutePath(vault): RoutePath<String>,
    headers: HeaderMap,
    Json(body): Json<TransferBody>,
) -> HttpResult {
    let cred = access::rest(&req, &headers)?;
    let created = ops::transfer(
        app,
        req,
        cred,
        ops::Transfer {
            vault,
            from: body.from,
            to: body.to,
            copy: body.copy,
            overwrite: body.overwrite,
            shallow: false,
        },
    )
    .await?;
    Ok((if created {
        Status::CREATED
    } else {
        Status::NO_CONTENT
    })
    .into_response())
}

#[derive(Deserialize)]
struct ContentQuery {
    #[serde(default)]
    inline: bool,
}

async fn content(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    RoutePath((vault, id)): RoutePath<(String, String)>,
    Query(query): Query<ContentQuery>,
    request: Request,
) -> HttpResult {
    let cred = access::rest(&req, request.headers())?;
    let entry = app
        .run(move |_, db| {
            let grant = access::grant(db, &cred, &vault)?;
            let entry = ops::by_id(db, &vault, &id)?;
            ops::read_check(&grant, &entry)?;
            Ok(entry)
        })
        .await?;
    ops::serve_blob(&app, entry, request, query.inline).await
}

fn path_valid(key: &str) -> bool {
    key.len() <= 1024
        && key.split('/').all(|segment| {
            !segment.is_empty()
                && segment.len() <= 255
                && !matches!(segment, "." | "..")
                && !segment.chars().any(|ch| ch.is_control() || ch == '\\')
        })
}

fn within(path: &str, prefix: &str) -> bool {
    prefix.is_empty()
        || path == prefix
        || path
            .strip_prefix(prefix)
            .is_some_and(|suffix| suffix.starts_with('/'))
}

fn virtual_path(key: &str) -> bool {
    path_valid(key) && !key.starts_with(".silo-imported/")
}

fn blob_path(data: &Path, id: &str) -> PathBuf {
    data.join("storage")
        .join("blobs")
        .join(&id[..2])
        .join(&id[2..4])
        .join(id)
}

async fn openapi_spec(State(app): State<App>) -> HttpResult {
    app.run(|_, db| {
        active(db)?;
        Ok(json_body(json!({
            "openapi": "3.1.0",
            "info": {
                "title": "Nimbus Storage Vaults API",
                "version": crate::server::VERSION,
                "description": "Local-disk File Storage Vaults REST & WebDAV API."
            },
            "components": {
                "securitySchemes": {
                    "bearerAuth": { "type": "http", "scheme": "bearer", "bearerFormat": "nmb_st_..." },
                    "apiKeyAuth": { "type": "apiKey", "in": "header", "name": "X-API-Key" }
                }
            },
            "paths": {
                "/api/storage/vaults": {
                    "get": { "summary": "List accessible storage vaults" },
                    "post": { "summary": "Create a storage vault" }
                },
                "/api/storage/vaults/{vault}": {
                    "patch": { "summary": "Update vault settings or quota" },
                    "delete": { "summary": "Delete an empty vault" }
                },
                "/api/storage/vaults/{vault}/entries": {
                    "get": { "summary": "List directory entries (prefix, recursive, search)" },
                    "post": { "summary": "Create a directory" }
                },
                "/api/storage/vaults/{vault}/files": {
                    "put": { "summary": "Upload or overwrite a file by ?path=..." },
                    "delete": { "summary": "Delete a file or directory by ?path=..." }
                },
                "/api/storage/vaults/{vault}/uploads": {
                    "post": { "summary": "Start a resumable chunked upload session" }
                },
                "/api/storage/vaults/{vault}/uploads/{id}": {
                    "patch": { "summary": "Append a chunk (optional X-Upload-Offset)" },
                    "delete": { "summary": "Abort and clean up a chunked upload session" }
                },
                "/api/storage/vaults/{vault}/uploads/{id}/complete": {
                    "post": { "summary": "Finalize a chunked upload into the Vault" }
                },
                "/api/storage/vaults/{vault}/transfer": {
                    "post": { "summary": "Move, rename, or copy an entry" }
                },
                "/api/storage/vaults/{vault}/entries/{entry}/content": {
                    "get": { "summary": "Download file bytes (supports Range, ETag)" }
                },
                "/api/storage/vaults/{vault}/keys": {
                    "get": { "summary": "List scoped nmb_st_... keys" },
                    "post": { "summary": "Create a scoped storage key" }
                },
                "/api/storage/download": {
                    "get": { "summary": "Download via short-lived HMAC-signed URL" }
                }
            }
        })))
    })
    .await
}

async fn llms_txt(State(app): State<App>, Extension(req): Extension<RequestInfo>) -> HttpResult {
    app.run(move |app, db| {
        let base = app.site_url(db, &req)?;
        let storage_on = enabled(db)?;
        let mut body = format!(
            "# Nimbus\n\nSelf-hosted file sharing and storage server at {base}.\n\n## Public Endpoints\n- Raw files: {base}/u/<name>\n- Preview pages: {base}/p/<name>\n- Thumbnails: {base}/t/<name>\n- Public galleries: {base}/f/<id>\n- Short links: {base}/s/<code>\n- Folder drops: {base}/d/<token>\n\n## Upload API\n- POST {base}/api/upload (Authorization: nmb_... or Bearer nmb_...)\n- POST {base}/api/upload/partial (resumable chunked uploads)\n- POST {base}/api/shorten (create short links)\n"
        );
        if storage_on {
            body.push_str(&format!(
                "\n## Storage Vaults (REST & WebDAV)\n- OpenAPI spec: {base}/api/storage/openapi.json\n- REST base: {base}/api/storage/vaults (Authorization: Bearer nmb_st_... or X-API-Key)\n- WebDAV endpoint: {base}/dav/<vault>/ (HTTP Basic Auth with scoped nmb_st_... key)\n"
            ));
        }
        Ok((
            [(axum::http::header::CONTENT_TYPE, "text/plain; charset=utf-8")],
            body,
        )
            .into_response())
    })
    .await
}
