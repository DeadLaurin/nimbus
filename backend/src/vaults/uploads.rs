use std::{
    fs::{self, File, OpenOptions},
    io::{BufReader, Read, Seek, SeekFrom, Write},
    path::PathBuf,
};

use axum::{
    Extension, Json, Router,
    extract::{Path as RoutePath, Request, State},
    http::StatusCode as Status,
    response::IntoResponse,
    routing::{patch, post},
};
use futures_util::StreamExt;
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};

use super::{
    access::{self, Action},
    blob_path, ops,
};
use crate::{
    framed,
    server::{App, HttpResult, RequestInfo, error, iso_now, json_body, now_ms},
    upload::Published,
};

const SESSION_TTL_MS: i64 = 24 * 60 * 60 * 1000;

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/storage/vaults/{vault}/uploads", post(start))
        .route(
            "/api/storage/vaults/{vault}/uploads/{id}",
            patch(append).delete(abort),
        )
        .route(
            "/api/storage/vaults/{vault}/uploads/{id}/complete",
            post(complete),
        )
}

fn part_path(data: &std::path::Path, id: &str) -> PathBuf {
    data.join("storage")
        .join("tmp")
        .join(format!("chunk-{id}.part"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartBody {
    path: String,
    size: i64,
    #[serde(default)]
    content_type: Option<String>,
}

async fn start(
    State(app): State<App>,
    RoutePath(vault): RoutePath<String>,
    Extension(req): Extension<RequestInfo>,
    headers: axum::http::HeaderMap,
    Json(body): Json<StartBody>,
) -> HttpResult {
    let cred = access::rest(&req, &headers)?;
    ops::validate(&body.path, false)?;
    if body.size < 0 || body.size > app.max_upload {
        return Err(error(
            Status::PAYLOAD_TOO_LARGE,
            "Vault file exceeds the server upload limit",
        ));
    }
    let mime = body
        .content_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("application/octet-stream")
        .to_string();
    let path = body.path;
    let size = body.size;
    app.run(move |app, db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let grant = access::grant(&tx, &cred, &vault)?;
        grant.check(&path, Action::Write)?;
        let previous = ops::lookup(&tx, &grant, &path)?;
        if previous.as_ref().is_some_and(|e| e.directory) {
            return Err(error(Status::CONFLICT, "a folder occupies the destination"));
        }
        ops::quota(
            &tx,
            &grant,
            size,
            previous.as_ref().map_or(0, |e| e.size).saturating_add(size),
        )?;
        let id = ops::hex_id();
        let expires = now_ms().saturating_add(SESSION_TTL_MS);
        let now = iso_now();
        tx.execute(
            "INSERT INTO storage_upload_sessions (id,vault_id,path,size,received,content_type,actor,expires_at,created_at)
             VALUES (?1,?2,?3,?4,0,?5,?6,?7,?8)",
            params![id, vault, path, size, mime, grant.actor, expires, now],
        )?;
        tx.commit()?;
        let staging = part_path(&app.data, &id);
        if let Some(parent) = staging.parent() {
            fs::create_dir_all(parent)?;
        }
        File::create(&staging)?;
        Ok((
            Status::CREATED,
            Json(json!({
                "upload": {
                    "id": id,
                    "vaultId": vault,
                    "path": path,
                    "size": size,
                    "received": 0,
                    "chunkSize": app.chunk_size,
                    "expiresAt": expires,
                }
            })),
        )
            .into_response())
    })
    .await
}

async fn append(
    State(app): State<App>,
    RoutePath((vault, id)): RoutePath<(String, String)>,
    Extension(req): Extension<RequestInfo>,
    request: Request,
) -> HttpResult {
    let cred = access::rest(&req, request.headers())?;
    let expected_offset = request
        .headers()
        .get("x-upload-offset")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<i64>().ok());
    let (vault_check, id_check, cred_check) = (vault.clone(), id.clone(), cred.clone());
    let (size, received, path) = app
        .run(move |_, db| {
            let grant = access::grant(db, &cred_check, &vault_check)?;
            let row: Option<(String, i64, i64, i64)> = db
                .query_row(
                    "SELECT path,size,received,expires_at FROM storage_upload_sessions WHERE id=?1 AND vault_id=?2 AND actor=?3",
                    params![id_check, vault_check, grant.actor],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()?;
            let Some((path, size, received, expires_at)) = row else {
                return Err(error(Status::NOT_FOUND, "upload session not found"));
            };
            if expires_at <= now_ms() {
                return Err(error(Status::GONE, "upload session expired"));
            }
            grant.check(&path, Action::Write)?;
            if let Some(off) = expected_offset
                && off != received
            {
                return Err(error(Status::CONFLICT, "upload offset mismatch"));
            }
            Ok((size, received, path))
        })
        .await?;

    let _slot = app.upload_slots.acquire().await?;
    let staging = part_path(&app.data, &id);
    let mut file = OpenOptions::new()
        .write(true)
        .open(&staging)
        .map_err(|_| error(Status::NOT_FOUND, "upload staging file missing"))?;
    file.seek(SeekFrom::Start(received as u64))?;
    let mut stream = request.into_body().into_data_stream();
    let mut added: i64 = 0;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| error(Status::BAD_REQUEST, "incomplete upload chunk"))?;
        added = added.saturating_add(chunk.len() as i64);
        if received.saturating_add(added) > size {
            return Err(error(
                Status::PAYLOAD_TOO_LARGE,
                "chunk exceeds declared upload size",
            ));
        }
        file.write_all(&chunk)?;
    }
    file.flush()?;
    let new_received = received.saturating_add(added);
    let _ = path;
    app.run(move |_, db| {
        let updated = db.execute(
            "UPDATE storage_upload_sessions SET received=?1 WHERE id=?2 AND vault_id=?3 AND received=?4",
            params![new_received, id, vault, received],
        )?;
        if updated != 1 {
            return Err(error(Status::CONFLICT, "concurrent upload chunk conflict"));
        }
        Ok(json_body(json!({
            "upload": {
                "id": id,
                "received": new_received,
                "size": size,
            }
        })))
    })
    .await
}

