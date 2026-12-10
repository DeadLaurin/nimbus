use std::{
    collections::HashMap,
    fs,
    path::{Path as FsPath, PathBuf},
    time::Instant,
};

use axum::{
    Extension, Json, Router,
    extract::{Path, Query, Request, State},
    http::{HeaderMap, StatusCode as Status},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use rand::{RngCore, rngs::OsRng};
use rusqlite::{Connection, OptionalExtension, params, params_from_iter, types::Value as SqlValue};
use serde_json::{Value, json};
use sha1::{Digest, Sha1};
use time::{Duration, OffsetDateTime};

use crate::{
    auth::{self, Identity},
    public::encode,
    security,
    server::{
        App, AppState, HttpError, HttpResult, RequestInfo, error, header_str, iso_at, iso_now,
        json_body, now_ms, parse_date, setting,
    },
};

const FRAME_IMAGE_LIMIT: usize = 8 * 1024 * 1024;
const REPORT_REASONS: [&str; 6] = ["abuse", "copyright", "malware", "privacy", "spam", "other"];

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/status", get(status))
        .route("/api/stats", get(stats))
        .route("/api/files", get(list_files))
        .route("/api/user/files", get(list_files))
        .route(
            "/api/files/{id}",
            get(file_detail).patch(update_file).delete(delete_file),
        )
        .route(
            "/api/files/{id}/frame",
            post(upload_frame).delete(clear_frame),
        )
        .route("/api/short-links", get(list_links).post(create_link))
        .route(
            "/api/short-links/{id}",
            axum::routing::patch(update_link).delete(delete_link),
        )
        .route("/api/shorten", post(shorten))
        .route("/api/reports", get(list_reports).post(create_report))
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(value)) => value.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::String(value)) => !value.is_empty(),
        Some(Value::Array(value)) => !value.is_empty(),
        Some(Value::Object(_)) => true,
    }
}

fn truthy_header(value: &str) -> bool {
    matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

fn parse_integer(value: Option<&String>, fallback: i64) -> i64 {
    value
        .and_then(|value| value.trim().parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value >= 0.0)
        .map(|value| value.floor() as i64)
        .unwrap_or(fallback)
}

fn clamp_views(value: Option<&Value>) -> i64 {
    value
        .and_then(|value| {
            value
                .as_f64()
                .or_else(|| value.as_str().and_then(|value| value.parse().ok()))
        })
        .filter(|value| value.is_finite())
        .map(|value| value.round() as i64)
        .unwrap_or(0)
        .clamp(0, 1_000_000)
}

fn extension_of(name: &str) -> String {
    name.rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default()
}

fn safe_original_name(value: &str) -> String {
    let base = value
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .chars()
        .filter(|ch| !ch.is_control())
        .collect::<String>();
    let base = base.trim();
    let base = if base.is_empty() { "upload" } else { base };
    base.chars().take(180).collect()
}

fn file_kind(mime: &str, ext: Option<&str>) -> &'static str {
    let mime = mime.to_ascii_lowercase();
    if mime.starts_with("image/") {
        "image"
    } else if mime.starts_with("video/") {
        "video"
    } else if mime.starts_with("audio/") {
        "audio"
    } else if ext.is_some_and(|ext| ["pdf", "txt", "md", "csv", "json"].contains(&ext)) {
        "document"
    } else {
        "file"
    }
}

struct SerializeCtx {
    base: String,
    preview: bool,
    prefer_preview: bool,
    admin: bool,
}

#[derive(Clone)]
struct FileRow {
    id: String,
    owner: String,
    name: String,
    original: Option<String>,
    ext: Option<String>,
    mime: String,
    size: i64,
    width: Option<i64>,
    height: Option<i64>,
    path: String,
    thumbnail: Option<String>,
    created: String,
    expires: Option<String>,
    max_views: i64,
    views: i64,
    protected: bool,
    removed_gps: bool,
    upload_ip: Option<String>,
    upload_agent: Option<String>,
    uploaded_public: bool,
    quarantined: bool,
    quarantined_at: Option<String>,
    quarantine_reason: Option<String>,
    folder_id: Option<String>,
    frame_mode: Option<String>,
    frame_css: Option<String>,
    frame_image: Option<String>,
    frame_slice: i64,
    frame_width: i64,
    page_css: Option<String>,
    page_caption: Option<String>,
    folder_name: Option<String>,
    owner_name: Option<String>,
}

impl FileRow {
    const JOINS: &str =
        " FROM files f JOIN users u ON u.id=f.user_id LEFT JOIN folders fo ON fo.id=f.folder_id";

    const SELECT: &str = "SELECT f.id,f.user_id,f.name,f.original_name,f.ext,f.mime,f.size,f.width,f.height,f.path,f.thumbnail,\
        f.created_at,f.expires_at,f.max_views,f.views,f.protected,f.removed_gps,f.upload_ip,f.upload_user_agent,\
        f.uploaded_public,f.quarantined,f.quarantined_at,f.quarantine_reason,f.folder_id,f.frame_mode,f.frame_css,\
        f.frame_image,f.frame_slice,f.frame_width,f.page_css,f.page_caption,fo.name,u.username";

    fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            owner: row.get(1)?,
            name: row.get(2)?,
            original: row.get(3)?,
            ext: row.get(4)?,
            mime: row.get(5)?,
            size: row.get(6)?,
            width: row.get(7)?,
            height: row.get(8)?,
            path: row.get(9)?,
            thumbnail: row.get(10)?,
            created: row.get(11)?,
            expires: row.get(12)?,
            max_views: row.get(13)?,
            views: row.get(14)?,
            protected: row.get(15)?,
            removed_gps: row.get(16)?,
            upload_ip: row.get(17)?,
            upload_agent: row.get(18)?,
            uploaded_public: row.get(19)?,
            quarantined: row.get(20)?,
            quarantined_at: row.get(21)?,
            quarantine_reason: row.get(22)?,
            folder_id: row.get(23)?,
            frame_mode: row.get(24)?,
            frame_css: row.get(25)?,
            frame_image: row.get(26)?,
            frame_slice: row.get(27)?,
            frame_width: row.get(28)?,
            page_css: row.get(29)?,
            page_caption: row.get(30)?,
            folder_name: row.get(31)?,
            owner_name: row.get(32)?,
        })
    }

    fn lookup(db: &Connection, id: &str) -> anyhow::Result<Option<Self>> {
        Ok(db
            .query_row(
                &format!("{} {} WHERE f.id=?1", Self::SELECT, Self::JOINS),
                [id],
                Self::read,
            )
            .optional()?)
    }
}

fn frame_image_url(file: &FileRow) -> Option<String> {
    let stored = file
        .frame_image
        .as_deref()
        .filter(|stored| !stored.is_empty())?;
    let stem = FsPath::new(stored)
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or_default();
    let version = stem.rsplit('-').next().unwrap_or_default();
    Some(format!("/fr/{}?v={}", encode(&file.name), encode(version)))
}

fn frame_json(file: &FileRow) -> Option<Value> {
    let mode = if file.frame_mode.as_deref() == Some("image") && file.frame_image.is_some() {
        Some("image")
    } else if file.frame_mode.as_deref() == Some("css")
        && file.frame_css.as_deref().is_some_and(|css| !css.is_empty())
    {
        Some("css")
    } else {
        None
    };
    let page_css = file.page_css.clone().unwrap_or_default();
    let caption = file.page_caption.clone().unwrap_or_default();
    if mode.is_none() && page_css.is_empty() && caption.is_empty() {
        return None;
    }
    Some(json!({
        "mode": mode,
        "css": if mode == Some("css") { file.frame_css.clone().unwrap_or_default() } else { String::new() },
        "slice": file.frame_slice,
        "width": file.frame_width,
        "imageUrl": if mode == Some("image") { frame_image_url(file) } else { None },
        "pageCss": page_css,
        "caption": caption,
    }))
}

