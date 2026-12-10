use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::Write,
    net::{IpAddr, SocketAddr},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    extract::{ConnectInfo, DefaultBodyLimit, Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use ipnet::IpNet;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{Value, json};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::sync::Semaphore;

use crate::{auth, public, security};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub type HttpResult = std::result::Result<Response, HttpError>;

pub struct HttpError(StatusCode, String);

impl IntoResponse for HttpError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

impl<E: Into<anyhow::Error>> From<E> for HttpError {
    fn from(error: E) -> Self {
        eprintln!("Nimbus request failed: {:#}", error.into());
        Self(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal server error".into(),
        )
    }
}

pub fn error(status: StatusCode, reason: impl Into<String>) -> HttpError {
    HttpError(status, reason.into())
}

pub fn json_body(value: Value) -> Response {
    Json(value).into_response()
}

pub type App = Arc<AppState>;

pub struct AppState {
    pub data: PathBuf,
    pub port: u16,
    pub secret: String,
    pub started_at: String,
    pub public_url: String,
    pub secure_cookies: bool,
    pub max_upload: i64,
    pub quota: i64,
    pub file_limit: i64,
    pub chunk_size: i64,
    pub public_uploads: bool,
    pub frontend: crate::frontend::Frontend,
    trusted_proxies: Vec<IpNet>,
    local_cloudflare_hops: Vec<IpNet>,
    pub upload_slots: Semaphore,
    pub media_slots: Semaphore,
    pub logger: Arc<crate::ops::logging::Logger>,
    pub partial_uploads: Arc<Mutex<std::collections::HashSet<String>>>,
    pub passkeys: crate::passkeys::Challenges,
    workers: Semaphore,
    db_pool: Mutex<Vec<Connection>>,
    attempts: Mutex<HashMap<String, (Instant, u32)>>,
}

impl AppState {
    pub async fn run<T: Send + 'static>(
        self: &Arc<Self>,
        work: impl FnOnce(&Self, &mut Connection) -> std::result::Result<T, HttpError> + Send + 'static,
    ) -> std::result::Result<T, HttpError> {
        let permit = self.workers.acquire().await?;
        let app = self.clone();
        let result = tokio::task::spawn_blocking(move || {
            let mut db = match app.db_pool.lock().unwrap().pop() {
                Some(conn) => conn,
                None => open(&app.data)?,
            };
            let out = work(&app, &mut db);
            if db.is_autocommit() {
                app.db_pool.lock().unwrap().push(db);
            }
            out
        })
        .await;
        drop(permit);
        result?
    }

    pub fn reserve(&self, keys: &[(&str, u32)]) -> bool {
        let mut attempts = self.attempts.lock().unwrap();
        let now = Instant::now();
        let window = Duration::from_secs(900);
        attempts.retain(|_, (last, _)| now.duration_since(*last) < window);
        if attempts.len() >= 32_768 {
            // Evict oldest entries instead of failing closed for unrelated users.
            let mut entries: Vec<(String, Instant)> = attempts
                .iter()
                .map(|(k, (ts, _))| (k.clone(), *ts))
                .collect();
            entries.sort_by_key(|(_, ts)| *ts);
            for (oldest, _) in entries.into_iter().take(4_096) {
                attempts.remove(&oldest);
            }
        }
        if keys
            .iter()
            .any(|(key, limit)| attempts.get(*key).is_some_and(|(_, count)| count >= limit))
        {
            return false;
        }
        for (key, _) in keys {
            attempts.entry((*key).into()).or_insert((now, 0)).1 += 1;
        }
        true
    }

    pub fn prune_attempts(&self) {
        let mut attempts = self.attempts.lock().unwrap();
        let now = Instant::now();
        attempts.retain(|_, (last, _)| now.duration_since(*last) < Duration::from_secs(900));
    }

    pub fn return_attempts(&self, keys: &[(&str, u32)]) {
        let mut attempts = self.attempts.lock().unwrap();
        for (key, _) in keys {
            if let Some((_, count)) = attempts.get_mut(*key) {
                *count = count.saturating_sub(1);
                if *count == 0 {
                    attempts.remove(*key);
                }
            }
        }
    }

    fn trusted(&self, ip: IpAddr) -> bool {
        self.trusted_proxies.iter().any(|net| net.contains(&ip))
    }

    pub fn site_url(&self, db: &Connection, req: &RequestInfo) -> Result<String> {
        if self.public_url.is_empty() {
            Ok(setting(db, "site_url")?
                .filter(|url| !url.is_empty())
                .unwrap_or_else(|| {
                    format!(
                        "{}://{}",
                        if req.https { "https" } else { "http" },
                        req.host
                    )
                }))
        } else {
            Ok(self.public_url.clone())
        }
    }
}

