use std::{collections::HashMap, fs, net::IpAddr, path::Path as FsPath, time::Duration};

use axum::{
    Extension, Json, Router,
    body::Body,
    extract::{Path, Query, Request, State},
    http::{HeaderValue, StatusCode as Status, header},
    middleware::Next,
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use ipnet::IpNet;
use rusqlite::{Connection, OptionalExtension, params, params_from_iter, types::Value as SqlValue};
use serde_json::{Value, json};
use time::OffsetDateTime;

use crate::{
    auth::{public_user, require_session},
    security,
    server::{
        App, AppState, HttpError, HttpResult, RequestInfo, VERSION, error, iso_at, iso_now,
        json_body, now_ms, parse_date, setting,
    },
};

const FILE_FIELDS: &str = "f.id, f.user_id, f.name, f.original_name, f.ext, f.mime, f.size, f.width, f.height, f.path, f.thumbnail, f.frame_image, f.created_at, f.expires_at, f.max_views, f.views, f.protected, f.removed_gps, f.upload_ip, f.upload_user_agent, f.uploaded_public, f.quarantined, f.quarantined_at, f.quarantine_reason, f.folder_id, f.frame_mode, f.frame_css, f.frame_slice, f.frame_width, f.page_css, f.page_caption, u.username AS owner_name";

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/admin/overview", get(overview))
        .route("/api/admin/users", get(list_users).post(create_user))
        .route(
            "/api/admin/users/{id}",
            get(user_detail).patch(update_user).delete(delete_user),
        )
        .route("/api/admin/users/{id}/password", post(reset_password))
        .route("/api/admin/users/{id}/security/reset", post(reset_security))
        .route("/api/admin/quarantine", get(quarantine_queue))
        .route(
            "/api/admin/files/{id}/quarantine",
            post(quarantine_file).delete(release_file),
        )
        .route("/api/admin/ip-bans", get(list_bans).post(create_ban))
        .route("/api/admin/ip-bans/{id}", delete(revoke_ban))
        .route("/api/admin/reports", get(list_reports))
        .route(
            "/api/admin/reports/{id}",
            axum::routing::patch(update_report),
        )
        .route(
            "/api/admin/reports/{id}/delete-target",
            post(delete_report_target),
        )
        .route(
            "/api/admin/settings",
            get(read_settings).patch(update_settings),
        )
        .route("/api/admin/audit", get(list_audit))
        .route("/api/admin/stats", get(server_stats))
        .route("/api/admin/system", get(system_metrics))
        .route("/api/admin/logs", get(read_logs))
        .route("/api/admin/logs/download", get(download_logs))
        .route("/api/admin/logs/stream", get(stream_logs))
        .route("/api/admin/logs/memory", delete(clear_logs))
}

fn value<'a>(json: &'a Value, key: &str) -> &'a str {
    json.get(key).and_then(Value::as_str).unwrap_or_default()
}

fn string_value(json: &Value, key: &str) -> String {
    match json.get(key) {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().is_some_and(|value| value != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(items) => !items.is_empty(),
        Value::Object(map) => !map.is_empty(),
    }
}

fn number_or(value: &Value, fallback: i64) -> i64 {
    match value {
        Value::Number(number) => number
            .as_f64()
            .filter(|number| number.is_finite() && *number >= 0.0)
            .map(|number| number.floor() as i64)
            .unwrap_or(fallback),
        Value::String(text) => text
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|number| number.is_finite() && *number >= 0.0)
            .map(|number| number.floor() as i64)
            .unwrap_or(fallback),
        _ => fallback,
    }
}

fn positive_number(value: &str, fallback: i64) -> i64 {
    value
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|number| number.is_finite() && *number >= 0.0)
        .map(|number| number.floor() as i64)
        .unwrap_or(fallback)
}

fn username_valid(value: &str) -> bool {
    (3..=32).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
}

fn email_valid(value: &str) -> bool {
    if value.is_empty() {
        return true;
    }
    !value.chars().any(char::is_whitespace)
        && value.split_once('@').is_some_and(|(local, domain)| {
            !local.is_empty()
                && domain
                    .split_once('.')
                    .is_some_and(|(name, suffix)| !name.is_empty() && !suffix.is_empty())
                && !domain.contains('@')
        })
}

fn require_admin(req: &RequestInfo) -> Result<String, HttpError> {
    let identity = require_session(req)?;
    if !identity.admin {
        return Err(error(Status::FORBIDDEN, "administrator access required"));
    }
    Ok(identity.id.clone())
}

fn admin_user(db: &Connection, id: &str) -> anyhow::Result<Value> {
    let mut user = public_user(db, id)?;
    let (files, bytes): (i64, i64) = db.query_row(
        "SELECT COUNT(*), COALESCE(SUM(size),0) FROM files WHERE user_id=?1 AND uploaded_public=0 AND (expires_at IS NULL OR expires_at > ?2)",
        params![id, iso_now()],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let passkeys: i64 = db.query_row(
        "SELECT COUNT(*) FROM passkeys WHERE user_id=?1",
        [id],
        |row| row.get(0),
    )?;
    let quota = user["quotaBytes"].as_i64().unwrap_or(0);
    user["files"] = json!(files);
    user["storageBytes"] = json!(bytes);
    user["usagePercent"] = json!(if quota > 0 {
        bytes as f64 / quota as f64 * 100.0
    } else {
        0.0
    });
    user["passkeyCount"] = json!(passkeys);
    Ok(user)
}

fn file_kind(mime: &str, ext: &str) -> &'static str {
    if mime.starts_with("image/") {
        "image"
    } else if mime.starts_with("video/") {
        "video"
    } else if mime.starts_with("audio/") {
        "audio"
    } else if ["pdf", "txt", "md", "csv", "json"].contains(&ext) {
        "document"
    } else {
        "file"
    }
}

fn file_json(
    app: &AppState,
    db: &Connection,
    req: &RequestInfo,
    row: &rusqlite::Row<'_>,
    admin: bool,
) -> anyhow::Result<Value> {
    let id: String = row.get(0)?;
    let user_id: String = row.get(1)?;
    let name: String = row.get(2)?;
    let original_name: Option<String> = row.get(3)?;
    let ext: Option<String> = row.get(4)?;
    let mime: String = row.get(5)?;
    let size: i64 = row.get(6)?;
    let width: Option<i64> = row.get(7)?;
    let height: Option<i64> = row.get(8)?;
    let thumbnail: Option<String> = row.get(10)?;
    let created_at: String = row.get(12)?;
    let expires_at: Option<String> = row.get(13)?;
    let max_views: i64 = row.get(14)?;
    let views: i64 = row.get(15)?;
    let protected: bool = row.get(16)?;
    let removed_gps: bool = row.get(17)?;
    let upload_ip: Option<String> = row.get(18)?;
    let upload_user_agent: Option<String> = row.get(19)?;
    let uploaded_public: bool = row.get(20)?;
    let quarantined: bool = row.get(21)?;
    let quarantined_at: Option<String> = row.get(22)?;
    let quarantine_reason: Option<String> = row.get(23)?;
    let folder_id: Option<String> = row.get(24)?;
    let owner_name: Option<String> = row.get(31)?;
    let base = app.site_url(db, req)?;
    let encoded = crate::public::encode(&name);
    let path = format!("/u/{encoded}");
    let raw = format!("{base}{path}");
    let preview = (setting(db, "preview_pages")?.as_deref() != Some("0"))
        .then(|| format!("{base}/p/{encoded}"));
    let thumbnail_url = thumbnail.map(|_| format!("{base}/t/{encoded}"));
    let mut file = json!({
        "id": id,
        "name": name,
        "originalName": original_name,
        "ext": ext,
        "mime": mime,
        "type": mime,
        "size": size,
        "width": width,
        "height": height,
        "kind": file_kind(&mime, ext.as_deref().unwrap_or_default()),
        "url": raw,
        "rawUrl": raw,
        "previewUrl": preview,
        "shareUrl": raw,
        "path": path,
        "thumbnailUrl": thumbnail_url,
        "createdAt": created_at,
        "expiresAt": expires_at,
        "maxViews": max_views,
        "views": views,
        "protected": protected,
        "removedGps": removed_gps,
        "ownerId": user_id,
        "ownerName": owner_name,
        "quarantined": quarantined,
        "folderId": folder_id,
        "frame": Value::Null,
    });
    if admin {
        file["uploadIp"] = json!(upload_ip);
        file["uploadUserAgent"] = json!(upload_user_agent);
        file["viaPublic"] = json!(uploaded_public);
        file["quarantinedAt"] = json!(quarantined_at);
        file["quarantineReason"] = json!(quarantine_reason);
    }
    Ok(file)
}

struct Page {
    page: i64,
    limit: i64,
}

fn parse_page(query: &HashMap<String, String>, default_limit: i64) -> Page {
    let page = query
        .get("page")
        .map(|value| positive_number(value, 1))
        .unwrap_or(1)
        .max(1);
    let limit = query
        .get("limit")
        .map(|value| positive_number(value, default_limit))
        .unwrap_or(default_limit)
        .clamp(1, 100);
    Page { page, limit }
}

fn pages(total: i64, limit: i64) -> i64 {
    (total + limit - 1).max(1) / limit.max(1)
}

fn active_admin_count(db: &Connection) -> anyhow::Result<i64> {
    Ok(db.query_row(
        "SELECT COUNT(*) FROM users WHERE role='admin' AND status='active'",
        [],
        |row| row.get(0),
    )?)
}

fn is_last_admin(db: &Connection, role: &str, status: &str) -> anyhow::Result<bool> {
    Ok(role == "admin" && status == "active" && active_admin_count(db)? <= 1)
}

fn delete_security_state(db: &Connection, user_id: &str) -> anyhow::Result<()> {
    for table in [
        "sessions",
        "login_challenges",
        "webauthn_challenges",
        "api_tokens",
        "passkeys",
    ] {
        db.execute(&format!("DELETE FROM {table} WHERE user_id=?1"), [user_id])?;
    }
    Ok(())
}

fn remove_file_record(db: &Connection, id: &str) -> anyhow::Result<bool> {
    let row: Option<(Option<String>, Option<String>, Option<String>)> = db
        .query_row(
            "SELECT path, thumbnail, frame_image FROM files WHERE id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let Some((path, thumbnail, frame)) = row else {
        return Ok(false);
    };
    for path in [path, thumbnail, frame].into_iter().flatten() {
        if !path.is_empty()
            && let Ok(canonical) = std::path::Path::new(&path).canonicalize()
            && canonical.is_file()
            && canonical
                .parent()
                .and_then(|p| p.file_name())
                .and_then(|n| n.to_str())
                .is_some_and(|dir| matches!(dir, "uploads" | "thumbnails" | "frames"))
        {
            let _ = fs::remove_file(canonical);
        }
    }
    db.execute("DELETE FROM files WHERE id=?1", [id])?;
    Ok(true)
}