fn frame_token(frame: &Value) -> String {
    let parts = json!([
        frame["mode"],
        frame["css"],
        frame["slice"],
        frame["width"],
        frame["imageUrl"],
        frame["pageCss"],
        frame["caption"]
    ]);
    let digest = Sha1::digest(serde_json::to_vec(&parts).unwrap_or_default());
    data_encoding::HEXLOWER.encode(&digest)[..8].to_string()
}

fn serialize_file(file: &FileRow, ctx: &SerializeCtx) -> Value {
    let path = format!("/u/{}", encode(&file.name));
    let raw = format!("{}{}", ctx.base, path);
    let frame = frame_json(file);
    let preview = ctx.preview.then(|| {
        let token = frame.as_ref().map(frame_token).unwrap_or_default();
        format!(
            "{}/p/{}{}",
            ctx.base,
            encode(&file.name),
            if token.is_empty() {
                String::new()
            } else {
                format!("?f={token}")
            }
        )
    });
    let thumbnail = file
        .thumbnail
        .is_some()
        .then(|| format!("{}/t/{}", ctx.base, encode(&file.name)));
    let share = if ctx.prefer_preview {
        preview.clone().unwrap_or_else(|| raw.clone())
    } else {
        raw.clone()
    };
    let mut value = json!({
        "id":file.id,"name":file.name,"originalName":file.original,"ext":file.ext,"mime":file.mime,"type":file.mime,
        "size":file.size,"width":file.width,"height":file.height,"kind":file_kind(&file.mime,file.ext.as_deref()),
        "url":raw,"rawUrl":raw,"previewUrl":preview,"shareUrl":share,"path":path,"thumbnailUrl":thumbnail,
        "createdAt":file.created,"expiresAt":file.expires,"maxViews":file.max_views,"views":file.views,
        "protected":file.protected,"removedGps":file.removed_gps,"ownerId":file.owner,"ownerName":file.owner_name,
        "quarantined":file.quarantined,"folderId":file.folder_id,"folderName":file.folder_name,"frame":frame,
    });
    if ctx.admin {
        value["uploadIp"] = json!(file.upload_ip);
        value["uploadUserAgent"] = json!(file.upload_agent);
        value["viaPublic"] = json!(file.uploaded_public);
        value["quarantinedAt"] = json!(file.quarantined_at);
        value["quarantineReason"] = json!(file.quarantine_reason);
    }
    value
}

fn context(
    app: &AppState,
    db: &Connection,
    req: &RequestInfo,
    identity: &Identity,
) -> anyhow::Result<SerializeCtx> {
    let preferences = auth::public_preferences(db, &identity.id)?;
    Ok(SerializeCtx {
        base: app.site_url(db, req)?,
        preview: setting(db, "preview_pages")?.as_deref() != Some("0"),
        prefer_preview: preferences["default_link_mode"] == "preview",
        admin: identity.admin,
    })
}

fn can_access(identity: &Identity, file: &FileRow) -> bool {
    identity.admin || (file.owner == identity.id && !file.quarantined)
}

async fn status(State(app): State<App>, headers: HeaderMap) -> HttpResult {
    let host = header_str(&headers, "host").to_owned();
    let https = app.public_url.starts_with("https://")
        || header_str(&headers, "x-forwarded-proto").split(',').next() == Some("https");
    app.run(move |app, db| {
        let started = Instant::now();
        let database_ok = db.query_row("SELECT 1", [], |row| row.get::<_, i64>(0)).is_ok();
        let latency = (started.elapsed().as_secs_f64() * 10_000.0).round() / 10.0;
        let (storage_ok, free, total) = match rustix::fs::statvfs(app.data.join("uploads")) {
            Ok(stats) => (
                true,
                Some(stats.f_bavail as i64 * stats.f_bsize as i64),
                Some(stats.f_blocks as i64 * stats.f_bsize as i64),
            ),
            Err(_) => (false, None, None),
        };
        let files: i64 = db.query_row("SELECT count(*) FROM files", [], |row| row.get(0))?;
        let users: i64 = db.query_row(
            "SELECT count(*) FROM users WHERE status='active'",
            [],
            |row| row.get(0),
        )?;
        let uptime = parse_date(&app.started_at)
            .map(|started| ((now_ms() - started) as f64 / 1000.0).floor().max(0.0) as i64)
            .unwrap_or(0);
        Ok(json_body(json!({
            "ok":database_ok&&storage_ok,
            "version":crate::server::VERSION,
            "siteName":setting(db,"site_name")?.unwrap_or_else(||"Nimbus".into()),
            "siteUrl":app.site_url(db,&RequestInfo{ip:"127.0.0.1".parse().unwrap(),host:host.clone(),https,agent:String::new(),user:None,cookie:None})?,
            "startedAt":app.started_at,
            "uptimeSeconds":uptime,
            "database":{"ok":database_ok,"latencyMs":latency},
            "storage":{"ok":storage_ok,"freeBytes":free,"totalBytes":total},
            "counts":{"files":files,"activeUsers":users},
            "caddy":{"mode":setting(db,"caddy_mode")?.unwrap_or_else(||"none".into()),
                "enabled":setting(db,"caddy_enabled")?.as_deref()==Some("1")},
            "lastBackupAt":setting(db,"last_backup_at")?,
            "now":iso_now(),
        })))
    })
    .await
}

fn utc_day_start(days_ago: i64) -> OffsetDateTime {
    let date = OffsetDateTime::now_utc().date() - Duration::days(days_ago);
    date.with_hms(0, 0, 0).unwrap().assume_utc()
}

fn weekday_label(day: time::Date) -> &'static str {
    match day.weekday() {
        time::Weekday::Monday => "Mon",
        time::Weekday::Tuesday => "Tue",
        time::Weekday::Wednesday => "Wed",
        time::Weekday::Thursday => "Thu",
        time::Weekday::Friday => "Fri",
        time::Weekday::Saturday => "Sat",
        time::Weekday::Sunday => "Sun",
    }
}