#[derive(Clone)]
pub struct RequestInfo {
    pub ip: IpAddr,
    pub host: String,
    pub https: bool,
    pub agent: String,
    pub user: Option<auth::Identity>,
    pub cookie: Option<String>,
}

impl RequestInfo {
    pub fn is_admin(&self) -> bool {
        self.user.as_ref().is_some_and(|user| user.admin)
    }
}

pub async fn serve(data_dir: PathBuf, host: String, port: u16) -> Result<()> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&data_dir)?;
    let data = data_dir.canonicalize()?;
    for directory in [
        "uploads",
        "thumbnails",
        "frames",
        "avatars",
        "partials",
        "backups",
        "tmp",
        "caddy",
        "logs",
    ] {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(data.join(directory))?;
    }
    let db_path = data.join("nimbus.db");
    if !db_path.try_exists()? {
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&db_path)
        {
            Ok(_) => {}
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(err) => return Err(err.into()),
        }
    }
    let mut db = open(&data)?;
    db.pragma_update(None, "journal_mode", "WAL")?;
    db.execute_batch(include_str!("schema.sql"))?;
    crate::database::ensure_upload_schema(&mut db)?;
    crate::vaults::init(&db)?;
    db.execute_batch("
        CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_public_upload_token ON folders(public_upload_token);
        CREATE INDEX IF NOT EXISTS idx_files_quarantined ON files(quarantined, quarantined_at DESC);
        CREATE INDEX IF NOT EXISTS idx_files_folder_drop ON files(folder_id, folder_drop);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_lower ON users(lower(username));
    ")?;
    let secret = instance_secret(&data, setup_required(&db)?)?;
    drop(db);
    let logger = crate::ops::logging::Logger::new(data.join("logs"));

    let trusted_proxies = std::env::var("NIMBUS_TRUSTED_PROXIES").unwrap_or_default();
    let mut trusted_proxies = trusted_proxies
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(parse_net)
        .collect::<Result<Vec<_>>>()?;
    trusted_proxies.extend(["127.0.0.0/8".parse::<IpNet>()?, "::1/128".parse::<IpNet>()?]);
    let cloudflare_hops = include_str!("cloudflare-cidrs.txt")
        .split_whitespace()
        .map(str::parse)
        .collect::<std::result::Result<Vec<IpNet>, _>>()?;
    let local_cloudflare_hops = if env_bool("NIMBUS_TRUST_CLOUDFLARE") {
        trusted_proxies.extend(cloudflare_hops);
        Vec::new()
    } else {
        cloudflare_hops
    };
    let state = Arc::new(AppState {
        data,
        port,
        secret,
        started_at: iso_now(),
        public_url: std::env::var("PUBLIC_URL")
            .unwrap_or_default()
            .trim_end_matches('/')
            .into(),
        secure_cookies: env_bool("NIMBUS_SECURE_COOKIES"),
        max_upload: env_number("NIMBUS_MAX_UPLOAD_BYTES", 100 * 1024 * 1024),
        quota: env_number("NIMBUS_STORAGE_QUOTA_BYTES", 10 * 1024 * 1024 * 1024),
        file_limit: env_number("NIMBUS_DEFAULT_FILE_LIMIT", 500),
        chunk_size: env_number("NIMBUS_CHUNK_SIZE_BYTES", 4 * 1024 * 1024),
        public_uploads: env_bool("NIMBUS_PUBLIC_UPLOADS"),
        frontend: crate::frontend::Frontend::new(
            std::env::var_os("NIMBUS_DIST_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("dist")),
        ),
        trusted_proxies,
        local_cloudflare_hops,
        passkeys: Default::default(),
        upload_slots: Semaphore::new(8),
        media_slots: Semaphore::new(2),
        logger,
        partial_uploads: Default::default(),
        workers: Semaphore::new(16),
        db_pool: Mutex::new(Vec::with_capacity(16)),
        attempts: Mutex::default(),
    });
    tokio::spawn(crate::upload::prune_partials(state.clone()));
    tokio::spawn(crate::ops::jobs::run(state.clone()));
    tokio::spawn(crate::ops::backups::scheduler(state.clone()));
    tokio::spawn(crate::ops::caddy::ensure_on_boot(state.clone()));
    let app = Router::new()
        .route("/api/health", get(|State(app): State<App>| async move {
            app.run(|_, db| Ok(json_body(json!({ "ok": true, "version": VERSION, "setupRequired": setup_required(db)? })))).await
        }))
        .route("/api/version", get(|| async { json_body(json!({ "version": VERSION })) }))
        .merge(auth::routes())
        .merge(public::routes())
        .merge(crate::upload::routes())
        .merge(crate::folders::routes())
        .merge(crate::api::routes())
        .merge(crate::profile::routes())
        .merge(crate::vaults::routes())
        .merge(crate::admin::routes())
        .merge(crate::ops::backups::routes())
        .merge(crate::ops::caddy::routes())
        .merge(crate::ops::updater::routes())
        .fallback(public::fallback)
        .with_state(state.clone())
        .layer(DefaultBodyLimit::max(1024 * 1024))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            crate::admin::audit_middleware,
        ))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            crate::ops::logging::middleware,
        ))
        .layer(middleware::from_fn_with_state(state.clone(), policy))
        .layer(middleware::from_fn(security_headers));
    let listener = tokio::net::TcpListener::bind((host.as_str(), port)).await?;
    eprintln!(
        "Nimbus Rust service listening on {}",
        listener.local_addr()?
    );
    eprintln!("Nimbus frontend source: {}", state.frontend.source());
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}