fn record_audit(
    db: &Connection,
    req: &RequestInfo,
    action: &str,
    target_type: Option<&str>,
    target_id: Option<&str>,
    meta: Option<Value>,
) -> anyhow::Result<()> {
    let user = req.user.as_ref();
    db.execute(
        "INSERT INTO audit_log (id,user_id,username,action,method,path,status,target_type,target_id,ip,user_agent,meta,created_at)
         VALUES (?1,?2,(SELECT username FROM users WHERE id=?2),?3,NULL,NULL,NULL,?4,?5,?6,?7,?8,?9)",
        params![
            security::random_id(10),
            user.map(|user| user.id.as_str()),
            action,
            target_type,
            target_id,
            req.ip.to_string(),
            req.agent,
            meta.map(|meta| meta.to_string()),
            iso_now()
        ],
    )?;
    Ok(())
}

// ---- Overview ------------------------------------------------------------

async fn overview(State(app): State<App>, Extension(req): Extension<RequestInfo>) -> HttpResult {
    require_admin(&req)?;
    app.run(move |app, db| {
        let (total, active, locked, admins): (i64, i64, i64, i64) = db.query_row(
            "SELECT COUNT(*), SUM(CASE WHEN status='active' THEN 1 ELSE 0 END),
             SUM(CASE WHEN status='locked' THEN 1 ELSE 0 END), SUM(CASE WHEN role='admin' THEN 1 ELSE 0 END) FROM users",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )?;
        let now = iso_now();
        let (files, bytes, views): (i64, i64, i64) = db.query_row(
            "SELECT COUNT(*), COALESCE(SUM(size),0), COALESCE(SUM(views),0) FROM files WHERE expires_at IS NULL OR expires_at > ?1",
            [&now],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        let open_reports: i64 = db.query_row(
            "SELECT COUNT(*) FROM reports WHERE status IN ('open','reviewing')",
            [],
            |row| row.get(0),
        )?;
        let quarantined: i64 = db.query_row(
            "SELECT COUNT(*) FROM files WHERE quarantined=1",
            [],
            |row| row.get(0),
        )?;
        let ip_bans = active_ban_count(db)?;
        let mut recent_users = Vec::new();
        for id in db
            .prepare("SELECT id FROM users ORDER BY created_at DESC LIMIT 5")?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?
        {
            recent_users.push(admin_user(db, &id)?);
        }
        let mut recent_files = Vec::new();
        let mut statement = db.prepare(&format!(
            "SELECT {FILE_FIELDS} FROM files f LEFT JOIN users u ON u.id=f.user_id WHERE f.expires_at IS NULL OR f.expires_at > ?1 ORDER BY f.created_at DESC LIMIT 5"
        ))?;
        let mut rows = statement.query([&now])?;
        while let Some(row) = rows.next()? {
            recent_files.push(file_json(app, db, &req, row, true)?);
        }
        Ok(json_body(json!({
            "users": {"total": total, "active": active, "locked": locked, "admins": admins},
            "files": {"total": files, "bytes": bytes, "views": views},
            "reports": {"open": open_reports},
            "quarantine": {"count": quarantined},
            "ipBans": {"active": ip_bans},
            "recentUsers": recent_users,
            "recentFiles": recent_files,
            "version": VERSION,
            "caddy": {"enabled": setting(db,"caddy_enabled")?.as_deref()==Some("1"), "domain": setting(db,"caddy_domain")?}
        })))
    })
    .await
}

// ---- Users ---------------------------------------------------------------

async fn list_users(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Query(query): Query<HashMap<String, String>>,
) -> HttpResult {
    require_admin(&req)?;
    app.run(move |_, db| {
        let page = parse_page(&query, 25);
        let q = query
            .get("q")
            .map(|value| value.trim().to_lowercase())
            .unwrap_or_default();
        let role = query.get("role").cloned().unwrap_or_default();
        let status = query.get("status").cloned().unwrap_or_default();
        let mut clauses = Vec::new();
        let mut values: Vec<SqlValue> = Vec::new();
        if !q.is_empty() {
            clauses.push(
                "(lower(username) LIKE ? OR lower(email) LIKE ? OR lower(display_name) LIKE ?)",
            );
            let search = format!("%{q}%");
            for _ in 0..3 {
                values.push(SqlValue::Text(search.clone()));
            }
        }
        if !role.is_empty() {
            clauses.push("role = ?");
            values.push(SqlValue::Text(role));
        }
        if !status.is_empty() {
            clauses.push("status = ?");
            values.push(SqlValue::Text(status));
        }
        let where_clause = if clauses.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", clauses.join(" AND "))
        };
        let total: i64 = db.query_row(
            &format!("SELECT COUNT(*) FROM users {where_clause}"),
            params_from_iter(values.iter()),
            |row| row.get(0),
        )?;
        values.push(SqlValue::Integer(page.limit));
        values.push(SqlValue::Integer((page.page - 1) * page.limit));
        let mut ids = Vec::new();
        for id in db
            .prepare(&format!(
                "SELECT id FROM users {where_clause} ORDER BY created_at ASC LIMIT ? OFFSET ?"
            ))?
            .query_map(params_from_iter(values.iter()), |row| {
                row.get::<_, String>(0)
            })?
        {
            ids.push(id?);
        }
        let users = ids
            .iter()
            .map(|id| admin_user(db, id))
            .collect::<anyhow::Result<Vec<_>>>()?;
        Ok(json_body(json!({
            "users": users,
            "total": total,
            "page": page.page,
            "pages": pages(total, page.limit)
        })))
    })
    .await
}

async fn user_detail(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(id): Path<String>,
) -> HttpResult {
    require_admin(&req)?;
    app.run(move |app, db| {
        let exists: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM users WHERE id=?1)",
            [&id],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(error(Status::NOT_FOUND, "user not found"));
        }
        let mut files = Vec::new();
        let mut statement = db.prepare(&format!(
            "SELECT {FILE_FIELDS} FROM files f LEFT JOIN users u ON u.id=f.user_id WHERE f.user_id=?1 ORDER BY f.created_at DESC LIMIT 12"
        ))?;
        let mut rows = statement.query([&id])?;
        while let Some(row) = rows.next()? {
            files.push(file_json(app, db, &req, row, true)?);
        }
        Ok(json_body(json!({"user": admin_user(db,&id)?, "files": files})))
    })
    .await
}

async fn create_user(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Json(payload): Json<Value>,
) -> HttpResult {
    let actor = require_admin(&req)?;
    app.run(move |app, db| {
        let settings = read_settings_value(db, app)?;
        let count: i64 = db.query_row("SELECT COUNT(*) FROM users", [], |row| row.get(0))?;
        let env_max = std::env::var("NIMBUS_MAX_USERS")
            .ok()
            .and_then(|value| value.parse::<i64>().ok())
            .filter(|value| *value > 0)
            .unwrap_or(100);
        let max_users = settings["max_users"]
            .as_str()
            .map(|value| positive_number(value, env_max))
            .unwrap_or(env_max);
        if max_users > 0 && count >= max_users {
            return Err(error(
                Status::CONFLICT,
                format!("account limit reached ({max_users})"),
            ));
        }
        let username = value(&payload, "username").trim().to_owned();
        let email = value(&payload, "email").trim().to_owned();
        let display: String = value(&payload, "displayName")
            .trim()
            .chars()
            .take(64)
            .collect();
        let role = if payload["role"] == "admin" {
            "admin"
        } else {
            "user"
        };
        let status = match value(&payload, "status") {
            "locked" => "locked",
            "disabled" => "disabled",
            _ => "active",
        };
        let generated = payload["password"].as_str().is_none_or(str::is_empty);
        let password = if generated {
            security::random_id(9)
        } else {
            value(&payload, "password").to_owned()
        };
        if !username_valid(&username) {
            return Err(error(Status::BAD_REQUEST, "username must be 3-32 characters using letters, numbers, dots, dashes, or underscores"));
        }
        if password.encode_utf16().count() < 8 {
            return Err(error(Status::BAD_REQUEST, "password must be at least 8 characters"));
        }
        if !email_valid(&email) {
            return Err(error(Status::BAD_REQUEST, "email address is invalid"));
        }
        let existing: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM users WHERE lower(username)=lower(?1))",
            [&username],
            |row| row.get(0),
        )?;
        if existing {
            return Err(error(Status::CONFLICT, "username is already in use"));
        }
        let fallback = |key: &str, default: i64| {
            settings[key]
                .as_str()
                .map(|value| positive_number(value, default))
                .unwrap_or(default)
        };
        let quota = number_or(
            payload.get("quotaBytes").unwrap_or(&Value::Null),
            fallback("default_quota_bytes", app.quota),
        );
        let max_upload = number_or(
            payload.get("maxUploadBytes").unwrap_or(&Value::Null),
            fallback("default_max_upload_bytes", app.max_upload),
        );
        let file_limit = number_or(
            payload.get("fileLimit").unwrap_or(&Value::Null),
            fallback("default_file_limit", app.file_limit),
        );
        let must_change = generated || truthy(&payload["mustChangePassword"]);
        let id = format!("usr_{}", security::random_id(9));
        let now = iso_now();
        let hash = security::hash_password(&password);
        db.execute(
            "INSERT INTO users (id,username,password_hash,role,status,email,display_name,quota_bytes,max_upload_bytes,file_limit,must_change_password,locked_reason,created_by,created_at,updated_at)
             VALUES (?1,?2,?3,?4,?5,nullif(?6,''),nullif(?7,''),?8,?9,?10,?11,NULL,?12,?13,?13)",
            params![id,username,hash,role,status,email,display,quota,max_upload,file_limit,must_change,actor,now],
        )?;
        let user = admin_user(db, &id)?;
        app.logger.info("admin", "user created", json!({
            "actorId": actor, "userId": id, "username": username, "role": role, "generatedPassword": generated
        }));
        let mut response = json!({"user": user});
        if generated {
            response["initialPassword"] = json!(password);
        }
        Ok((Status::CREATED, Json(response)).into_response())
    })
    .await
}