async fn stats(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Query(query): Query<HashMap<String, String>>,
) -> HttpResult {
    let identity = auth::require_user(&req)?.clone();
    app.run(move |_, db| {
        let all = identity.admin && query.get("scope").map(String::as_str) != Some("mine");
        let now = iso_now();
        let (mut where_sql, mut values): (String, Vec<SqlValue>) = (
            "expires_at IS NULL OR expires_at > ?".into(),
            vec![SqlValue::Text(now.clone())],
        );
        if !all {
            where_sql.push_str(" AND user_id = ? AND uploaded_public = 0 AND quarantined = 0");
            values.push(SqlValue::Text(identity.id.clone()));
        }
        let (files, bytes, views): (i64, i64, i64) = db.query_row(
            &format!(
                "SELECT count(*),coalesce(sum(size),0),coalesce(sum(views),0) FROM files WHERE {where_sql}"
            ),
            params_from_iter(values.iter()),
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        let mut expiring_values = values.clone();
        expiring_values.push(SqlValue::Text(iso_at(now_ms() + 7 * 86_400_000)));
        let expiring: i64 = db.query_row(
            &format!(
                "SELECT count(*) FROM files WHERE ({where_sql}) AND expires_at IS NOT NULL AND expires_at <= ?"
            ),
            params_from_iter(expiring_values.iter()),
            |row| row.get(0),
        )?;
        let today_start = iso_at(utc_day_start(0).unix_timestamp() * 1000);
        let mut today_values = values.clone();
        today_values.push(SqlValue::Text(today_start));
        let (today_files, today_bytes): (i64, i64) = db.query_row(
            &format!(
                "SELECT count(*),coalesce(sum(size),0) FROM files WHERE ({where_sql}) AND created_at >= ?"
            ),
            params_from_iter(today_values.iter()),
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let start = utc_day_start(6);
        let start_iso = iso_at(start.unix_timestamp() * 1000);
        let mut series_values = values.clone();
        series_values.push(SqlValue::Text(start_iso.clone()));
        let mut series = Vec::new();
        {
            let mut statement = db.prepare(&format!(
                "SELECT substr(created_at,1,10),count(*),coalesce(sum(size),0) FROM files
                 WHERE ({where_sql}) AND created_at >= ? GROUP BY 1 ORDER BY 1 ASC"
            ))?;
            let rows = statement.query_map(params_from_iter(series_values.iter()), |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            })?;
            let mut by_day = HashMap::new();
            for row in rows {
                let (day, count, bytes) = row?;
                by_day.insert(day, (count, bytes));
            }
            let mut view_values = Vec::new();
            let view_sql = if all {
                view_values.push(SqlValue::Text(start_iso.clone()));
                "SELECT substr(created_at,1,10),count(*) FROM audit_log WHERE action='file.view' AND created_at >= ? GROUP BY 1".to_string()
            } else {
                view_values.push(SqlValue::Text(identity.id.clone()));
                view_values.push(SqlValue::Text(start_iso.clone()));
                "SELECT substr(a.created_at,1,10),count(*) FROM audit_log a JOIN files f ON f.id=a.target_id
                 WHERE a.action='file.view' AND f.user_id=? AND f.uploaded_public=0 AND a.created_at>=? GROUP BY 1".to_string()
            };
            let mut view_statement = db.prepare(&view_sql)?;
            let view_rows = view_statement.query_map(params_from_iter(view_values.iter()), |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })?;
            let mut views_by_day = HashMap::new();
            for row in view_rows {
                let (day, count) = row?;
                views_by_day.insert(day, count);
            }
            for index in 0..7 {
                let date = start.date() + Duration::days(index);
                let key = date.to_string();
                let (count, bytes) = by_day.get(&key).copied().unwrap_or((0, 0));
                series.push(json!({
                    "day":key,"label":weekday_label(date),"count":count,"bytes":bytes,
                    "views":views_by_day.get(&key).copied().unwrap_or(0),
                }));
            }
        }
        let (user_quota,): (i64,) = db.query_row(
            "SELECT quota_bytes FROM users WHERE id=?1",
            [&identity.id],
            |row| Ok((row.get(0)?,)),
        )?;
        let mut quota_bytes = user_quota.max(0);
        if all {
            let (unlimited, total): (i64, i64) = db.query_row(
                "SELECT coalesce(sum(CASE WHEN quota_bytes=0 THEN 1 ELSE 0 END),0),
                        coalesce(sum(CASE WHEN quota_bytes>0 THEN quota_bytes ELSE 0 END),0)
                 FROM users WHERE status='active'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            quota_bytes = if unlimited > 0 { 0 } else { total };
        }
        let bytes = bytes.max(0);
        Ok(json_body(json!({
            "files":files,"bytes":bytes,"views":views,"expiring":expiring,
            "today":{"files":today_files,"bytes":today_bytes},
            "quotaBytes":quota_bytes,
            "quotaPercent":if quota_bytes>0 {((bytes as f64/quota_bytes as f64)*100.0).min(100.0)} else {0.0},
            "scope":if all {"all"} else {"mine"},
            "series":series,
        })))
    })
    .await
}

fn resolve_owner(
    db: &Connection,
    identity: &Identity,
    owner: &str,
) -> anyhow::Result<Option<String>> {
    if !identity.admin {
        return Ok(None);
    }
    let owner = owner.trim();
    if owner.is_empty() || owner == "all" {
        return Ok(None);
    }
    if owner == "me" {
        return Ok(Some(identity.id.clone()));
    }
    if let Some(id) = db
        .query_row("SELECT id FROM users WHERE id=?1", [owner], |row| {
            row.get::<_, String>(0)
        })
        .optional()?
    {
        return Ok(Some(id));
    }
    Ok(db
        .query_row(
            "SELECT id FROM users WHERE lower(username)=lower(?1)",
            [owner],
            |row| row.get::<_, String>(0),
        )
        .optional()?)
}

async fn list_files(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Query(query): Query<HashMap<String, String>>,
) -> HttpResult {
    let identity = auth::require_user(&req)?.clone();
    app.run(move |app, db| {
        let owner = query.get("owner").map(String::as_str).unwrap_or_default();
        let owner_id = resolve_owner(db, &identity, owner)?;
        let mut clauses = vec!["(f.expires_at IS NULL OR f.expires_at > ?)".to_string()];
        let mut values = vec![SqlValue::Text(iso_now())];
        if !identity.admin {
            clauses.push("f.user_id = ?".into());
            clauses.push("f.quarantined = 0".into());
            values.push(SqlValue::Text(identity.id.clone()));
        } else if let Some(owner) = &owner_id {
            clauses.push("f.user_id = ?".into());
            values.push(SqlValue::Text(owner.clone()));
        }
        if identity.admin {
            match query
                .get("quarantine")
                .map(|value| value.to_ascii_lowercase())
                .as_deref()
            {
                Some("only") => clauses.push("f.quarantined = 1".into()),
                Some("hide") => clauses.push("f.quarantined = 0".into()),
                _ => {}
            }
        }
        let search = query.get("q").map(|value| value.trim()).unwrap_or_default();
        if !search.is_empty() {
            clauses.push("(f.name LIKE ? OR f.original_name LIKE ? OR u.username LIKE ?)".into());
            let search = format!("%{search}%");
            for _ in 0..3 {
                values.push(SqlValue::Text(search.clone()));
            }
        }
        let kind = query.get("kind").map(String::as_str).unwrap_or("all");
        if ["image", "video", "audio"].contains(&kind) {
            clauses.push("f.mime LIKE ?".into());
            values.push(SqlValue::Text(format!("{kind}/%")));
        } else if kind == "file" {
            clauses.push(
                "(f.mime NOT LIKE 'image/%' AND f.mime NOT LIKE 'video/%' AND f.mime NOT LIKE 'audio/%')"
                    .into(),
            );
        }
        match query.get("folder").map(String::as_str).unwrap_or_default() {
            "" => {}
            "unfiled" => clauses.push("f.folder_id IS NULL".into()),
            folder => {
                clauses.push("f.folder_id = ?".into());
                values.push(SqlValue::Text(folder.into()));
            }
        }
        let sort = query.get("sort").map(String::as_str).unwrap_or("newest");
        let order = match sort {
            "oldest" => "f.created_at ASC",
            "largest" => "f.size DESC",
            "views" => "f.views DESC",
            "name" => "f.name ASC",
            _ => "f.created_at DESC",
        };
        let page = parse_integer(query.get("page"), 1).max(1);
        let limit = parse_integer(query.get("limit"), 24).clamp(1, 60);
        let where_sql = clauses.join(" AND ");
        let total: i64 = db.query_row(
            &format!(
                "SELECT count(*) FROM files f JOIN users u ON u.id=f.user_id WHERE {where_sql}"
            ),
            params_from_iter(values.iter()),
            |row| row.get(0),
        )?;
        let mut row_values = values;
        row_values.push(SqlValue::Integer(limit));
        row_values.push(SqlValue::Integer((page - 1) * limit));
        let mut statement = db.prepare(&format!(
            "{} {} WHERE {where_sql} ORDER BY {order} LIMIT ? OFFSET ?",
            FileRow::SELECT,
            FileRow::JOINS
        ))?;
        let rows = statement
            .query_map(params_from_iter(row_values.iter()), FileRow::read)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let ctx = context(app, db, &req, &identity)?;
        let files = rows
            .iter()
            .map(|row| serialize_file(row, &ctx))
            .collect::<Vec<_>>();
        Ok(json_body(json!({
            "files":files,"total":total,"page":page,
            "pages":((total as f64/limit as f64).ceil() as i64).max(1),
            "hasMore":page*limit<total,
            "scope":if identity.admin {if owner_id.is_some() {"owner"} else {"all"}} else {"mine"},
        })))
    })
    .await
}

async fn file_detail(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(id): Path<String>,
) -> HttpResult {
    let identity = auth::require_user(&req)?.clone();
    app.run(move |app, db| {
        let Some(file) = FileRow::lookup(db, &id)? else {
            return Err(error(Status::NOT_FOUND, "file not found"));
        };
        if !can_access(&identity, &file) {
            return Err(error(Status::NOT_FOUND, "file not found"));
        }
        let ctx = context(app, db, &req, &identity)?;
        Ok(json_body(json!({"file":serialize_file(&file,&ctx)})))
    })
    .await
}

fn assert_allowed(db: &Connection, name: &str, mime: &str, ext: &str) -> Result<(), HttpError> {
    let raw = setting(db, "blocked_file_types")?.unwrap_or_default();
    let ext = ext.to_ascii_lowercase();
    let mime_value = mime.to_ascii_lowercase();
    for token in raw
        .split([' ', ',', '\n', '\r', '\t'])
        .map(str::trim)
        .filter(|token| !token.is_empty())
    {
        let token = token.to_ascii_lowercase();
        let normalized = token.strip_prefix('.').unwrap_or(&token);
        if token.contains('/') {
            if let Some(prefix) = normalized.strip_suffix("/*") {
                if mime_value.starts_with(prefix) {
                    return Err(error(
                        Status::UNSUPPORTED_MEDIA_TYPE,
                        format!("file type {mime_value} is blocked by the administrator"),
                    ));
                }
            } else if mime_value == normalized {
                return Err(error(
                    Status::UNSUPPORTED_MEDIA_TYPE,
                    format!("file type {mime_value} is blocked by the administrator"),
                ));
            }
        } else if !ext.is_empty() && ext == normalized {
            return Err(error(
                Status::UNSUPPORTED_MEDIA_TYPE,
                format!(".{normalized} files are blocked by the administrator"),
            ));
        }
    }
    let _ = name;
    Ok(())
}

enum Expiry {
    None,
    At(String),
    Invalid,
}

fn parse_deletes_at(value: &str) -> Expiry {
    let raw = value.trim();
    if raw.is_empty() || raw == "never" {
        return Expiry::None;
    }
    if let Some(date) = raw.strip_prefix("date=") {
        return parse_date(date)
            .map(|timestamp| Expiry::At(iso_at(timestamp)))
            .unwrap_or(Expiry::Invalid);
    }
    let split = raw
        .find(|ch: char| !ch.is_ascii_digit() && ch != '.')
        .unwrap_or(raw.len());
    let (amount, unit) = raw.split_at(split);
    if !amount.is_empty()
        && !unit.is_empty()
        && let Ok(amount) = amount.parse::<f64>()
    {
        let unit = unit.to_ascii_lowercase();
        let millis = match unit.as_str() {
            "s" => 1000.0,
            "m" => 60_000.0,
            "h" => 3_600_000.0,
            "d" => 86_400_000.0,
            "w" => 604_800_000.0,
            _ => 0.0,
        };
        if millis > 0.0 {
            return Expiry::At(iso_at(now_ms() + (amount * millis).round() as i64));
        }
    }
    parse_date(raw)
        .map(|timestamp| Expiry::At(iso_at(timestamp)))
        .unwrap_or(Expiry::Invalid)
}

fn expiry_value(value: &Value, iso_message: &str) -> Result<Expiry, HttpError> {
    if value.is_null() || value.as_str() == Some("") {
        return Ok(Expiry::None);
    }
    let raw = match value {
        Value::String(value) => value.clone(),
        other => other.to_string(),
    };
    if raw.len() >= 11
        && raw.as_bytes().get(4) == Some(&b'-')
        && raw.as_bytes().get(7) == Some(&b'-')
        && raw.as_bytes().get(10) == Some(&b'T')
    {
        return parse_date(&raw)
            .map(|timestamp| Expiry::At(iso_at(timestamp)))
            .ok_or_else(|| error(Status::BAD_REQUEST, iso_message));
    }
    Ok(parse_deletes_at(&raw))
}

fn expiry_input(body: &Value) -> Option<&Value> {
    match body.get("expiresAt") {
        Some(Value::Null) | None => body.get("deletesAt"),
        value => value,
    }
}

fn sanitize_declarations(value: &str, limit: usize) -> Result<String, HttpError> {
    let css = value.replace("\r\n", "\n");
    let css = css.trim();
    if css.is_empty() {
        return Ok(String::new());
    }
    if css.chars().count() > limit {
        return Err(error(
            Status::BAD_REQUEST,
            format!("custom CSS is limited to {limit} characters"),
        ));
    }
    if css.contains(['{', '}', '<', '>', '@', '`']) {
        return Err(error(
            Status::BAD_REQUEST,
            "custom CSS must be declarations only — no selectors, braces, or at-rules",
        ));
    }
    let lower = css.to_ascii_lowercase();
    let expression = lower.match_indices("expression").any(|(index, _)| {
        lower[index + "expression".len()..]
            .trim_start()
            .starts_with('(')
    });
    let has_url = lower
        .match_indices("url")
        .any(|(index, _)| lower[index + "url".len()..].trim_start().starts_with('('));
    if expression
        || has_url
        || lower.contains("javascript:")
        || lower.contains("behavior:")
        || lower.contains("behaviour:")
    {
        return Err(error(
            Status::BAD_REQUEST,
            "custom CSS contains a disallowed value",
        ));
    }
    Ok(css.into())
}

fn sanitize_caption(value: &str) -> Result<String, HttpError> {
    let caption = value
        .replace("\r\n", "\n")
        .chars()
        .filter(|ch| *ch == '\n' || *ch == '\t' || (!ch.is_control() && *ch != '\u{7f}'))
        .collect::<String>();
    let caption = caption.trim();
    if caption.chars().count() > 500 {
        return Err(error(
            Status::BAD_REQUEST,
            "descriptions are limited to 500 characters",
        ));
    }
    Ok(caption.into())
}

fn clamp_number(value: Option<&Value>, min: i64, max: i64, fallback: i64) -> i64 {
    value
        .and_then(|value| {
            value
                .as_f64()
                .or_else(|| value.as_str().and_then(|value| value.parse().ok()))
        })
        .filter(|value| value.is_finite())
        .map(|value| value.round() as i64)
        .unwrap_or(fallback)
        .clamp(min, max)
}

struct Frame {
    mode: String,
    css: String,
    slice: i64,
    width: i64,
    page_css: String,
    caption: String,
}

fn normalize_frame(input: Option<&Value>) -> Result<Frame, HttpError> {
    let Some(input) = input.filter(|value| !value.is_null()) else {
        return Ok(Frame {
            mode: "none".into(),
            css: String::new(),
            slice: 22,
            width: 18,
            page_css: String::new(),
            caption: String::new(),
        });
    };
    let Some(object) = input.as_object() else {
        return Err(error(Status::BAD_REQUEST, "frame must be an object"));
    };
    let mode = object
        .get("mode")
        .and_then(Value::as_str)
        .unwrap_or("none")
        .to_ascii_lowercase();
    if !["none", "css", "image"].contains(&mode.as_str()) {
        return Err(error(
            Status::BAD_REQUEST,
            "frame mode must be none, css, or image",
        ));
    }
    Ok(Frame {
        mode,
        css: sanitize_declarations(
            object
                .get("css")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            2000,
        )?,
        slice: clamp_number(object.get("slice"), 1, 50, 22),
        width: clamp_number(object.get("width"), 1, 200, 18),
        page_css: sanitize_declarations(
            object
                .get("pageCss")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            1200,
        )?,
        caption: sanitize_caption(
            object
                .get("caption")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        )?,
    })
}

async fn update_file(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HttpResult {
    let identity = auth::require_user(&req)?.clone();
    app.run(move |app, db| {
        let Some(file) = FileRow::lookup(db, &id)? else {
            return Err(error(Status::NOT_FOUND, "file not found"));
        };
        if !can_access(&identity, &file) {
            return Err(error(Status::NOT_FOUND, "file not found"));
        }
        let mut columns: Vec<&str> = Vec::new();
        let mut values: Vec<SqlValue> = Vec::new();
        if let Some(value) = body.get("originalName") {
            let name = safe_original_name(value.as_str().unwrap_or_default());
            if name.is_empty() {
                return Err(error(Status::BAD_REQUEST, "original name cannot be empty"));
            }
            assert_allowed(db, &name, &file.mime, &extension_of(&name))?;
            columns.push("original_name");
            values.push(SqlValue::Text(name));
        }
        if let Some(value) = body.get("maxViews") {
            columns.push("max_views");
            values.push(SqlValue::Integer(clamp_views(Some(value))));
        }
        if body.get("expiresAt").is_some() || body.get("deletesAt").is_some() {
            let value = expiry_input(&body).unwrap_or(&Value::Null);
            match expiry_value(value, "invalid expiration date")? {
                Expiry::None => values.push(SqlValue::Null),
                Expiry::At(value) => values.push(SqlValue::Text(value)),
                Expiry::Invalid => {
                    return Err(error(Status::BAD_REQUEST, "invalid expiration"));
                }
            }
            columns.push("expires_at");
        }
        if let Some(value) = body.get("password") {
            let password = value.as_str().unwrap_or_default();
            if !password.is_empty() && password.chars().count() < 8 {
                return Err(error(
                    Status::BAD_REQUEST,
                    "file passwords must be at least 8 characters",
                ));
            }
            columns.push("password_hash");
            columns.push("protected");
            if password.is_empty() {
                values.push(SqlValue::Null);
                values.push(SqlValue::Integer(0));
            } else {
                values.push(SqlValue::Text(security::hash_password(password)));
                values.push(SqlValue::Integer(1));
            }
        }
        if let Some(value) = body.get("folderId") {
            let folder_id = value.as_str().unwrap_or_default();
            columns.push("folder_id");
            if folder_id.is_empty() {
                values.push(SqlValue::Null);
            } else {
                let exists: bool = db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM folders WHERE id=?1 AND user_id=?2)",
                    params![folder_id, file.owner],
                    |row| row.get(0),
                )?;
                if !exists {
                    return Err(error(
                        Status::BAD_REQUEST,
                        "folder does not belong to this file owner",
                    ));
                }
                values.push(SqlValue::Text(folder_id.into()));
            }
        }
        if let Some(value) = body.get("frame") {
            let frame = normalize_frame(Some(value))?;
            if frame.mode == "image" && file.frame_image.is_none() {
                return Err(error(
                    Status::BAD_REQUEST,
                    "upload a border image before enabling that frame",
                ));
            }
            columns.push("frame_mode");
            values.push(if frame.mode == "none" {
                SqlValue::Null
            } else {
                SqlValue::Text(frame.mode.clone())
            });
            if frame.mode == "css" {
                columns.push("frame_css");
                values.push(SqlValue::Text(frame.css.clone()));
            } else if frame.mode == "none" {
                columns.push("frame_css");
                values.push(SqlValue::Null);
            }
            columns.push("frame_slice");
            values.push(SqlValue::Integer(frame.slice));
            columns.push("frame_width");
            values.push(SqlValue::Integer(frame.width));
            columns.push("page_css");
            values.push(if frame.page_css.is_empty() {
                SqlValue::Null
            } else {
                SqlValue::Text(frame.page_css.clone())
            });
            columns.push("page_caption");
            values.push(if frame.caption.is_empty() {
                SqlValue::Null
            } else {
                SqlValue::Text(frame.caption.clone())
            });
        }
        if !columns.is_empty() {
            let sql = format!(
                "UPDATE files SET {} WHERE id=?",
                columns
                    .iter()
                    .map(|column| format!("{column}=?"))
                    .collect::<Vec<_>>()
                    .join(",")
            );
            values.push(SqlValue::Text(file.id.clone()));
            db.execute(&sql, params_from_iter(values.iter()))?;
        }
        let updated = FileRow::lookup(db, &file.id)?
            .ok_or_else(|| anyhow::anyhow!("file disappeared after update"))?;
        let ctx = context(app, db, &req, &identity)?;
        Ok(json_body(json!({"file":serialize_file(&updated,&ctx)})))
    })
    .await
}