pub fn open(data: &Path) -> Result<Connection> {
    let connection =
        Connection::open_with_flags(data.join("nimbus.db"), OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    connection.busy_timeout(Duration::from_secs(5))?;
    connection.pragma_update(None, "foreign_keys", "ON")?;
    connection.pragma_update(None, "synchronous", "NORMAL")?;
    connection.pragma_update(None, "temp_store", "MEMORY")?;
    connection.pragma_update(None, "mmap_size", 268_435_456_i64)?;
    connection.pragma_update(None, "cache_size", -16_000_i64)?;
    Ok(connection)
}

pub(crate) fn instance_secret(data: &Path, empty: bool) -> Result<String> {
    if let Some(secret) = std::env::var("NIMBUS_SECRET")
        .ok()
        .filter(|secret| !secret.is_empty())
    {
        return Ok(secret);
    }
    let path = data.join(".nimbus-secret");
    match fs::read_to_string(&path) {
        Ok(secret) => {
            ensure!(!secret.trim().is_empty(), ".nimbus-secret is empty");
            Ok(secret.trim().into())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound && empty => {
            let secret = security::random_id(32);
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(path)?
                .write_all(secret.as_bytes())?;
            Ok(secret)
        }
        Err(err) => Err(err).context("load the original NIMBUS_SECRET or .nimbus-secret"),
    }
}

fn env_bool(key: &str) -> bool {
    matches!(
        std::env::var(key)
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str(),
        "1" | "true" | "yes" | "on"
    )
}

fn env_number(key: &str, fallback: i64) -> i64 {
    std::env::var(key)
        .ok()
        .and_then(|value| value.parse::<i64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(fallback)
}

fn parse_net(value: &str) -> Result<IpNet> {
    Ok(if value.contains('/') {
        value.parse()?
    } else {
        IpNet::from(value.parse::<IpAddr>()?)
    })
}

pub fn now_ms() -> i64 {
    (OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

pub fn iso_at(timestamp: i64) -> String {
    let time =
        OffsetDateTime::from_unix_timestamp_nanos(i128::from(timestamp) * 1_000_000).unwrap();
    let base = time.format(&Rfc3339).unwrap();
    let fraction = format!(".{:03}Z", timestamp.rem_euclid(1000));
    format!("{}{}", &base[..19], fraction)
}

pub fn iso_now() -> String {
    iso_at(now_ms())
}

pub fn parse_date(value: &str) -> Option<i64> {
    let time = OffsetDateTime::parse(value, &Rfc3339).ok()?;
    Some((time.unix_timestamp_nanos() / 1_000_000) as i64)
}

pub fn setup_required(db: &Connection) -> Result<bool> {
    Ok(
        db.query_row("SELECT NOT EXISTS(SELECT 1 FROM users)", [], |row| {
            row.get(0)
        })?,
    )
}

pub fn setting(db: &Connection, key: &str) -> Result<Option<String>> {
    Ok(db
        .query_row("SELECT value FROM settings WHERE key = ?1", [key], |row| {
            row.get(0)
        })
        .optional()?)
}

pub fn number_setting(db: &Connection, key: &str, default: i64) -> Result<i64> {
    Ok(setting(db, key)?
        .and_then(|value| value.parse().ok())
        .unwrap_or(default))
}

pub fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> &'a str {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
}

pub fn cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    let mut matches = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|header| header.split(';'))
        .filter_map(|part| part.trim().split_once('='))
        .filter(|(key, _)| *key == name)
        .map(|(_, value)| value);
    let first = matches.next()?;
    // Reject duplicate cookies of the same name to prevent cookie-tossing / session fixation.
    if matches.next().is_some() {
        return None;
    }
    Some(
        percent_encoding::percent_decode_str(first)
            .decode_utf8_lossy()
            .into_owned(),
    )
}

pub fn set_cookie(
    response: &mut Response,
    name: &str,
    value: &str,
    max_age: i64,
    secure: bool,
) -> Result<()> {
    let secure = if secure { "; Secure" } else { "" };
    response.headers_mut().append(
        header::SET_COOKIE,
        HeaderValue::from_str(&format!(
            "{name}={value}; Path=/; Max-Age={max_age}; HttpOnly; SameSite=Lax{secure}"
        ))?,
    );
    Ok(())
}

async fn policy(
    State(app): State<App>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    mut request: Request,
    next: Next,
) -> HttpResult {
    let ip = {
        let forwarded = header_str(request.headers(), "x-forwarded-for");
        let mut ip = peer.ip().to_canonical();
        let mut hops = forwarded
            .rsplit(',')
            .map(str::trim)
            .filter(|hop| !hop.is_empty())
            .peekable();
        if ip.is_loopback() {
            while hops.peek().is_some_and(|hop| {
                hop.parse::<IpAddr>().ok().is_some_and(|addr| {
                    app.local_cloudflare_hops
                        .iter()
                        .any(|net| net.contains(&addr.to_canonical()))
                })
            }) {
                hops.next();
            }
        }
        for hop in hops {
            if !app.trusted(ip) {
                break;
            }
            let Ok(next) = hop.parse::<IpAddr>() else {
                break;
            };
            ip = next.to_canonical();
        }
        ip
    };
    let https = app.trusted(peer.ip().to_canonical())
        && header_str(request.headers(), "x-forwarded-proto")
            .split(',')
            .next()
            == Some("https");
    let host = header_str(request.headers(), "host").to_owned();
    let headers = request.headers().clone();
    let (ban, identity) = app
        .run(move |_, db| {
            let ban = crate::admin::find_active_ban(db, &ip.to_string())?;
            Ok((ban, auth::identity(db, &headers)?))
        })
        .await?;
    let path = request.uri().path();
    let api = path.starts_with("/api/");
    if let Some((ban_id, _target)) = &ban {
        app.logger.warn(
            "security",
            "blocked request from banned IP",
            json!({ "ip": ip.to_string(), "path": path, "method": request.method().as_str(), "banId": ban_id }),
        );
    }
    if ban.is_some() {
        return if api {
            Err(error(
                StatusCode::FORBIDDEN,
                "your IP address has been banned from this instance",
            ))
        } else {
            let site = app
                .run(|_, db| Ok(setting(db, "site_name")?.unwrap_or_else(|| "Nimbus".into())))
                .await?;
            let site = site
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;")
                .replace('"', "&quot;")
                .replace('\'', "&#39;");
            let page = format!(
                "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Access denied · {site}</title>\n<style>body{{margin:0;min-height:100dvh;background:#101014;color:#f2f2f4;font-family:ui-sans-serif,system-ui;display:grid;place-items:center;padding:24px}}main{{max-width:420px;text-align:center}}b{{color:#e9a24b}}p{{color:#9da2ad;line-height:1.6;font-size:14px}}</style>\n</head><body><main><h1>Access denied</h1><p>Your IP address has been banned from this instance.</p><p><b>{site}</b></p></main></body></html>"
            );
            Ok((
                StatusCode::FORBIDDEN,
                [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
                page,
            )
                .into_response())
        };
    }
    let session_cookie = cookie(request.headers(), "nimbus_session");
    if api
        && !matches!(
            *request.method(),
            Method::GET | Method::HEAD | Method::OPTIONS
        )
    {
        let fetch_site = header_str(request.headers(), "sec-fetch-site");
        let origin = header_str(request.headers(), "origin");
        let configured_host = url::Url::parse(&app.public_url)
            .ok()
            .map(|url| url[url::Position::BeforeHost..url::Position::AfterPort].to_owned());
        let approved_origin = url::Url::parse(origin).ok().is_some_and(|url| {
            let authority = &url[url::Position::BeforeHost..url::Position::AfterPort];
            matches!(url.scheme(), "http" | "https")
                && (authority == host || Some(authority) == configured_host.as_deref())
        });
        if (!fetch_site.is_empty() && !matches!(fetch_site, "same-origin" | "none"))
            || (!origin.is_empty() && !approved_origin)
        {
            return Err(error(StatusCode::FORBIDDEN, "cross-site request blocked"));
        }
    }
    if api
        && identity.as_ref().is_some_and(|user| user.must_change)
        && !matches!(
            path,
            "/api/auth/password" | "/api/auth/me" | "/api/auth/logout" | "/api/bootstrap"
        )
        && !path.starts_with("/api/public/")
    {
        return Err(error(
            StatusCode::PRECONDITION_REQUIRED,
            "you must change your password before continuing",
        ));
    }
    let authenticated = identity.is_some();
    let agent = header_str(request.headers(), "user-agent")
        .chars()
        .take(300)
        .collect();
    request.extensions_mut().insert(RequestInfo {
        ip,
        host,
        https,
        agent,
        user: identity,
        cookie: session_cookie,
    });
    let mut response = next.run(request).await;
    if api && authenticated {
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    if https {
        response.headers_mut().insert(
            header::STRICT_TRANSPORT_SECURITY,
            HeaderValue::from_static("max-age=31536000; includeSubDomains"),
        );
    }
    Ok(response)
}

pub async fn security_headers(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    for (name, value) in [
        ("x-content-type-options", "nosniff"),
        ("x-robots-tag", "noindex, nofollow, noarchive, nosnippet"),
        ("referrer-policy", "strict-origin-when-cross-origin"),
        ("x-frame-options", "SAMEORIGIN"),
        (
            "permissions-policy",
            "camera=(), microphone=(), geolocation=()",
        ),
    ] {
        response
            .headers_mut()
            .insert(name, HeaderValue::from_static(value));
    }
    response.headers_mut().entry(header::CONTENT_SECURITY_POLICY).or_insert(HeaderValue::from_static(
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self'; font-src 'self'; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'; form-action 'self'"
    ));
    response
}