async fn update_user(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(id): Path<String>,
    Json(payload): Json<Value>,
) -> HttpResult {
    let actor = require_admin(&req)?;
    app.run(move |app, db| {
        let user: Option<(String, String, String, i64, i64, i64)> = db
            .query_row(
                "SELECT role,status,username,quota_bytes,max_upload_bytes,file_limit FROM users WHERE id=?1",
                [&id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)),
            )
            .optional()?;
        let Some((role, status, _username, quota, max_upload, file_limit)) = user else {
            return Err(error(Status::NOT_FOUND, "user not found"));
        };
        let object = payload.as_object().cloned().unwrap_or_default();
        if id == actor {
            if let Some(next) = object
                .get("status")
                .and_then(Value::as_str)
                .filter(|next| *next != "active")
            {
                return Err(error(
                    Status::BAD_REQUEST,
                    format!("you cannot lock or disable your own account ({next})"),
                ));
            }
            if let Some(next) = object
                .get("role")
                .and_then(Value::as_str)
                .filter(|next| *next != "admin")
            {
                return Err(error(
                    Status::BAD_REQUEST,
                    format!("you cannot remove your own administrator role ({next})"),
                ));
            }
        }
        let mut columns: Vec<&str> = Vec::new();
        let mut values: Vec<SqlValue> = Vec::new();
        if object.contains_key("displayName") {
            columns.push("display_name");
            values.push(SqlValue::Text(
                string_value(&payload, "displayName")
                    .chars()
                    .take(64)
                    .collect(),
            ));
        }
        if object.contains_key("email") {
            let email: String = string_value(&payload, "email").chars().take(160).collect();
            if !email_valid(&email) {
                return Err(error(Status::BAD_REQUEST, "email address is invalid"));
            }
            columns.push("email");
            values.push(if email.is_empty() {
                SqlValue::Null
            } else {
                SqlValue::Text(email)
            });
        }
        let mut next_role = role.clone();
        if object.contains_key("role") {
            let requested = string_value(&payload, "role");
            if !["admin", "user"].contains(&requested.as_str()) {
                return Err(error(Status::BAD_REQUEST, "invalid role"));
            }
            next_role = requested.clone();
            columns.push("role");
            values.push(SqlValue::Text(requested));
        }
        let mut next_status = status.clone();
        if object.contains_key("status") {
            let requested = string_value(&payload, "status");
            if !["active", "locked", "disabled"].contains(&requested.as_str()) {
                return Err(error(Status::BAD_REQUEST, "invalid status"));
            }
            next_status = requested.clone();
            columns.push("status");
            values.push(SqlValue::Text(requested));
        }
        let mut next_locked_reason: Option<String> = None;
        if object.contains_key("lockedReason") {
            let reason: String = string_value(&payload, "lockedReason")
                .chars()
                .take(240)
                .collect();
            let reason = (!reason.is_empty()).then_some(reason);
            next_locked_reason = reason.clone();
            columns.push("locked_reason");
            values.push(reason.map_or(SqlValue::Null, SqlValue::Text));
        }
        if object.contains_key("quotaBytes") {
            columns.push("quota_bytes");
            values.push(SqlValue::Integer(number_or(
                &payload["quotaBytes"],
                quota,
            )));
        }
        if object.contains_key("maxUploadBytes") {
            columns.push("max_upload_bytes");
            values.push(SqlValue::Integer(number_or(
                &payload["maxUploadBytes"],
                max_upload,
            )));
        }
        if object.contains_key("fileLimit") {
            columns.push("file_limit");
            values.push(SqlValue::Integer(number_or(
                &payload["fileLimit"],
                file_limit,
            )));
        }
        if object.contains_key("mustChangePassword") {
            columns.push("must_change_password");
            values.push(SqlValue::Integer(if truthy(&payload["mustChangePassword"]) {
                1
            } else {
                0
            }));
        }
        let removes_admin = role == "admin"
            && status == "active"
            && ((next_role != "admin") || (next_status != "active"));
        if removes_admin && is_last_admin(db, &role, &status)? {
            return Err(error(
                Status::CONFLICT,
                "at least one active administrator is required",
            ));
        }
        if next_status != "active" {
            columns.push("locked_at");
            values.push(SqlValue::Text(iso_now()));
            if !columns.contains(&"locked_reason") {
                columns.push("locked_reason");
                let reason = object
                    .get("lockedReason")
                    .and_then(Value::as_str)
                    .filter(|reason| !reason.is_empty())
                    .map(|reason| reason.chars().take(240).collect::<String>());
                values.push(reason.map_or(SqlValue::Null, SqlValue::Text));
            }
            delete_security_state(db, &id)?;
        } else if next_status == "active" && status != "active" {
            columns.push("locked_at");
            values.push(SqlValue::Null);
            columns.push("locked_reason");
            values.push(SqlValue::Null);
        }
        let _ = next_locked_reason;
        columns.push("updated_at");
        values.push(SqlValue::Text(iso_now()));
        if columns.is_empty() {
            return Ok(json_body(json!({"user": admin_user(db,&id)?})));
        }
        let assignments = columns
            .iter()
            .map(|column| format!("{column} = ?"))
            .collect::<Vec<_>>()
            .join(", ");
        values.push(SqlValue::Text(id.clone()));
        db.execute(
            &format!("UPDATE users SET {assignments} WHERE id = ?"),
            params_from_iter(values.iter()),
        )?;
        app.logger.info("admin", "user updated", json!({
            "actorId": actor, "userId": id, "fields": columns
        }));
        Ok(json_body(json!({"user": admin_user(db,&id)?})))
    })
    .await
}

async fn reset_password(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(id): Path<String>,
    Json(payload): Json<Value>,
) -> HttpResult {
    let actor = require_admin(&req)?;
    app.run(move |app, db| {
        let exists: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM users WHERE id=?1)",
            [&id],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(error(Status::NOT_FOUND, "user not found"));
        }
        let generated = payload["password"].as_str().is_none_or(str::is_empty);
        let password = if generated {
            security::random_id(9)
        } else {
            value(&payload, "password").to_owned()
        };
        if password.encode_utf16().count() < 8 {
            return Err(error(
                Status::BAD_REQUEST,
                "password must be at least 8 characters",
            ));
        }
        db.execute(
            "UPDATE users SET password_hash=?1, must_change_password=1, updated_at=?2 WHERE id=?3",
            params![security::hash_password(&password), iso_now(), id],
        )?;
        delete_security_state(db, &id)?;
        app.logger.info(
            "admin",
            "password reset by administrator",
            json!({"actorId": actor, "userId": id}),
        );
        let mut response = json!({"ok": true});
        if generated {
            response["password"] = json!(password);
        }
        Ok(json_body(response))
    })
    .await
}

async fn reset_security(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(id): Path<String>,
) -> HttpResult {
    let actor = require_admin(&req)?;
    app.run(move |app, db| {
        let exists: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM users WHERE id=?1)",
            [&id],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(error(Status::NOT_FOUND, "user not found"));
        }
        if id == actor {
            return Err(error(
                Status::BAD_REQUEST,
                "manage your own security in account settings",
            ));
        }
        db.execute(
            "UPDATE users SET two_factor_enabled=0, two_factor_secret=NULL, updated_at=?1 WHERE id=?2",
            params![iso_now(), id],
        )?;
        db.execute("DELETE FROM recovery_codes WHERE user_id=?1", [&id])?;
        db.execute("DELETE FROM passkeys WHERE user_id=?1", [&id])?;
        delete_security_state(db, &id)?;
        app.logger.info(
            "admin",
            "security factors reset by administrator",
            json!({"actorId": actor, "userId": id}),
        );
        Ok(json_body(json!({"ok": true})))
    })
    .await
}