fn stored_path(app: &AppState, stored: &str) -> PathBuf {
    let path = PathBuf::from(stored);
    if path.is_absolute() {
        path
    } else {
        app.data.join(path)
    }
}

fn remove_stored(app: &AppState, stored: Option<&str>) {
    let Some(stored) = stored.filter(|stored| !stored.is_empty()) else {
        return;
    };
    let candidate = stored_path(app, stored);
    if let (Ok(root), Ok(canonical)) = (app.data.canonicalize(), candidate.canonicalize())
        && canonical.starts_with(&root)
        && canonical.is_file()
    {
        let _ = fs::remove_file(canonical);
    }
}

async fn delete_file(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(id): Path<String>,
) -> HttpResult {
    let identity = auth::require_user(&req)?.clone();
    app.run(move |app, db| {
        let Some(file) = FileRow::lookup(db, &id)? else {
            return Err(error(Status::NOT_FOUND, "file not found"));
        };
        if !can_access(&identity, &file) {
            return Err(error(Status::NOT_FOUND, "file not found"));
        }
        remove_stored(app, Some(&file.path));
        remove_stored(app, file.thumbnail.as_deref());
        remove_stored(app, file.frame_image.as_deref());
        db.execute("DELETE FROM files WHERE id=?1", [&file.id])?;
        Ok(json_body(json!({"ok":true})))
    })
    .await
}