async fn complete(
    State(app): State<App>,
    RoutePath((vault, id)): RoutePath<(String, String)>,
    Extension(req): Extension<RequestInfo>,
    headers: axum::http::HeaderMap,
) -> HttpResult {
    let cred = access::rest(&req, &headers)?;
    app.run(move |app, db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let grant = access::grant(&tx, &cred, &vault)?;
        let row: Option<(String, i64, i64, String, i64)> = tx
            .query_row(
                "SELECT path,size,received,content_type,expires_at FROM storage_upload_sessions WHERE id=?1 AND vault_id=?2 AND actor=?3",
                params![id, vault, grant.actor],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()?;
        let Some((path, size, received, mime, expires_at)) = row else {
            return Err(error(Status::NOT_FOUND, "upload session not found"));
        };
        if expires_at <= now_ms() {
            return Err(error(Status::GONE, "upload session expired"));
        }
        if received != size {
            return Err(error(
                Status::CONFLICT,
                format!("upload incomplete ({received} of {size} bytes received)"),
            ));
        }
        grant.check(&path, Action::Write)?;
        let previous = ops::lookup(&tx, &grant, &path)?;
        if previous.as_ref().is_some_and(|e| e.directory) {
            return Err(error(Status::CONFLICT, "a folder occupies the destination"));
        }
        ops::quota(
            &tx,
            &grant,
            size,
            previous.as_ref().map_or(0, |e| e.size).saturating_add(size),
        )?;

        let staging = part_path(&app.data, &id);
        let mut reader = BufReader::new(File::open(&staging)?);
        let mut hasher = Sha256::new();
        let mut buf = [0u8; 64 * 1024];
        loop {
            let n = reader.read(&mut buf)?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        let etag = format!("{:x}", hasher.finalize());

        let blob_id = ops::hex_id();
        let dest = blob_path(&app.data, &blob_id);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut published = Published::new();
        let wrapped = if grant.encrypted || previous.as_ref().is_some_and(|e| e.encrypted) {
            let mut enc_tmp = tempfile::NamedTempFile::new_in(app.data.join("storage").join("tmp"))?;
            let key = framed::encrypt_file(File::open(&staging)?, enc_tmp.as_file_mut(), &app.secret)?;
            published.add(&enc_tmp, &dest)?;
            Some(key)
        } else {
            published.link(&staging, &dest)?;
            None
        };

        let rel_path = format!(
            "storage/blobs/{}/{}/{}",
            &blob_id[..2],
            &blob_id[2..4],
            blob_id
        );
        let entry_id = previous
            .as_ref()
            .and_then(|e| e.id.clone())
            .unwrap_or_else(ops::hex_id);
        let now = iso_now();
        tx.execute(
            "INSERT INTO storage_entries (id,vault_id,path,size,etag,content_type,blob_rel_path,encrypted,wrapped_key,uploaded_by,created_at,updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?11)
             ON CONFLICT(vault_id,path) DO UPDATE SET size=excluded.size,etag=excluded.etag,content_type=excluded.content_type,
             blob_rel_path=excluded.blob_rel_path,encrypted=excluded.encrypted,wrapped_key=excluded.wrapped_key,updated_at=excluded.updated_at",
            params![entry_id, vault, path, size, etag, mime, rel_path, wrapped.is_some(), wrapped, grant.actor, now],
        )?;
        tx.execute("DELETE FROM storage_upload_sessions WHERE id=?1", [&id])?;
        access::audit(&tx, &grant, &req, "vault.upload.complete", &path, json!({"bytes": size}))?;
        let entry = ops::lookup(&tx, &grant, &path)?.ok_or_else(ops::missing)?;
        published.sync()?;
        tx.commit()?;
        published.keep();
        let _ = fs::remove_file(&staging);
        ops::purge(app, previous.and_then(|e| e.blob));
        Ok((Status::CREATED, Json(json!({ "entry": entry }))).into_response())
    })
    .await
}

async fn abort(
    State(app): State<App>,
    RoutePath((vault, id)): RoutePath<(String, String)>,
    Extension(req): Extension<RequestInfo>,
    headers: axum::http::HeaderMap,
) -> HttpResult {
    let cred = access::rest(&req, &headers)?;
    app.run(move |app, db| {
        let grant = access::grant(db, &cred, &vault)?;
        let path: Option<String> = db
            .query_row(
                "SELECT path FROM storage_upload_sessions WHERE id=?1 AND vault_id=?2 AND actor=?3",
                params![id, vault, grant.actor],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(path) = path {
            grant.check(&path, Action::Write)?;
            db.execute("DELETE FROM storage_upload_sessions WHERE id=?1", [&id])?;
            let _ = fs::remove_file(part_path(&app.data, &id));
        }
        Ok(Status::NO_CONTENT.into_response())
    })
    .await
}