async fn delete_user(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(id): Path<String>,
    body: Option<Json<Value>>,
) -> HttpResult {
    let actor = require_admin(&req)?;
    let confirm = body
        .as_ref()
        .and_then(|Json(value)| value.get("confirmUsername"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    app.run(move |app, db| {
        let user: Option<(String, String, Option<String>)> = db
            .query_row(
                "SELECT username,role,avatar FROM users WHERE id=?1",
                [&id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        let Some((username, role, avatar)) = user else {
            return Err(error(Status::NOT_FOUND, "user not found"));
        };
        if id == actor {
            return Err(error(
                Status::BAD_REQUEST,
                "you cannot delete your own account",
            ));
        }
        let status: String = db.query_row("SELECT status FROM users WHERE id=?1", [&id], |row| {
            row.get(0)
        })?;
        if is_last_admin(db, &role, &status)? {
            return Err(error(
                Status::CONFLICT,
                "at least one active administrator is required",
            ));
        }
        if confirm != username {
            return Err(error(
                Status::BAD_REQUEST,
                "confirmUsername must match the account username",
            ));
        }
        let ids = db
            .prepare("SELECT id FROM files WHERE user_id=?1")?
            .query_map([&id], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for file_id in &ids {
            if let Err(err) = remove_file_record(db, file_id) {
                app.logger.warn(
                    "admin",
                    "could not remove user file during account deletion",
                    json!({"userId": id, "fileId": file_id, "error": err.to_string()}),
                );
            }
        }
        if let Some(name) = avatar.as_deref().and_then(|avatar| FsPath::new(avatar).file_name()) {
            let _ = fs::remove_file(app.data.join("avatars").join(name));
        }
        db.execute("DELETE FROM users WHERE id=?1", [&id])?;
        app.logger.info(
            "admin",
            "user deleted",
            json!({"actorId": actor, "userId": id, "username": username, "filesRemoved": ids.len()}),
        );
        Ok(json_body(json!({"ok": true, "filesRemoved": ids.len()})))
    })
    .await
}

// ---- Quarantine ----------------------------------------------------------

async fn quarantine_queue(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Query(query): Query<HashMap<String, String>>,
) -> HttpResult {
    require_admin(&req)?;
    app.run(move |app, db| {
        let page = parse_page(&query, 50);
        let q = query.get("q").map(|value| value.trim().to_owned()).unwrap_or_default();
        let mut clauses = vec!["f.quarantined = 1".to_owned()];
        let mut values: Vec<SqlValue> = Vec::new();
        if !q.is_empty() {
            clauses.push("(f.name LIKE ? OR f.original_name LIKE ? OR u.username LIKE ?)".into());
            let search = format!("%{q}%");
            for _ in 0..3 {
                values.push(SqlValue::Text(search.clone()));
            }
        }
        let where_clause = clauses.join(" AND ");
        let total: i64 = db.query_row(
            &format!("SELECT COUNT(*) FROM files f JOIN users u ON u.id=f.user_id WHERE {where_clause}"),
            params_from_iter(values.iter()),
            |row| row.get(0),
        )?;
        values.push(SqlValue::Integer(page.limit));
        values.push(SqlValue::Integer((page.page - 1) * page.limit));
        let mut files = Vec::new();
        let mut statement = db.prepare(&format!(
            "SELECT {FILE_FIELDS} FROM files f JOIN users u ON u.id=f.user_id WHERE {where_clause} ORDER BY f.quarantined_at DESC, f.created_at DESC LIMIT ? OFFSET ?"
        ))?;
        let mut rows = statement.query(params_from_iter(values.iter()))?;
        while let Some(row) = rows.next()? {
            files.push(file_json(app, db, &req, row, true)?);
        }
        Ok(json_body(json!({
            "files": files,
            "total": total,
            "page": page.page,
            "pages": pages(total, page.limit),
            "hasMore": page.page * page.limit < total
        })))
    })
    .await
}

fn queried_file(
    app: &AppState,
    db: &Connection,
    req: &RequestInfo,
    id: &str,
) -> Result<Value, HttpError> {
    let mut statement = db.prepare(&format!(
        "SELECT {FILE_FIELDS} FROM files f JOIN users u ON u.id=f.user_id WHERE f.id=?1"
    ))?;
    let mut rows = statement.query([id])?;
    match rows.next()? {
        Some(row) => Ok(file_json(app, db, req, row, true)?),
        None => Err(error(Status::NOT_FOUND, "file not found")),
    }
}

async fn quarantine_file(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(id): Path<String>,
    body: Option<Json<Value>>,
) -> HttpResult {
    require_admin(&req)?;
    app.run(move |app, db| {
        let exists: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM files f JOIN users u ON u.id=f.user_id WHERE f.id=?1)",
            [&id],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(error(Status::NOT_FOUND, "file not found"));
        }
        let reason = body
            .as_ref()
            .map(|Json(value)| string_value(value, "reason").trim().chars().take(500).collect::<String>())
            .unwrap_or_default();
        let reason = (!reason.is_empty()).then_some(reason);
        let quarantined_at: Option<String> = db.query_row(
            "SELECT quarantined_at FROM files WHERE id=?1",
            [&id],
            |row| row.get(0),
        )?;
        let quarantined_at = quarantined_at.unwrap_or_else(iso_now);
        let actor = req.user.as_ref().map(|user| user.id.clone());
        db.execute(
            "UPDATE files SET quarantined=1, quarantined_at=?1, quarantined_by=?2, quarantine_reason=?3 WHERE id=?4",
            params![quarantined_at, actor, reason, id],
        )?;
        let file = queried_file(app, db, &req, &id)?;
        record_audit(
            db,
            &req,
            "file.quarantine",
            Some("file"),
            Some(&id),
            Some(json!({"reason": reason})),
        )?;
        app.logger.info(
            "admin",
            "file quarantined",
            json!({"actorId": actor, "fileId": id, "reason": reason}),
        );
        Ok(json_body(json!({"file": file, "reason": reason})))
    })
    .await
}

async fn release_file(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(id): Path<String>,
) -> HttpResult {
    require_admin(&req)?;
    app.run(move |app, db| {
        let exists: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM files f JOIN users u ON u.id=f.user_id WHERE f.id=?1)",
            [&id],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(error(Status::NOT_FOUND, "file not found"));
        }
        db.execute(
            "UPDATE files SET quarantined=0, quarantined_at=NULL, quarantined_by=NULL, quarantine_reason=NULL WHERE id=?1",
            [&id],
        )?;
        let file = queried_file(app, db, &req, &id)?;
        record_audit(
            db,
            &req,
            "file.quarantine_released",
            Some("file"),
            Some(&id),
            None,
        )?;
        app.logger.info(
            "admin",
            "file released from quarantine",
            json!({"actorId": req.user.as_ref().map(|user| &user.id), "fileId": id}),
        );
        Ok(json_body(json!({"file": file})))
    })
    .await
}

// ---- IP bans -------------------------------------------------------------

pub fn normalize_ip(value: &str) -> String {
    let mut ip = value.trim();
    if ip.starts_with('[') && ip.ends_with(']') && ip.len() > 2 {
        ip = &ip[1..ip.len() - 1];
    }
    if let Some(index) = ip.find('%') {
        ip = &ip[..index];
    }
    let lowered = ip.to_ascii_lowercase();
    let lowered = lowered.strip_prefix("::ffff:").unwrap_or(&lowered);
    lowered
        .parse::<IpAddr>()
        .map(|address| address.to_canonical().to_string())
        .unwrap_or_else(|_| lowered.to_string())
}

pub struct BanTarget {
    pub ip: IpAddr,
    pub prefix: u8,
    pub target: String,
}

pub fn parse_ban_target(value: &str) -> Option<BanTarget> {
    let raw = value.trim();
    if raw.is_empty() {
        return None;
    }
    let mut segments = raw.split('/');
    let first = segments.next()?.trim();
    let second = segments.next();
    if segments.next().is_some() {
        return None;
    }
    let ip = normalize_ip(first).parse::<IpAddr>().ok()?;
    let bits = if ip.is_ipv4() { 32 } else { 128 };
    let prefix = match second {
        Some(prefix) => {
            let prefix = prefix.trim();
            if prefix.is_empty()
                || prefix.len() > 3
                || !prefix.bytes().all(|byte| byte.is_ascii_digit())
            {
                return None;
            }
            prefix.parse::<u8>().ok()?
        }
        None => bits,
    };
    if prefix > bits {
        return None;
    }
    let ip = ip.to_canonical();
    let target = if second.is_some() {
        format!("{ip}/{prefix}")
    } else {
        ip.to_string()
    };
    Some(BanTarget { ip, prefix, target })
}

pub fn ip_matches_target(ip: &str, target: &str) -> bool {
    let Ok(ip) = normalize_ip(ip).parse::<IpAddr>() else {
        return false;
    };
    let Some(target) = parse_ban_target(target) else {
        return false;
    };
    let Ok(net) = IpNet::new(target.ip, target.prefix) else {
        return false;
    };
    net.contains(&ip.to_canonical())
}

fn active_ban_count(db: &Connection) -> anyhow::Result<i64> {
    Ok(db.query_row(
        "SELECT COUNT(*) FROM ip_bans WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?1)",
        [iso_now()],
        |row| row.get(0),
    )?)
}

/// Return the first active ban that covers `ip`.
pub fn find_active_ban(db: &Connection, ip: &str) -> anyhow::Result<Option<(String, String)>> {
    let mut statement = db.prepare(
        "SELECT id, target FROM ip_bans WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?1) ORDER BY created_at DESC",
    )?;
    let mut rows = statement.query([iso_now()])?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let target: String = row.get(1)?;
        if ip_matches_target(ip, &target) {
            return Ok(Some((id, target)));
        }
    }
    Ok(None)
}

fn ban_json(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let id: String = row.get(0)?;
    let target: String = row.get(1)?;
    let reason: Option<String> = row.get(2)?;
    let created_by: Option<String> = row.get(3)?;
    let created_at: String = row.get(4)?;
    let expires_at: Option<String> = row.get(5)?;
    let revoked_at: Option<String> = row.get(6)?;
    let created_by_name: Option<String> = row.get(7)?;
    let active = revoked_at.is_none()
        && expires_at
            .as_deref()
            .and_then(parse_date)
            .is_none_or(|expires| expires > now_ms());
    Ok(json!({
        "id": id,
        "target": target,
        "reason": reason,
        "createdBy": created_by.map(|id| json!({"id": id, "username": created_by_name})),
        "createdAt": created_at,
        "expiresAt": expires_at,
        "revokedAt": revoked_at,
        "active": active
    }))
}

const BAN_FIELDS: &str =
    "b.id, b.target, b.reason, b.created_by, b.created_at, b.expires_at, b.revoked_at, u.username";

async fn list_bans(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Query(query): Query<HashMap<String, String>>,
) -> HttpResult {
    require_admin(&req)?;
    app.run(move |_, db| {
        let include_revoked = query.get("includeRevoked").is_some_and(|value| value == "1");
        let where_clause = if include_revoked {
            String::new()
        } else {
            "WHERE b.revoked_at IS NULL".into()
        };
        let mut statement = db.prepare(&format!(
            "SELECT {BAN_FIELDS} FROM ip_bans b LEFT JOIN users u ON u.id=b.created_by {where_clause} ORDER BY b.created_at DESC LIMIT 500"
        ))?;
        let bans = statement
            .query_map([], ban_json)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(json_body(json!({"bans": bans, "active": active_ban_count(db)?})))
    })
    .await
}

async fn create_ban(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Json(payload): Json<Value>,
) -> HttpResult {
    let actor = require_admin(&req)?;
    app.run(move |app, db| {
        let requested = payload
            .get("target")
            .or_else(|| payload.get("ip"))
            .and_then(Value::as_str)
            .unwrap_or_default();
        let Some(target) = parse_ban_target(requested) else {
            return Err(error(
                Status::BAD_REQUEST,
                "enter a valid IPv4, IPv6, or CIDR address",
            ));
        };
        if target.ip.is_loopback()
            || ip_matches_target("127.0.0.1", &target.target)
            || ip_matches_target("::1", &target.target)
        {
            return Err(error(
                Status::BAD_REQUEST,
                "loopback addresses cannot be banned",
            ));
        }
        if (target.ip.is_ipv4() && target.prefix < 16)
            || (target.ip.is_ipv6() && target.prefix < 48)
        {
            return Err(error(
                Status::BAD_REQUEST,
                "CIDR range is too broad (minimum /16 for IPv4, /48 for IPv6)",
            ));
        }
        let request_ip = req.ip.to_canonical().to_string();
        if !request_ip.is_empty() && ip_matches_target(&request_ip, &target.target) {
            return Err(error(
                Status::BAD_REQUEST,
                "you cannot ban the IP address you are currently using",
            ));
        }
        let reason: String = string_value(&payload, "reason")
            .trim()
            .chars()
            .take(300)
            .collect();
        let reason = (!reason.is_empty()).then_some(reason);
        let mut expires_at: Option<String> = None;
        if let Some(value) = payload
            .get("expiresAt")
            .filter(|value| !value.is_null() && value.as_str() != Some(""))
        {
            let text = string_value(&payload, "expiresAt");
            let Some(date) = parse_date(&text) else {
                return Err(error(Status::BAD_REQUEST, "expiresAt must be a valid date"));
            };
            if date <= now_ms() {
                return Err(error(
                    Status::BAD_REQUEST,
                    "expiresAt must be in the future",
                ));
            }
            expires_at = Some(iso_at(date));
            let _ = value;
        } else if let Some(value) = payload
            .get("expiresInHours")
            .filter(|value| !value.is_null() && value.as_str() != Some(""))
        {
            let hours = match value {
                Value::Number(number) => number.as_f64(),
                Value::String(text) => text.trim().parse::<f64>().ok(),
                _ => None,
            };
            let Some(hours) = hours.filter(|hours| hours.is_finite() && *hours >= 0.0) else {
                return Err(error(
                    Status::BAD_REQUEST,
                    "expiresInHours must be zero or a positive number",
                ));
            };
            if hours > 0.0 {
                expires_at = Some(iso_at(now_ms() + (hours * 3_600_000.0) as i64));
            }
        }
        let existing: Option<String> = db
            .query_row(
                "SELECT id FROM ip_bans WHERE target=?1 AND revoked_at IS NULL",
                [&target.target],
                |row| row.get(0),
            )
            .optional()?;
        let created = existing.is_none();
        let id = existing.unwrap_or_else(|| security::random_id(9));
        let now = iso_now();
        if created {
            db.execute(
                "INSERT INTO ip_bans (id,target,reason,created_by,created_at,expires_at) VALUES (?1,?2,?3,?4,?5,?6)",
                params![id, target.target, reason, actor, now, expires_at],
            )?;
        } else {
            db.execute(
                "UPDATE ip_bans SET reason=?1, expires_at=?2, created_by=?3, created_at=?4 WHERE id=?5",
                params![reason, expires_at, actor, now, id],
            )?;
        }
        let ban = db.query_row(
            &format!("SELECT {BAN_FIELDS} FROM ip_bans b LEFT JOIN users u ON u.id=b.created_by WHERE b.id=?1"),
            [&id],
            ban_json,
        )?;
        record_audit(
            db,
            &req,
            "ip.ban",
            Some("ip"),
            Some(&target.target),
            Some(json!({"reason": reason, "expiresAt": expires_at})),
        )?;
        app.logger.info(
            "admin",
            "IP banned",
            json!({"actorId": actor, "target": target.target, "expiresAt": expires_at}),
        );
        Ok((
            if created { Status::CREATED } else { Status::OK },
            Json(json!({"ban": ban})),
        )
            .into_response())
    })
    .await
}