async fn clear_frame(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(id): Path<String>,
) -> HttpResult {
    let identity = auth::require_user(&req)?.clone();
    app.run(move |app, db| {
        let Some(file) = FileRow::lookup(db, &id)? else {
            return Err(error(Status::NOT_FOUND, "file not found"));
        };
        if !can_access(&identity, &file) {
            return Err(error(Status::NOT_FOUND, "file not found"));
        }
        remove_stored(app, file.frame_image.as_deref());
        db.execute(
            "UPDATE files SET frame_image=NULL,frame_mode=NULL,frame_css=NULL WHERE id=?1",
            [&file.id],
        )?;
        let updated = FileRow::lookup(db, &file.id)?
            .ok_or_else(|| anyhow::anyhow!("file disappeared after update"))?;
        let ctx = context(app, db, &req, &identity)?;
        Ok(json_body(json!({"file":serialize_file(&updated,&ctx)})))
    })
    .await
}

pub(crate) fn decode_image(data: &[u8]) -> Result<(image::DynamicImage, image::ImageFormat), ()> {
    use image::{DynamicImage, ImageDecoder, ImageReader};
    let mut reader = ImageReader::new(std::io::Cursor::new(data))
        .with_guessed_format()
        .map_err(|_| ())?;
    let format = reader.format().ok_or(())?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(16_384);
    limits.max_image_height = Some(16_384);
    limits.max_alloc = Some(256_000_000);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(|_| ())?;
    let (w, h) = decoder.dimensions();
    if u64::from(w).saturating_mul(u64::from(h)) > 64_000_000 {
        return Err(());
    }
    let orientation = decoder.orientation().map_err(|_| ())?;
    let mut image = DynamicImage::from_decoder(decoder).map_err(|_| ())?;
    image.apply_orientation(orientation);
    Ok((image, format))
}

fn save_frame_image(app: &AppState, file: &FileRow, data: &[u8]) -> Result<String, HttpError> {
    let image = decode_image(data)
        .map_err(|_| error(Status::BAD_REQUEST, "that image could not be processed"))?;
    let format = image.1;
    if !matches!(
        format,
        image::ImageFormat::Png | image::ImageFormat::WebP | image::ImageFormat::Jpeg
    ) {
        return Err(error(
            Status::UNSUPPORTED_MEDIA_TYPE,
            "border images must be PNG, WebP, or JPEG",
        ));
    }
    let mut image = image.0;
    if image.width() > 2400 || image.height() > 2400 {
        image = image.thumbnail(2400, 2400);
    }
    let mut random = [0u8; 4];
    OsRng.fill_bytes(&mut random);
    let filename = format!(
        "{}-{}.webp",
        file.id,
        data_encoding::HEXLOWER.encode(&random)
    );
    let target = app.data.join("frames").join(&filename);
    let mut temp = tempfile::NamedTempFile::new_in(app.data.join("tmp"))?;
    image
        .write_to(temp.as_file_mut(), image::ImageFormat::WebP)
        .map_err(|_| error(Status::BAD_REQUEST, "that image could not be processed"))?;
    temp.persist(&target).map_err(|_| {
        error(
            Status::INTERNAL_SERVER_ERROR,
            "could not store the border image",
        )
    })?;
    Ok(target.to_string_lossy().into_owned())
}

pub(crate) enum PartError {
    TooLarge,
    Bad(String),
}

pub(crate) struct Part {
    pub data: Vec<u8>,
    pub mime: String,
}

async fn upload_frame(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(id): Path<String>,
    request: Request,
) -> HttpResult {
    let identity = auth::require_user(&req)?.clone();
    let part = match read_part_inner(request, "file", FRAME_IMAGE_LIMIT).await {
        Ok(part) => part,
        Err(PartError::TooLarge) => {
            return Err(error(
                Status::PAYLOAD_TOO_LARGE,
                "border image is too large (8 MB max)",
            ));
        }
        Err(PartError::Bad(message)) => return Err(error(Status::BAD_REQUEST, message)),
    };
    app.run(move |app, db| {
        let Some(file) = FileRow::lookup(db, &id)? else {
            return Err(error(Status::NOT_FOUND, "file not found"));
        };
        if !can_access(&identity, &file) {
            return Err(error(Status::NOT_FOUND, "file not found"));
        }
        let Some(part) = part.as_ref().filter(|part| !part.data.is_empty()) else {
            return Err(error(
                Status::BAD_REQUEST,
                "attach the border image as the \"file\" field",
            ));
        };
        let previous = file.frame_image.clone();
        let saved = save_frame_image(app, &file, &part.data)?;
        db.execute(
            "UPDATE files SET frame_image=?1,frame_mode='image' WHERE id=?2",
            params![saved, file.id],
        )?;
        if let Some(previous) = previous.filter(|previous| previous != &saved) {
            remove_stored(app, Some(&previous));
        }
        let updated = FileRow::lookup(db, &file.id)?
            .ok_or_else(|| anyhow::anyhow!("file disappeared after update"))?;
        let ctx = context(app, db, &req, &identity)?;
        Ok(json_body(json!({"file":serialize_file(&updated,&ctx)})))
    })
    .await
}

pub(crate) async fn read_part_inner(
    request: Request,
    field_name: &str,
    limit: usize,
) -> Result<Option<Part>, PartError> {
    let boundary = multer::parse_boundary(header_str(request.headers(), "content-type"))
        .map_err(|err| PartError::Bad(err.to_string()))?;
    let constraints = multer::Constraints::new().size_limit(
        multer::SizeLimit::new()
            .whole_stream((limit + 1024 * 1024) as u64)
            .per_field(limit as u64)
            .for_field(field_name, limit as u64),
    );
    let mut parts = multer::Multipart::with_constraints(
        request.into_body().into_data_stream(),
        boundary,
        constraints,
    );
    while let Some(mut part) = parts.next_field().await.map_err(multipart_part_error)? {
        if part.name() != Some(field_name) || part.file_name().is_none() {
            continue;
        }
        let mime = part
            .content_type()
            .map(|mime| mime.essence_str().to_owned())
            .unwrap_or_default();
        let mut data = Vec::new();
        while let Some(chunk) = part.chunk().await.map_err(multipart_part_error)? {
            data.extend_from_slice(&chunk);
        }
        return Ok(Some(Part { data, mime }));
    }
    Ok(None)
}

fn multipart_part_error(err: multer::Error) -> PartError {
    match err {
        multer::Error::FieldSizeExceeded { .. } | multer::Error::StreamSizeExceeded { .. } => {
            PartError::TooLarge
        }
        err => PartError::Bad(err.to_string()),
    }
}

fn clean_url(value: &str) -> Option<String> {
    let raw = value.trim();
    if raw.is_empty() {
        return None;
    }
    let url = url::Url::parse(raw).ok()?;
    matches!(url.scheme(), "http" | "https").then(|| url.to_string())
}

#[derive(Clone)]
struct LinkRow {
    id: String,
    code: String,
    url: String,
    owner: String,
    title: Option<String>,
    expires: Option<String>,
    max_clicks: i64,
    active: bool,
    locked: bool,
    created: String,
    updated: Option<String>,
    clicks: i64,
    owner_name: Option<String>,
}

impl LinkRow {
    fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            code: row.get(1)?,
            url: row.get(2)?,
            owner: row.get(3)?,
            title: row.get(4)?,
            expires: row.get(5)?,
            max_clicks: row.get(6)?,
            active: row.get(7)?,
            locked: row.get(8)?,
            created: row.get(9)?,
            updated: row.get(10)?,
            clicks: row.get(11)?,
            owner_name: row.get(12)?,
        })
    }

    const SELECT: &str = "SELECT sl.id,sl.code,sl.url,sl.user_id,sl.title,sl.expires_at,sl.max_clicks,sl.active,sl.locked,sl.created_at,sl.updated_at,sl.clicks,u.username FROM short_links sl JOIN users u ON u.id=sl.user_id";

    fn lookup(db: &Connection, id: &str) -> anyhow::Result<Option<Self>> {
        Ok(db
            .query_row(
                &format!("{} WHERE sl.id=?1", Self::SELECT),
                [id],
                Self::read,
            )
            .optional()?)
    }
}

fn serialize_link(base: &str, link: &LinkRow) -> Value {
    json!({
        "id":link.id,"code":link.code,"url":link.url,"title":link.title,
        "shortUrl":format!("{base}/s/{}",encode(&link.code)),
        "clicks":link.clicks,"maxClicks":link.max_clicks,"active":link.active,"locked":link.locked,
        "expiresAt":link.expires,"createdAt":link.created,"updatedAt":link.updated.clone().unwrap_or_else(||link.created.clone()),
        "ownerId":link.owner,"ownerName":link.owner_name,
    })
}

fn short_code(length: usize) -> String {
    const ALPHABET: &[u8] = b"abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let mut bytes = vec![0u8; length];
    OsRng.fill_bytes(&mut bytes);
    bytes
        .into_iter()
        .map(|byte| char::from(ALPHABET[usize::from(byte) % ALPHABET.len()]))
        .collect()
}

enum Code {
    None,
    Valid(String),
    Invalid,
}

fn requested_code(value: &Value) -> Code {
    let code = value.as_str().unwrap_or_default().trim();
    if code.is_empty() {
        return Code::None;
    }
    if (3..=32).contains(&code.len())
        && code
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        Code::Valid(code.into())
    } else {
        Code::Invalid
    }
}

async fn list_links(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Query(query): Query<HashMap<String, String>>,
) -> HttpResult {
    let identity = auth::require_user(&req)?.clone();
    app.run(move |app, db| {
        let all = identity.admin && query.get("scope").map(String::as_str) != Some("mine");
        let base = app.site_url(db, &req)?;
        let (sql, values) = if all {
            (
                format!("{} ORDER BY sl.created_at DESC LIMIT 200", LinkRow::SELECT),
                Vec::<SqlValue>::new(),
            )
        } else {
            (
                format!(
                    "{} WHERE sl.user_id=?1 ORDER BY sl.created_at DESC LIMIT 100",
                    LinkRow::SELECT
                ),
                vec![SqlValue::Text(identity.id.clone())],
            )
        };
        let mut statement = db.prepare(&sql)?;
        let rows = statement
            .query_map(params_from_iter(values.iter()), LinkRow::read)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(json_body(json!({
            "links":rows.iter().map(|row|serialize_link(&base,row)).collect::<Vec<_>>(),
            "scope":if all {"all"} else {"mine"},
        })))
    })
    .await
}