async fn revoke_ban(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(id): Path<String>,
) -> HttpResult {
    let actor = require_admin(&req)?;
    app.run(move |app, db| {
        let row: Option<(String, Option<String>)> = db
            .query_row(
                "SELECT target, revoked_at FROM ip_bans WHERE id=?1",
                [&id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let Some((target, revoked_at)) = row else {
            return Err(error(Status::NOT_FOUND, "IP ban not found"));
        };
        if revoked_at.is_some() {
            return Err(error(Status::NOT_FOUND, "IP ban not found"));
        }
        db.execute(
            "UPDATE ip_bans SET revoked_at=?1, revoked_by=?2 WHERE id=?3",
            params![iso_now(), actor, id],
        )?;
        record_audit(db, &req, "ip.ban_revoked", Some("ip"), Some(&target), None)?;
        app.logger.info(
            "admin",
            "IP ban revoked",
            json!({"actorId": actor, "target": target}),
        );
        Ok(json_body(json!({"ok": true})))
    })
    .await
}

// ---- Reports -------------------------------------------------------------

const REPORT_FIELDS: &str = "r.id, r.reporter_id, r.file_id, r.short_link_id, r.target_url, r.reason, r.details, r.status, r.resolution_note, r.reviewed_by, r.created_at, r.updated_at, reporter.username, reviewer.username, f.name, f.original_name, f.mime, f.size, f.user_id, sl.code, sl.url";

fn report_json(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let id: String = row.get(0)?;
    let reporter_id: String = row.get(1)?;
    let file_id: Option<String> = row.get(2)?;
    let short_link_id: Option<String> = row.get(3)?;
    let target_url: Option<String> = row.get(4)?;
    let reason: String = row.get(5)?;
    let details: Option<String> = row.get(6)?;
    let status: String = row.get(7)?;
    let resolution_note: Option<String> = row.get(8)?;
    let reviewed_by: Option<String> = row.get(9)?;
    let created_at: String = row.get(10)?;
    let updated_at: String = row.get(11)?;
    let reporter_name: Option<String> = row.get(12)?;
    let reviewer_name: Option<String> = row.get(13)?;
    let file_name: Option<String> = row.get(14)?;
    let file_original_name: Option<String> = row.get(15)?;
    let file_mime: Option<String> = row.get(16)?;
    let file_size: Option<i64> = row.get(17)?;
    let file_owner_id: Option<String> = row.get(18)?;
    let short_code: Option<String> = row.get(19)?;
    let short_target: Option<String> = row.get(20)?;
    Ok(json!({
        "id": id,
        "reporter": {"id": reporter_id, "username": reporter_name},
        "file": file_id.map(|id| json!({
            "id": id, "name": file_name, "originalName": file_original_name,
            "mime": file_mime, "size": file_size, "ownerId": file_owner_id
        })),
        "shortLink": short_link_id.map(|id| json!({"id": id, "code": short_code, "url": short_target})),
        "targetUrl": target_url,
        "reason": reason,
        "details": details,
        "status": status,
        "resolutionNote": resolution_note,
        "reviewedBy": reviewer_name.or(reviewed_by),
        "createdAt": created_at,
        "updatedAt": updated_at
    }))
}

async fn list_reports(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Query(query): Query<HashMap<String, String>>,
) -> HttpResult {
    require_admin(&req)?;
    app.run(move |_, db| {
        let page = parse_page(&query, 50);
        let status = query.get("status").cloned().unwrap_or_default();
        let (where_clause, mut values): (String, Vec<SqlValue>) = if status.is_empty() {
            (String::new(), Vec::new())
        } else {
            ("WHERE r.status = ?".into(), vec![SqlValue::Text(status)])
        };
        let total: i64 = db.query_row(
            &format!("SELECT COUNT(*) FROM reports r {where_clause}"),
            params_from_iter(values.iter()),
            |row| row.get(0),
        )?;
        values.push(SqlValue::Integer(page.limit));
        values.push(SqlValue::Integer((page.page - 1) * page.limit));
        let mut statement = db.prepare(&format!(
            "SELECT {REPORT_FIELDS} FROM reports r
             LEFT JOIN users reporter ON reporter.id=r.reporter_id
             LEFT JOIN users reviewer ON reviewer.id=r.reviewed_by
             LEFT JOIN files f ON f.id=r.file_id
             LEFT JOIN short_links sl ON sl.id=r.short_link_id
             {where_clause}
             ORDER BY CASE r.status WHEN 'open' THEN 0 WHEN 'reviewing' THEN 1 ELSE 2 END, r.created_at DESC
             LIMIT ? OFFSET ?"
        ))?;
        let reports = statement
            .query_map(params_from_iter(values.iter()), report_json)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(json_body(json!({
            "reports": reports,
            "total": total,
            "page": page.page,
            "pages": pages(total, page.limit)
        })))
    })
    .await
}

async fn update_report(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(id): Path<String>,
    Json(payload): Json<Value>,
) -> HttpResult {
    let actor = require_admin(&req)?;
    app.run(move |app, db| {
        let report: Option<(String, Option<String>)> = db
            .query_row(
                "SELECT status, resolution_note FROM reports WHERE id=?1",
                [&id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let Some((current_status, current_note)) = report else {
            return Err(error(Status::NOT_FOUND, "report not found"));
        };
        let status = payload
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or(&current_status)
            .to_owned();
        if !["open", "reviewing", "resolved", "dismissed"].contains(&status.as_str()) {
            return Err(error(Status::BAD_REQUEST, "invalid report status"));
        }
        let note: String = match payload.get("resolutionNote") {
            Some(value) if !value.is_null() => string_value(&payload, "resolutionNote"),
            _ => current_note.unwrap_or_default(),
        }
        .chars()
        .take(2000)
        .collect();
        db.execute(
            "UPDATE reports SET status=?1, resolution_note=?2, reviewed_by=?3, updated_at=?4 WHERE id=?5",
            params![status, (!note.is_empty()).then_some(note), actor, iso_now(), id],
        )?;
        app.logger.info(
            "admin",
            "report updated",
            json!({"actorId": actor, "reportId": id, "status": status}),
        );
        Ok(json_body(json!({"ok": true})))
    })
    .await
}

async fn delete_report_target(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(id): Path<String>,
) -> HttpResult {
    let actor = require_admin(&req)?;
    app.run(move |app, db| {
        let report: Option<(Option<String>, Option<String>)> = db
            .query_row(
                "SELECT file_id, short_link_id FROM reports WHERE id=?1",
                [&id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let Some((file_id, short_link_id)) = report else {
            return Err(error(Status::NOT_FOUND, "report not found"));
        };
        let mut deleted: Option<String> = None;
        if let Some(file_id) = file_id {
            let file: Option<(String, Option<String>)> = db
                .query_row(
                    "SELECT name, original_name FROM files WHERE id=?1",
                    [&file_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?;
            if let Some((name, original_name)) = file {
                deleted = Some(original_name.unwrap_or(name));
                remove_file_record(db, &file_id)?;
            }
        } else if let Some(short_link_id) = short_link_id {
            let code: Option<String> = db
                .query_row(
                    "SELECT code FROM short_links WHERE id=?1",
                    [&short_link_id],
                    |row| row.get(0),
                )
                .optional()?;
            if let Some(code) = code {
                deleted = Some(format!("/s/{code}"));
                db.execute("DELETE FROM short_links WHERE id=?1", [&short_link_id])?;
            }
        }
        let note = format!(
            "Target deleted by administrator{}",
            deleted
                .as_deref()
                .map(|deleted| format!(": {deleted}"))
                .unwrap_or_default()
        );
        db.execute(
            "UPDATE reports SET status='resolved', resolution_note=?1, reviewed_by=?2, updated_at=?3 WHERE id=?4",
            params![note, actor, iso_now(), id],
        )?;
        app.logger.info(
            "admin",
            "report target deleted",
            json!({"actorId": actor, "reportId": id, "deleted": deleted}),
        );
        Ok(json_body(json!({"ok": true})))
    })
    .await
}

// ---- Settings ------------------------------------------------------------

fn settings_defaults(app: &AppState) -> Vec<(&'static str, String)> {
    vec![
        ("site_name", "Nimbus".into()),
        ("site_url", app.public_url.clone()),
        ("max_users", "100".into()),
        ("default_quota_bytes", app.quota.to_string()),
        ("default_max_upload_bytes", app.max_upload.to_string()),
        ("default_file_limit", "500".into()),
        ("updates_enabled", "0".into()),
        ("auto_update", "0".into()),
        ("update_branch", "main".into()),
        ("update_remote", "origin".into()),
        ("backups_enabled", "1".into()),
        ("backups_interval_hours", "24".into()),
        ("backups_retention", "7".into()),
        ("caddy_enabled", "0".into()),
        ("caddy_domain", String::new()),
        ("caddy_email", String::new()),
        ("caddy_mode", "external".into()),
        (
            "public_uploads",
            if app.public_uploads { "1" } else { "0" }.into(),
        ),
        ("public_max_upload_bytes", app.max_upload.to_string()),
        ("public_quota_bytes", app.quota.to_string()),
        ("public_file_limit", app.file_limit.to_string()),
        ("lockdown", "0".into()),
        ("invites_enabled", "1".into()),
        ("preview_pages", "1".into()),
        ("snowfall", "0".into()),
        ("snowfall_intensity", "100".into()),
        ("dune", "0".into()),
        ("dune_intensity", "100".into()),
        ("fireworks", "0".into()),
        ("chunk_size_bytes", app.chunk_size.to_string()),
        ("blocked_file_types", String::new()),
        ("folder_public_uploads", "1".into()),
        ("folder_public_upload_max_bytes", "0".into()),
        ("folder_public_upload_max_files", "0".into()),
        ("folder_public_upload_max_days", "0".into()),
    ]
}

fn read_settings_value(db: &Connection, app: &AppState) -> anyhow::Result<Value> {
    let mut settings: serde_json::Map<String, Value> = settings_defaults(app)
        .into_iter()
        .map(|(key, value)| (key.to_owned(), Value::String(value)))
        .collect();
    let mut statement = db.prepare("SELECT key, value FROM settings")?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let key: String = row.get(0)?;
        let value: String = row.get(1)?;
        settings.insert(key, Value::String(value));
    }
    Ok(Value::Object(settings))
}

fn set_settings(db: &Connection, changes: &serde_json::Map<String, Value>) -> anyhow::Result<()> {
    let now = iso_now();
    for (key, value) in changes {
        let value = value.as_str().unwrap_or_default();
        db.execute(
            "INSERT INTO settings (key,value,updated_at) VALUES (?1,?2,?3)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
            params![key, value, now],
        )?;
    }
    Ok(())
}

fn valid_update_remote(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && !value.starts_with('-')
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
}

fn valid_update_branch(value: &str) -> bool {
    (1..=200).contains(&value.len())
        && !value.starts_with('-')
        && !value.contains("..")
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._/-".contains(&byte))
}

async fn read_settings(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
) -> HttpResult {
    require_admin(&req)?;
    app.run(move |app, db| {
        let settings = read_settings_value(db, app)?;
        Ok(json_body(json!({
            "settings": settings,
            "version": VERSION,
            "environment": {
                "publicUrl": app.public_url,
                "dataDir": app.data.to_string_lossy(),
                "maxUploadBytes": app.max_upload,
                "storageQuotaBytes": app.quota,
                "publicUploads": app.public_uploads,
                "secureCookies": app.secure_cookies,
                "gitRemote": std::env::var("NIMBUS_GIT_REMOTE").unwrap_or_else(|_| "origin".into()),
                "gitBranch": std::env::var("NIMBUS_GIT_BRANCH").unwrap_or_else(|_| "main".into()),
                "restartCommandConfigured": std::env::var("NIMBUS_UPDATE_RESTART_CMD").is_ok_and(|value| !value.is_empty()),
                "githubTokenConfigured": std::env::var("NIMBUS_GITHUB_TOKEN").is_ok_and(|value| !value.is_empty())
            }
        })))
    })
    .await
}

async fn update_settings(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Json(payload): Json<Value>,
) -> HttpResult {
    let actor = require_admin(&req)?;
    app.run(move |app, db| {
        let current = read_settings_value(db, app)?;
        let object = payload.as_object().cloned().unwrap_or_default();
        let mut changes: serde_json::Map<String, Value> = serde_json::Map::new();
        let fail = |message: String| error(Status::BAD_REQUEST, message);
        let assign_string =
            |changes: &mut serde_json::Map<String, Value>, key: &str, max: usize| {
                if object.contains_key(key) {
                    let value: String = string_value(&payload, key).chars().take(max).collect();
                    changes.insert(key.into(), Value::String(value));
                }
            };
        let assign_number = |changes: &mut serde_json::Map<String, Value>,
                             key: &str,
                             min: i64|
         -> Result<(), HttpError> {
            if object.contains_key(key) {
                let value = match &payload[key] {
                    Value::Number(number) => number.as_f64(),
                    Value::String(text) => text.trim().parse::<f64>().ok(),
                    _ => None,
                };
                let Some(value) = value.filter(|value| value.is_finite() && *value >= min as f64)
                else {
                    return Err(fail(format!(
                        "{key} must be a number greater than or equal to {min}"
                    )));
                };
                changes.insert(
                    key.into(),
                    Value::String((value.floor() as i64).to_string()),
                );
            }
            Ok(())
        };
        let assign_bool = |changes: &mut serde_json::Map<String, Value>, key: &str| {
            if object.contains_key(key) {
                changes.insert(
                    key.into(),
                    Value::String(if truthy(&payload[key]) { "1" } else { "0" }.into()),
                );
            }
        };
        assign_string(&mut changes, "site_name", 64);
        assign_string(&mut changes, "site_url", 300);
        assign_string(&mut changes, "update_branch", 80);
        assign_string(&mut changes, "update_remote", 80);
        if changes.contains_key("update_remote") || changes.contains_key("update_branch") {
            let remote = changes
                .get("update_remote")
                .and_then(Value::as_str)
                .or_else(|| current["update_remote"].as_str())
                .unwrap_or("origin");
            let branch = changes
                .get("update_branch")
                .and_then(Value::as_str)
                .or_else(|| current["update_branch"].as_str())
                .unwrap_or("main");
            if !valid_update_remote(remote) {
                return Err(fail(
                    "update remote must be a configured remote name".into(),
                ));
            }
            if !valid_update_branch(branch) {
                return Err(fail("update branch is invalid".into()));
            }
        }
        for key in [
            "max_users",
            "default_quota_bytes",
            "default_max_upload_bytes",
            "default_file_limit",
        ] {
            assign_number(&mut changes, key, 0)?;
        }
        assign_number(&mut changes, "backups_interval_hours", 1)?;
        assign_number(&mut changes, "backups_retention", 1)?;
        for key in [
            "updates_enabled",
            "auto_update",
            "backups_enabled",
            "public_uploads",
            "lockdown",
            "invites_enabled",
            "preview_pages",
            "snowfall",
            "dune",
            "fireworks",
        ] {
            assign_bool(&mut changes, key);
        }
        if let Some(value) = object.get("snowfall_intensity") {
            let Some(intensity) = value.as_u64().filter(|n| (5..=800).contains(n)) else {
                return Err(fail(
                    "Snowfall intensity must be between 5 and 800 percent".into(),
                ));
            };
            changes.insert(
                "snowfall_intensity".into(),
                Value::String(intensity.to_string()),
            );
        }
        if let Some(value) = object.get("dune_intensity") {
            let Some(intensity) = value.as_u64().filter(|n| (5..=800).contains(n)) else {
                return Err(fail(
                    "Dune intensity must be between 5 and 800 percent".into(),
                ));
            };
            changes.insert(
                "dune_intensity".into(),
                Value::String(intensity.to_string()),
            );
        }
        assign_number(&mut changes, "chunk_size_bytes", 262144)?;
        if let Some(value) = changes.get("chunk_size_bytes").and_then(Value::as_str) {
            let size = value.parse::<i64>().unwrap_or(app.chunk_size);
            changes.insert(
                "chunk_size_bytes".into(),
                Value::String(size.clamp(262144, 64 * 1024 * 1024).to_string()),
            );
        }
        for key in [
            "public_quota_bytes",
            "public_max_upload_bytes",
            "public_file_limit",
        ] {
            assign_number(&mut changes, key, 0)?;
        }
        assign_bool(&mut changes, "folder_public_uploads");
        for key in [
            "folder_public_upload_max_bytes",
            "folder_public_upload_max_files",
            "folder_public_upload_max_days",
        ] {
            assign_number(&mut changes, key, 0)?;
        }
        assign_string(&mut changes, "blocked_file_types", 1000);
        assign_string(&mut changes, "caddy_mode", 20);
        assign_string(&mut changes, "caddy_domain", 253);
        assign_string(&mut changes, "caddy_email", 160);
        if let Some(site_url) = changes
            .get("site_url")
            .and_then(Value::as_str)
            .filter(|site_url| !site_url.is_empty())
        {
            let url = url::Url::parse(site_url)
                .map_err(|_| fail("site_url must be a valid http(s) URL".into()))?;
            if !matches!(url.scheme(), "http" | "https") {
                return Err(fail("site_url must be http(s)".into()));
            }
            changes.insert(
                "site_url".into(),
                Value::String(url.origin().ascii_serialization()),
            );
        }
        if let Some(max_users) = changes.get("max_users").and_then(Value::as_str) {
            let max_users = max_users.parse::<i64>().unwrap_or(0);
            let count: i64 = db.query_row("SELECT COUNT(*) FROM users", [], |row| row.get(0))?;
            if max_users > 0 && max_users < count {
                return Err(fail(format!(
                    "max_users cannot be less than the current user count ({count})"
                )));
            }
        }
        if changes.get("lockdown").and_then(Value::as_str) == Some("1") {
            changes.insert("public_uploads".into(), Value::String("0".into()));
            changes.insert("folder_public_uploads".into(), Value::String("0".into()));
        }
        if let Some(mode) = changes.get("caddy_mode").and_then(Value::as_str) {
            if !["none", "external", "managed"].contains(&mode) {
                return Err(fail("caddy_mode must be none, external, or managed".into()));
            }
            if mode == "managed" {
                let domain = changes
                    .get("caddy_domain")
                    .and_then(Value::as_str)
                    .or_else(|| current["caddy_domain"].as_str())
                    .unwrap_or_default();
                if domain.is_empty() {
                    return Err(fail("caddy_domain is required for managed Caddy".into()));
                }
            }
        }
        set_settings(db, &changes)?;
        app.logger.info(
            "admin",
            "site settings changed",
            json!({"actorId": actor, "fields": changes.keys().collect::<Vec<_>>()}),
        );
        Ok(json_body(
            json!({"settings": read_settings_value(db, app)?}),
        ))
    })
    .await
}

// ---- Audit trail ---------------------------------------------------------

fn parse_audit_meta(raw: Option<String>) -> Value {
    let Some(raw) = raw.filter(|raw| !raw.is_empty()) else {
        return Value::Null;
    };
    serde_json::from_str(&raw)
        .unwrap_or_else(|_| json!({"raw": raw.chars().take(2000).collect::<String>()}))
}

async fn list_audit(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Query(query): Query<HashMap<String, String>>,
) -> HttpResult {
    require_admin(&req)?;
    app.run(move |_, db| {
        let page = parse_page(&query, 50);
        let q = query.get("q").map(|value| value.trim().to_lowercase()).unwrap_or_default();
        let username = query.get("username").map(|value| value.trim().to_owned()).unwrap_or_default();
        let action = query.get("action").map(|value| value.trim().to_owned()).unwrap_or_default();
        let mut clauses = Vec::new();
        let mut values: Vec<SqlValue> = Vec::new();
        if !q.is_empty() {
            clauses.push("(lower(action) LIKE ? OR lower(path) LIKE ? OR lower(meta) LIKE ? OR lower(username) LIKE ?)");
            let search = format!("%{q}%");
            for _ in 0..4 {
                values.push(SqlValue::Text(search.clone()));
            }
        }
        if !username.is_empty() {
            clauses.push("lower(username) = lower(?)");
            values.push(SqlValue::Text(username));
        }
        if !action.is_empty() {
            clauses.push("action = ?");
            values.push(SqlValue::Text(action));
        }
        let where_clause = if clauses.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", clauses.join(" AND "))
        };
        let total: i64 = db.query_row(
            &format!("SELECT COUNT(*) FROM audit_log {where_clause}"),
            params_from_iter(values.iter()),
            |row| row.get(0),
        )?;
        values.push(SqlValue::Integer(page.limit));
        values.push(SqlValue::Integer((page.page - 1) * page.limit));
        let mut statement = db.prepare(&format!(
            "SELECT id,user_id,username,action,method,path,status,target_type,target_id,ip,user_agent,meta,created_at FROM audit_log {where_clause} ORDER BY created_at DESC LIMIT ? OFFSET ?"
        ))?;
        let entries = statement
            .query_map(params_from_iter(values.iter()), |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "userId": row.get::<_, Option<String>>(1)?,
                    "username": row.get::<_, Option<String>>(2)?,
                    "action": row.get::<_, String>(3)?,
                    "method": row.get::<_, Option<String>>(4)?,
                    "path": row.get::<_, Option<String>>(5)?,
                    "status": row.get::<_, Option<i64>>(6)?,
                    "targetType": row.get::<_, Option<String>>(7)?,
                    "targetId": row.get::<_, Option<String>>(8)?,
                    "ip": row.get::<_, Option<String>>(9)?,
                    "userAgent": row.get::<_, Option<String>>(10)?,
                    "meta": parse_audit_meta(row.get::<_, Option<String>>(11)?),
                    "createdAt": row.get::<_, String>(12)?,
                }))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(json_body(json!({
            "entries": entries,
            "total": total,
            "page": page.page,
            "pages": pages(total, page.limit)
        })))
    })
    .await
}

// ---- Server statistics ---------------------------------------------------

fn day_key(timestamp: i64) -> String {
    let time = OffsetDateTime::from_unix_timestamp_nanos(i128::from(timestamp) * 1_000_000)
        .unwrap_or(OffsetDateTime::UNIX_EPOCH);
    format!(
        "{:04}-{:02}-{:02}",
        time.year(),
        u8::from(time.month()),
        time.day()
    )
}

fn midnight(timestamp: i64) -> i64 {
    let time = OffsetDateTime::from_unix_timestamp_nanos(i128::from(timestamp) * 1_000_000)
        .unwrap_or(OffsetDateTime::UNIX_EPOCH);
    time.date()
        .with_hms(0, 0, 0)
        .unwrap()
        .assume_utc()
        .unix_timestamp()
        * 1000
}

async fn server_stats(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Query(query): Query<HashMap<String, String>>,
) -> HttpResult {
    require_admin(&req)?;
    app.run(move |_, db| {
        let range = query.get("range").cloned().unwrap_or_else(|| "7d".into());
        let range_days = match range.as_str() {
            "30d" => 30,
            "90d" => 90,
            "365d" => 365,
            _ => 7,
        };
        let now = now_ms();
        let start = if range == "all" {
            let earliest: Option<String> = db.query_row(
                "SELECT MIN(created_at) FROM (SELECT created_at FROM files UNION ALL SELECT created_at FROM audit_log WHERE action='file.view')",
                [],
                |row| row.get(0),
            )?;
            earliest
                .as_deref()
                .and_then(parse_date)
                .map(midnight)
                .unwrap_or_else(|| midnight(now - 6 * 86_400_000))
        } else {
            midnight(now - (range_days - 1) * 86_400_000)
        };
        let start_iso = iso_at(start);
        let span_days = ((now - start) as f64 / 86_400_000.0).ceil().max(1.0) as i64;
        let bucket_days = (span_days as f64 / 90.0).ceil().max(1.0) as i64;
        let bucket_count = (span_days as f64 / bucket_days as f64).ceil() as i64;
        let today_iso = iso_at(midnight(now));

        let (files, bytes, views): (i64, i64, i64) = db.query_row(
            "SELECT COUNT(*), COALESCE(SUM(size),0), COALESCE(SUM(views),0) FROM files WHERE expires_at IS NULL OR expires_at > ?1",
            [iso_now()],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        let (user_total, active_users, admins): (i64, i64, i64) = db.query_row(
            "SELECT COUNT(*), SUM(CASE WHEN status='active' THEN 1 ELSE 0 END), SUM(CASE WHEN role='admin' THEN 1 ELSE 0 END) FROM users",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        let (today_files, today_bytes): (i64, i64) = db.query_row(
            "SELECT COUNT(*), COALESCE(SUM(size),0) FROM files WHERE created_at >= ?1",
            [&today_iso],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let bandwidth: i64 = db.query_row(
            "SELECT COALESCE(SUM(CAST(json_extract(meta, '$.bytes') AS INTEGER)),0) FROM audit_log WHERE action='file.view'",
            [],
            |row| row.get(0),
        )?;
        let bandwidth7d: i64 = db.query_row(
            "SELECT COALESCE(SUM(CAST(json_extract(meta, '$.bytes') AS INTEGER)),0) FROM audit_log WHERE action='file.view' AND created_at >= ?1",
            [&start_iso],
            |row| row.get(0),
        )?;

        let mut files_by_day: HashMap<String, (i64, i64)> = HashMap::new();
        {
            let mut statement = db.prepare(
                "SELECT substr(created_at,1,10) AS day, COUNT(*), COALESCE(SUM(size),0) FROM files WHERE created_at >= ?1 GROUP BY day",
            )?;
            let mut rows = statement.query([&start_iso])?;
            while let Some(row) = rows.next()? {
                files_by_day.insert(row.get(0)?, (row.get(1)?, row.get(2)?));
            }
        }
        let mut views_by_day: HashMap<String, (i64, i64)> = HashMap::new();
        {
            let mut statement = db.prepare(
                "SELECT substr(created_at,1,10) AS day, COUNT(*), COALESCE(SUM(CAST(json_extract(meta, '$.bytes') AS INTEGER)),0) FROM audit_log WHERE action='file.view' AND created_at >= ?1 GROUP BY day",
            )?;
            let mut rows = statement.query([&start_iso])?;
            while let Some(row) = rows.next()? {
                views_by_day.insert(row.get(0)?, (row.get(1)?, row.get(2)?));
            }
        }
        let mut series = Vec::new();
        for index in 0..bucket_count {
            let bucket_start = start + index * bucket_days * 86_400_000;
            let bucket_end = start + (index + 1) * bucket_days * 86_400_000;
            let (mut count, mut byte_total, mut view_total, mut bandwidth_total) = (0, 0, 0, 0);
            let mut day = bucket_start;
            while day < bucket_end {
                let key = day_key(day);
                if let Some((day_count, day_bytes)) = files_by_day.get(&key) {
                    count += day_count;
                    byte_total += day_bytes;
                }
                if let Some((day_views, day_bandwidth)) = views_by_day.get(&key) {
                    view_total += day_views;
                    bandwidth_total += day_bandwidth;
                }
                day += 86_400_000;
            }
            let key = day_key(bucket_start);
            series.push(json!({
                "day": key,
                "label": key,
                "count": count,
                "bytes": byte_total,
                "views": view_total,
                "bandwidth": bandwidth_total
            }));
        }

        let mut bandwidth_by_user: HashMap<String, i64> = HashMap::new();
        {
            let mut statement = db.prepare(
                "SELECT f.user_id, COALESCE(SUM(CAST(json_extract(a.meta, '$.bytes') AS INTEGER)),0) FROM audit_log a JOIN files f ON f.id=a.target_id WHERE a.action='file.view' GROUP BY f.user_id",
            )?;
            let mut rows = statement.query([])?;
            while let Some(row) = rows.next()? {
                bandwidth_by_user.insert(row.get(0)?, row.get(1)?);
            }
        }
        let mut per_user = Vec::new();
        {
            let mut statement = db.prepare(
                "SELECT u.id,u.username,u.display_name,u.role,u.status,u.quota_bytes,u.avatar,u.avatar_updated_at,
                 COUNT(f.id),COALESCE(SUM(f.size),0),COALESCE(SUM(f.views),0)
                 FROM users u LEFT JOIN files f ON f.user_id=u.id AND (f.expires_at IS NULL OR f.expires_at > ?1)
                 GROUP BY u.id ORDER BY SUM(f.views) DESC, SUM(f.size) DESC",
            )?;
            let mut rows = statement.query([iso_now()])?;
            while let Some(row) = rows.next()? {
                let id: String = row.get(0)?;
                let avatar: Option<String> = row.get(6)?;
                let avatar_updated_at: Option<String> = row.get(7)?;
                let avatar_url = avatar.map(|_| {
                    format!(
                        "/api/avatars/{}?v={}",
                        crate::public::encode(&id),
                        crate::public::encode(avatar_updated_at.as_deref().unwrap_or("1"))
                    )
                });
                per_user.push(json!({
                    "id": id,
                    "username": row.get::<_, String>(1)?,
                    "displayName": row.get::<_, Option<String>>(2)?,
                    "role": row.get::<_, String>(3)?,
                    "status": row.get::<_, String>(4)?,
                    "quotaBytes": row.get::<_, i64>(5)?,
                    "files": row.get::<_, i64>(8)?,
                    "bytes": row.get::<_, i64>(9)?,
                    "views": row.get::<_, i64>(10)?,
                    "bandwidth": bandwidth_by_user.get(&id).copied().unwrap_or(0),
                    "avatarUrl": avatar_url
                }));
            }
        }
        let mut top_files = Vec::new();
        {
            let mut statement = db.prepare(
                "SELECT f.id,f.name,f.original_name,f.mime,f.ext,f.size,f.views,f.user_id,u.username
                 FROM files f JOIN users u ON u.id=f.user_id WHERE f.expires_at IS NULL OR f.expires_at > ?1
                 ORDER BY f.views DESC, f.size DESC LIMIT 10",
            )?;
            let mut rows = statement.query([iso_now()])?;
            while let Some(row) = rows.next()? {
                top_files.push(json!({
                    "id": row.get::<_, String>(0)?,
                    "name": row.get::<_, String>(1)?,
                    "originalName": row.get::<_, Option<String>>(2)?,
                    "mime": row.get::<_, String>(3)?,
                    "ext": row.get::<_, Option<String>>(4)?,
                    "size": row.get::<_, i64>(5)?,
                    "views": row.get::<_, i64>(6)?,
                    "ownerId": row.get::<_, String>(7)?,
                    "ownerName": row.get::<_, String>(8)?,
                }));
            }
        }
        Ok(json_body(json!({
            "totals": {
                "users": user_total,
                "activeUsers": active_users,
                "admins": admins,
                "files": files,
                "bytes": bytes,
                "views": views,
                "todayFiles": today_files,
                "todayBytes": today_bytes,
                "bandwidthBytes": bandwidth,
                "bandwidth7d": bandwidth7d,
                "range": range,
                "rangeDays": span_days,
                "bucketDays": bucket_days
            },
            "series": series,
            "users": per_user,
            "topFiles": top_files
        })))
    })
    .await
}

// ---- Logs ----------------------------------------------------------------

async fn read_logs(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Query(query): Query<HashMap<String, String>>,
) -> HttpResult {
    require_admin(&req)?;
    let entries = app.logger.recent(
        query.get("limit").map(String::as_str),
        query.get("level").map(String::as_str).unwrap_or_default(),
        query.get("q").map(String::as_str).unwrap_or_default(),
    );
    Ok(json_body(json!({
        "entries": entries,
        "logsDirectory": app.data.join("logs").to_string_lossy()
    })))
}

async fn download_logs(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Query(query): Query<HashMap<String, String>>,
) -> HttpResult {
    let actor = require_admin(&req)?;
    let date = query
        .get("date")
        .cloned()
        .unwrap_or_else(|| day_key(now_ms()));
    let valid = date.len() == 10
        && date.as_bytes()[4] == b'-'
        && date.as_bytes()[7] == b'-'
        && date
            .bytes()
            .enumerate()
            .all(|(index, byte)| matches!(index, 4 | 7) || byte.is_ascii_digit());
    if !valid {
        return Err(error(Status::BAD_REQUEST, "invalid date"));
    }
    let path = app.logger.file_path(&date);
    let Ok(contents) = fs::read(&path) else {
        return Err(error(Status::NOT_FOUND, "no log file for that date"));
    };
    let audit_date = date.clone();
    app.run(move |_, db| {
        record_audit(
            db,
            &req,
            "logs.download",
            Some("log"),
            Some(&audit_date),
            None,
        )?;
        Ok(())
    })
    .await?;
    let _ = actor;
    let mut response = Response::new(Body::from(contents));
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    response.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&format!("attachment; filename=\"nimbus-{date}.log\""))
            .unwrap_or(HeaderValue::from_static("attachment")),
    );
    Ok(response)
}

fn matches_log_filter(entry: &Value, threshold: u8, search: &str) -> bool {
    if threshold != 0 {
        let level = match entry["level"].as_str().unwrap_or_default() {
            "debug" => 10,
            "info" => 20,
            "warn" => 30,
            "error" => 40,
            _ => 0,
        };
        if level < threshold {
            return false;
        }
    }
    if search.is_empty() {
        return true;
    }
    format!(
        "{} {} {}",
        entry["message"].as_str().unwrap_or_default(),
        entry["scope"].as_str().unwrap_or_default(),
        entry["meta"]
    )
    .to_lowercase()
    .contains(search)
}

async fn stream_logs(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Query(query): Query<HashMap<String, String>>,
) -> HttpResult {
    require_admin(&req)?;
    let threshold = match query.get("level").map(String::as_str).unwrap_or_default() {
        "debug" => 10,
        "info" => 20,
        "warn" => 30,
        "error" => 40,
        _ => 0,
    };
    let search = query
        .get("q")
        .map(|value| value.to_lowercase())
        .unwrap_or_default();
    let mut receiver = app.logger.subscribe();
    let stream = async_stream::stream! {
        yield Ok::<Vec<u8>, std::io::Error>(format!(
            "event: ready\ndata: {}\n\n",
            json!({"at": iso_now()})
        ).into_bytes());
        let mut heartbeat = tokio::time::interval(Duration::from_secs(20));
        heartbeat.tick().await;
        loop {
            tokio::select! {
                message = receiver.recv() => match message {
                    Ok(entry) => {
                        if matches_log_filter(&entry, threshold, &search) {
                            yield Ok(format!("data: {entry}\n\n").into_bytes());
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                },
                _ = heartbeat.tick() => {
                    yield Ok(b": heartbeat\n\n".to_vec());
                }
            }
        }
    };
    let mut response = Response::new(Body::from_stream(stream));
    for (name, value) in [
        (header::CONTENT_TYPE, "text/event-stream"),
        (header::CACHE_CONTROL, "no-cache, no-transform"),
        (header::CONNECTION, "keep-alive"),
    ] {
        response
            .headers_mut()
            .insert(name, HeaderValue::from_static(value));
    }
    response
        .headers_mut()
        .insert("x-accel-buffering", HeaderValue::from_static("no"));
    Ok(response)
}

async fn clear_logs(State(app): State<App>, Extension(req): Extension<RequestInfo>) -> HttpResult {
    let actor = require_admin(&req)?;
    app.logger.clear();
    app.logger.info(
        "admin",
        "in-memory log buffer cleared",
        json!({"actorId": actor}),
    );
    Ok(json_body(json!({"ok": true})))
}

// ---- Middleware ----------------------------------------------------------

fn redact_audit_path(path: &str) -> String {
    const PREFIX: &str = "/api/invites/";
    let Some(position) = path.find(PREFIX) else {
        return path.to_owned();
    };
    let start = position + PREFIX.len();
    let after = &path[start..];
    let segment = after.split('/').next().unwrap_or_default();
    format!(
        "{}{}[redacted]{}",
        &path[..start],
        segment,
        &after[segment.len()..]
    )
}

/// Record mutating API requests in the audit trail.
pub async fn audit_middleware(State(app): State<App>, request: Request, next: Next) -> Response {
    let method = request.method().clone();
    let mutating = matches!(
        method,
        axum::http::Method::POST
            | axum::http::Method::PUT
            | axum::http::Method::PATCH
            | axum::http::Method::DELETE
    );
    let path = request.uri().path().to_owned();
    if !mutating || !path.starts_with("/api/") {
        return next.run(request).await;
    }
    let info = request.extensions().get::<RequestInfo>().cloned();
    let response = next.run(request).await;
    let status = response.status().as_u16() as i64;
    let safe_path = redact_audit_path(&path);
    let action = format!("{} {safe_path}", method.as_str());
    let app = app.clone();
    let _ = app
        .run(move |_, db| {
            let user_id = info.as_ref().and_then(|info| info.user.as_ref().map(|user| user.id.clone()));
            let username: Option<String> = user_id.as_deref().and_then(|id| {
                db.query_row("SELECT username FROM users WHERE id=?1", [id], |row| row.get(0))
                    .optional()
                    .ok()
                    .flatten()
            });
            let meta = info.as_ref().and_then(|info| {
                info.user.as_ref().map(|user| {
                    json!({"authType": if user.session { "session" } else { "token" }})
                })
            });
            let _ = db.execute(
                "INSERT INTO audit_log (id,user_id,username,action,method,path,status,target_type,target_id,ip,user_agent,meta,created_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,NULL,NULL,?8,?9,?10,?11)",
                params![
                    security::random_id(10),
                    user_id,
                    username,
                    action,
                    method.as_str(),
                    safe_path,
                    status,
                    info.as_ref().map(|info| info.ip.to_string()),
                    info.as_ref().map(|info| info.agent.clone()),
                    meta.map(|meta| meta.to_string()),
                    iso_now()
                ],
            );
            Ok(())
        })
        .await;
    response
}

fn read_cpu_times() -> Option<(u64, u64)> {
    let text = fs::read_to_string("/proc/stat").ok()?;
    let line = text.lines().next()?;
    let nums: Vec<u64> = line
        .split_whitespace()
        .skip(1)
        .filter_map(|v| v.parse().ok())
        .collect();
    if nums.len() < 4 {
        return None;
    }
    let idle = nums[3].saturating_add(*nums.get(4).unwrap_or(&0));
    let total: u64 = nums.iter().copied().sum();
    Some((idle, total))
}

fn sample_cpu_percent() -> Option<f64> {
    static LAST: std::sync::Mutex<Option<(u64, u64)>> = std::sync::Mutex::new(None);
    let now = read_cpu_times()?;
    let mut prev = LAST.lock().ok()?;
    let pct = if let Some((p_idle, p_total)) = *prev {
        let d_total = now.1.saturating_sub(p_total);
        let d_idle = now.0.saturating_sub(p_idle);
        if d_total > 0 {
            Some(
                (((d_total.saturating_sub(d_idle)) as f64 / d_total as f64) * 1000.0).round()
                    / 10.0,
            )
        } else {
            Some(0.0)
        }
    } else {
        None
    };
    *prev = Some(now);
    pct
}

fn read_load_average() -> Option<[f64; 3]> {
    let text = fs::read_to_string("/proc/loadavg").ok()?;
    let parts: Vec<f64> = text
        .split_whitespace()
        .take(3)
        .filter_map(|s| s.parse().ok())
        .collect();
    if parts.len() == 3 {
        Some([parts[0], parts[1], parts[2]])
    } else {
        None
    }
}

fn read_meminfo() -> (Option<u64>, Option<u64>, Option<u64>) {
    let Ok(text) = fs::read_to_string("/proc/meminfo") else {
        return (None, None, None);
    };
    let mut total_kb = None;
    let mut avail_kb = None;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("MemTotal:") {
            total_kb = rest
                .split_whitespace()
                .next()
                .and_then(|v| v.parse::<u64>().ok());
        } else if let Some(rest) = line.strip_prefix("MemAvailable:") {
            avail_kb = rest
                .split_whitespace()
                .next()
                .and_then(|v| v.parse::<u64>().ok());
        }
    }
    let total = total_kb.map(|k| k.saturating_mul(1024));
    let avail = avail_kb.map(|k| k.saturating_mul(1024));
    let used = match (total, avail) {
        (Some(t), Some(a)) => Some(t.saturating_sub(a)),
        _ => None,
    };
    (total, used, avail)
}

fn read_process_rss_bytes() -> Option<u64> {
    let text = fs::read_to_string("/proc/self/status").ok()?;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            return rest
                .split_whitespace()
                .next()
                .and_then(|v| v.parse::<u64>().ok())
                .map(|k| k.saturating_mul(1024));
        }
    }
    None
}

fn read_host_uptime_seconds() -> Option<u64> {
    let text = fs::read_to_string("/proc/uptime").ok()?;
    text.split_whitespace()
        .next()?
        .parse::<f64>()
        .ok()
        .map(|s| s.max(0.0) as u64)
}

async fn system_metrics(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
) -> HttpResult {
    require_admin(&req)?;
    app.run(move |app, db| {
        let cores = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1);
        let cpu_percent = sample_cpu_percent();
        let load = read_load_average();
        let (mem_total, mem_used, mem_avail) = read_meminfo();
        let process_rss = read_process_rss_bytes();
        let host_uptime = read_host_uptime_seconds();
        let started_ms = crate::server::parse_date(&app.started_at).unwrap_or_else(now_ms);
        let nimbus_uptime = now_ms().saturating_sub(started_ms).max(0) / 1000;

        let (disk_total, disk_free, disk_used) = match rustix::fs::statvfs(&app.data) {
            Ok(stat) => {
                let bsize = if stat.f_frsize > 0 {
                    stat.f_frsize
                } else {
                    stat.f_bsize
                };
                let total = stat.f_blocks.saturating_mul(bsize);
                let free = stat.f_bavail.saturating_mul(bsize);
                (Some(total), Some(free), Some(total.saturating_sub(free)))
            }
            Err(_) => (None, None, None),
        };

        let (nimbus_files, nimbus_bytes): (i64, i64) = db.query_row(
            "SELECT COUNT(*), COALESCE(SUM(size), 0) FROM files",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let (vault_count, vault_files, vault_bytes): (i64, i64, i64) = db
            .query_row(
                "SELECT (SELECT COUNT(*) FROM storage_vaults),
                        COUNT(*),
                        COALESCE(SUM(size), 0)
                 FROM storage_entries WHERE is_dir = 0",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap_or((0, 0, 0));
        let db_bytes = fs::metadata(app.data.join("nimbus.db"))
            .map(|m| m.len())
            .unwrap_or(0)
            + fs::metadata(app.data.join("nimbus.db-wal"))
                .map(|m| m.len())
                .unwrap_or(0);

        Ok(json_body(json!({
            "cpu": {
                "cores": cores,
                "percent": cpu_percent,
                "loadAvg": load,
            },
            "memory": {
                "totalBytes": mem_total,
                "usedBytes": mem_used,
                "availableBytes": mem_avail,
                "processRssBytes": process_rss,
            },
            "storage": {
                "totalBytes": disk_total,
                "usedBytes": disk_used,
                "freeBytes": disk_free,
                "nimbusFiles": nimbus_files,
                "nimbusBytes": nimbus_bytes,
                "vaults": vault_count,
                "vaultFiles": vault_files,
                "vaultBytes": vault_bytes,
                "dbBytes": db_bytes,
            },
            "uptime": {
                "nimbusSeconds": nimbus_uptime,
                "hostSeconds": host_uptime,
                "startedAt": app.started_at,
            },
            "version": crate::server::VERSION,
            "now": iso_now(),
        })))
    })
    .await
}