fn create_link_response(
    app: &AppState,
    db: &Connection,
    req: &RequestInfo,
    owner: &str,
    body: &Value,
    headers: &HeaderMap,
) -> Result<Response, HttpError> {
    let target = clean_url(
        body.get("url")
            .or_else(|| body.get("target"))
            .and_then(Value::as_str)
            .unwrap_or_default(),
    )
    .ok_or_else(|| error(Status::BAD_REQUEST, "a valid http(s) URL is required"))?;
    let code = match body.get("code").map(requested_code).unwrap_or(Code::None) {
        Code::Invalid => {
            return Err(error(
                Status::BAD_REQUEST,
                "short code must be 3-32 letters, numbers, underscores, or dashes",
            ));
        }
        Code::None => None,
        Code::Valid(code) => Some(code),
    };
    let expiry = match expiry_input(body) {
        None => Expiry::None,
        Some(value) => expiry_value(value, "invalid expiration date")?,
    };
    if matches!(expiry, Expiry::Invalid) {
        return Err(error(Status::BAD_REQUEST, "invalid expiration date"));
    }
    let code = match code {
        Some(code) => {
            let exists: bool = db.query_row(
                "SELECT EXISTS(SELECT 1 FROM short_links WHERE code=?1)",
                [&code],
                |row| row.get(0),
            )?;
            if exists {
                return Err(error(Status::CONFLICT, "that short code is already in use"));
            }
            code
        }
        None => {
            let mut candidate = short_code(7);
            for _ in 0..8 {
                let exists: bool = db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM short_links WHERE code=?1)",
                    [&candidate],
                    |row| row.get(0),
                )?;
                if !exists {
                    break;
                }
                candidate = short_code(8);
            }
            candidate
        }
    };
    let id = security::random_id(8);
    let now = iso_now();
    let title = body
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .chars()
        .take(80)
        .collect::<String>();
    let title = (!title.is_empty()).then_some(title);
    let max_clicks = clamp_views(body.get("maxClicks"));
    let expires = match expiry {
        Expiry::At(value) => Some(value),
        _ => None,
    };
    db.execute(
        "INSERT INTO short_links (id,code,url,user_id,title,expires_at,max_clicks,active,locked,created_at,updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,1,0,?8,?8)",
        params![id, code, target, owner, title, expires, max_clicks, now],
    )?;
    let link = LinkRow::lookup(db, &id)?
        .ok_or_else(|| anyhow::anyhow!("short link disappeared after creation"))?;
    let base = app.site_url(db, req)?;
    let short_url = format!("{base}/s/{}", encode(&code));
    if truthy_header(header_str(headers, "x-zipline-no-json")) {
        return Ok(short_url.into_response());
    }
    Ok((
        Status::CREATED,
        Json(json!({
            "link":serialize_link(&base,&link),"url":short_url,"shortUrl":short_url,"code":code,
        })),
    )
        .into_response())
}

async fn create_link(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> HttpResult {
    let identity = auth::require_user(&req)?.clone();
    app.run(move |app, db| create_link_response(app, db, &req, &identity.id, &body, &headers))
        .await
}

async fn shorten(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> HttpResult {
    app.run(move |app, db| {
        let owner = match req.user.as_ref() {
            Some(user) => user.id.clone(),
            None => {
                let lockdown = setting(db, "lockdown")?.as_deref() == Some("1");
                let public = setting(db, "public_uploads")?.as_deref() == Some("1");
                if !public || lockdown {
                    return Err(error(Status::UNAUTHORIZED, "no authorization"));
                }
                let exists: bool = db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM users WHERE role='admin' AND status='active')",
                    [],
                    |row| row.get(0),
                )?;
                if !exists {
                    return Err(error(
                        Status::SERVICE_UNAVAILABLE,
                        "public uploads are enabled but no administrator exists",
                    ));
                }
                return Err(error(Status::FORBIDDEN, "short links require an account"));
            }
        };
        create_link_response(app, db, &req, &owner, &body, &headers)
    })
    .await
}

async fn update_link(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HttpResult {
    let identity = auth::require_user(&req)?.clone();
    app.run(move |app, db| {
        let Some(mut link) = LinkRow::lookup(db, &id)? else {
            return Err(error(Status::NOT_FOUND, "link not found"));
        };
        if link.owner != identity.id && !identity.admin {
            return Err(error(Status::NOT_FOUND, "link not found"));
        }
        let editable = [
            "title",
            "url",
            "code",
            "expiresAt",
            "deletesAt",
            "maxClicks",
        ];
        let edits = editable.iter().any(|key| body.get(*key).is_some());
        if link.locked && edits {
            return Err(error(
                Status::LOCKED,
                "this link is locked; unlock it before editing",
            ));
        }
        let mut columns: Vec<&str> = Vec::new();
        let mut values: Vec<SqlValue> = Vec::new();
        if let Some(value) = body.get("title") {
            let title = value.as_str().unwrap_or_default().trim();
            let title = title.chars().take(80).collect::<String>();
            columns.push("title");
            values.push(if title.is_empty() {
                SqlValue::Null
            } else {
                SqlValue::Text(title)
            });
        }
        if let Some(value) = body.get("url") {
            let target = clean_url(value.as_str().unwrap_or_default())
                .ok_or_else(|| error(Status::BAD_REQUEST, "a valid http(s) URL is required"))?;
            columns.push("url");
            values.push(SqlValue::Text(target));
        }
        if let Some(value) = body.get("code") {
            let code = match requested_code(value) {
                Code::Valid(code) => code,
                _ => {
                    return Err(error(
                        Status::BAD_REQUEST,
                        "short code must be 3-32 letters, numbers, underscores, or dashes",
                    ));
                }
            };
            let exists: bool = db.query_row(
                "SELECT EXISTS(SELECT 1 FROM short_links WHERE code=?1 AND id<>?2)",
                params![code, link.id],
                |row| row.get(0),
            )?;
            if exists {
                return Err(error(Status::CONFLICT, "that short code is already in use"));
            }
            columns.push("code");
            values.push(SqlValue::Text(code));
        }
        if body.get("expiresAt").is_some() || body.get("deletesAt").is_some() {
            let value = expiry_input(&body).unwrap_or(&Value::Null);
            match expiry_value(value, "invalid expiration date")? {
                Expiry::None => values.push(SqlValue::Null),
                Expiry::At(value) => values.push(SqlValue::Text(value)),
                Expiry::Invalid => {
                    return Err(error(Status::BAD_REQUEST, "invalid expiration date"));
                }
            }
            columns.push("expires_at");
        }
        if let Some(value) = body.get("maxClicks") {
            columns.push("max_clicks");
            values.push(SqlValue::Integer(clamp_views(Some(value))));
        }
        if let Some(value) = body.get("active") {
            columns.push("active");
            values.push(SqlValue::Integer(i64::from(truthy(Some(value)))));
        }
        if let Some(value) = body.get("locked") {
            columns.push("locked");
            values.push(SqlValue::Integer(i64::from(truthy(Some(value)))));
        }
        if !columns.is_empty() {
            columns.push("updated_at");
            values.push(SqlValue::Text(iso_now()));
            let sql = format!(
                "UPDATE short_links SET {} WHERE id=?",
                columns
                    .iter()
                    .map(|column| format!("{column}=?"))
                    .collect::<Vec<_>>()
                    .join(",")
            );
            values.push(SqlValue::Text(link.id.clone()));
            db.execute(&sql, params_from_iter(values.iter()))?;
        }
        link = LinkRow::lookup(db, &link.id)?
            .ok_or_else(|| anyhow::anyhow!("short link disappeared after update"))?;
        let base = app.site_url(db, &req)?;
        Ok(json_body(json!({"link":serialize_link(&base,&link)})))
    })
    .await
}

async fn delete_link(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(id): Path<String>,
) -> HttpResult {
    let identity = auth::require_user(&req)?.clone();
    app.run(move |_, db| {
        let Some(link) = LinkRow::lookup(db, &id)? else {
            return Err(error(Status::NOT_FOUND, "link not found"));
        };
        if link.owner != identity.id && !identity.admin {
            return Err(error(Status::NOT_FOUND, "link not found"));
        }
        db.execute("DELETE FROM short_links WHERE id=?1", [&link.id])?;
        Ok(json_body(json!({"ok":true})))
    })
    .await
}

struct ReportTarget {
    file: Option<FileRow>,
    short_link: Option<(String, String, String)>,
    target_url: Option<String>,
}

fn reportable(identity: &Identity, file: &FileRow) -> bool {
    if file
        .expires
        .as_deref()
        .and_then(parse_date)
        .is_some_and(|timestamp| timestamp <= now_ms())
    {
        return false;
    }
    !(file.quarantined && !identity.admin)
}

fn resolve_report_target(
    app: &AppState,
    db: &Connection,
    req: &RequestInfo,
    identity: &Identity,
    body: &Value,
) -> anyhow::Result<Option<ReportTarget>> {
    if let Some(file_id) = body.get("fileId").filter(|value| !value.is_null()) {
        let file_id = file_id
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| file_id.to_string());
        if let Some(file) = FileRow::lookup(db, &file_id)? {
            return Ok(reportable(identity, &file).then_some(ReportTarget {
                file: Some(file),
                short_link: None,
                target_url: None,
            }));
        }
    }
    if let Some(code) = body.get("shortCode").and_then(Value::as_str)
        && let Some(link) = db
            .query_row(
                "SELECT id,code,url FROM short_links WHERE code=?1",
                [code],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?
    {
        return Ok(Some(ReportTarget {
            file: None,
            short_link: Some(link),
            target_url: None,
        }));
    }
    let raw = body
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    if raw.is_empty() {
        return Ok(None);
    }
    let base = app.site_url(db, req)?;
    let url = url::Url::parse(raw).or_else(|_| {
        url::Url::parse(&format!("{}/", base.trim_end_matches('/'))).and_then(|base| base.join(raw))
    });
    let Ok(url) = url else {
        return Ok(None);
    };
    let parts: Vec<String> = url
        .path_segments()
        .map(|segments| {
            segments
                .filter(|segment| !segment.is_empty())
                .map(|segment| {
                    percent_encoding::percent_decode_str(segment)
                        .decode_utf8_lossy()
                        .into_owned()
                })
                .collect()
        })
        .unwrap_or_default();
    if parts.first().map(String::as_str) == Some("u") && parts.len() > 1 {
        let name = parts[1].clone();
        if let Some(file) = FileRow::lookup_by_name(db, &name)? {
            return Ok(reportable(identity, &file).then_some(ReportTarget {
                file: Some(file),
                short_link: None,
                target_url: None,
            }));
        }
        let stem = name.rsplit_once('.').map(|(stem, _)| stem).unwrap_or(&name);
        let mut statement = db.prepare(&format!(
            "{} WHERE f.name LIKE ? ORDER BY f.name LIMIT 100",
            FileRow::SELECT
        ))?;
        let rows = statement
            .query_map([format!("{name}.%")], FileRow::read)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if let Some(file) = rows.into_iter().find(|candidate| {
            candidate
                .name
                .rsplit_once('.')
                .map(|(candidate_stem, _)| candidate_stem)
                .unwrap_or(&candidate.name)
                == stem
        }) {
            return Ok(reportable(identity, &file).then_some(ReportTarget {
                file: Some(file),
                short_link: None,
                target_url: None,
            }));
        }
    }
    if parts.first().map(String::as_str) == Some("s")
        && parts.len() > 1
        && let Some(link) = db
            .query_row(
                "SELECT id,code,url FROM short_links WHERE code=?1",
                [&parts[1]],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?
    {
        return Ok(Some(ReportTarget {
            file: None,
            short_link: Some(link),
            target_url: None,
        }));
    }
    Ok(clean_url(url.as_str()).map(|target_url| ReportTarget {
        file: None,
        short_link: None,
        target_url: Some(target_url),
    }))
}

impl FileRow {
    fn lookup_by_name(db: &Connection, name: &str) -> anyhow::Result<Option<Self>> {
        Ok(db
            .query_row(
                &format!("{} {} WHERE f.name=?1 LIMIT 1", Self::SELECT, Self::JOINS),
                [name],
                Self::read,
            )
            .optional()?)
    }
}

async fn create_report(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Json(body): Json<Value>,
) -> HttpResult {
    let identity = auth::require_user(&req)?.clone();
    app.run(move |app, db| {
        let reason = body
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_owned();
        if !REPORT_REASONS.contains(&reason.as_str()) {
            return Err(error(
                Status::BAD_REQUEST,
                "a valid report reason is required",
            ));
        }
        let details = body
            .get("details")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .chars()
            .take(2000)
            .collect::<String>();
        let Some(target) = resolve_report_target(app, db, &req, &identity, &body)? else {
            return Err(error(
                Status::NOT_FOUND,
                "could not find the file or link to report",
            ));
        };
        let file_id = target.file.as_ref().map(|file| file.id.clone());
        let link_id = target.short_link.as_ref().map(|link| link.0.clone());
        let existing: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM reports WHERE reporter_id=?1 AND status IN ('open','reviewing')
             AND ((file_id IS NOT NULL AND file_id=?2) OR (short_link_id IS NOT NULL AND short_link_id=?3)))",
            params![identity.id, file_id, link_id],
            |row| row.get(0),
        )?;
        if existing {
            return Err(error(
                Status::CONFLICT,
                "you already have an open report for this target",
            ));
        }
        let id = security::random_id(10);
        let now = iso_now();
        db.execute(
            "INSERT INTO reports (id,reporter_id,file_id,short_link_id,target_url,reason,details,status,created_at,updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,'open',?8,?8)",
            params![id, identity.id, file_id, link_id, target.target_url, reason,
                (!details.is_empty()).then_some(details), now],
        )?;
        Ok((
            Status::CREATED,
            Json(json!({"report":{"id":id,"status":"open"}})),
        )
            .into_response())
    })
    .await
}

async fn list_reports(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
) -> HttpResult {
    let identity = auth::require_user(&req)?.clone();
    app.run(move |_, db| {
        let mut statement = db.prepare(
            "SELECT r.id,r.file_id,sl.id,r.target_url,f.original_name,f.name,sl.code,sl.url,r.reason,r.details,
                    r.status,r.resolution_note,r.created_at,r.updated_at
             FROM reports r LEFT JOIN files f ON f.id=r.file_id LEFT JOIN short_links sl ON sl.id=r.short_link_id
             WHERE r.reporter_id=?1 ORDER BY r.created_at DESC LIMIT 100",
        )?;
        let rows = statement.query_map([&identity.id], |row| {
            let file_id: Option<String> = row.get(1)?;
            let short_id: Option<String> = row.get(2)?;
            let target_url: Option<String> = row.get(3)?;
            let original: Option<String> = row.get(4)?;
            let name: Option<String> = row.get(5)?;
            let code: Option<String> = row.get(6)?;
            let url: Option<String> = row.get(7)?;
            let target = if let Some(id) = file_id {
                json!({"type":"file","name":original.or(name),"id":id})
            } else if let Some(id) = short_id {
                json!({"type":"link","code":code,"url":url,"id":id})
            } else {
                json!({"type":"url","url":target_url})
            };
            Ok(json!({
                "id":row.get::<_,String>(0)?,"target":target,"reason":row.get::<_,String>(8)?,
                "details":row.get::<_,Option<String>>(9)?,"status":row.get::<_,String>(10)?,
                "resolutionNote":row.get::<_,Option<String>>(11)?,"createdAt":row.get::<_,String>(12)?,
                "updatedAt":row.get::<_,String>(13)?,
            }))
        })?;
        let reports = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(json_body(json!({"reports":reports})))
    })
    .await
}
