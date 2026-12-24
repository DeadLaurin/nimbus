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
use tower_http::services::ServeFile;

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

const NIMBUS_LOGO_SVG: &str = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 64 64\" aria-hidden=\"true\"><rect width=\"64\" height=\"64\" rx=\"15\" fill=\"#D45A54\"/><g transform=\"translate(14 14) scale(1.5)\" fill=\"none\" stroke=\"#1A0808\" stroke-width=\"2.1\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M12 13v8\"/><path d=\"M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242\"/><path d=\"m8 17 4-4 4 4\"/></g></svg>";

const NIMBUS_PAGE_CSS: &str = ":root{color-scheme:dark;--bg:#070C09;--fg:#F2EDE3;--card:#101712;--muted:#9AA69A;--line:#29362D;--input:#0A110C;--primary:#D45A54;--primary-fg:#1A0808;--danger:#D9655F}*{box-sizing:border-box}body{margin:0;min-height:100dvh;background:var(--bg);color:var(--fg);font-family:\"Geist\",ui-sans-serif,system-ui,-apple-system,\"Segoe UI\",sans-serif;font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased}.bar{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 18px;border-bottom:1px solid color-mix(in oklch,var(--line) 65%,transparent);background:color-mix(in oklch,var(--bg) 84%,transparent);backdrop-filter:blur(18px);position:sticky;top:0;z-index:10}.brand{display:flex;align-items:center;gap:10px;min-width:0;font-weight:650;letter-spacing:-.025em;color:inherit;text-decoration:none;border-radius:10px}.brand svg{width:30px;height:30px;flex:none;border-radius:8px}.brand-name{display:block;max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px}.brand-sub{display:block;margin-top:1px;color:var(--muted);font-size:9px;font-weight:700;letter-spacing:0}.actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;border:1px solid var(--line);border-radius:10px;background:color-mix(in oklch,var(--card) 86%,transparent);color:var(--fg);padding:8px 13px;font-size:12.5px;font-weight:600;text-decoration:none;cursor:pointer;transition:border-color .15s ease,background .15s ease,transform .15s ease}.btn:hover{border-color:color-mix(in oklch,var(--primary) 55%,var(--line));background:color-mix(in oklch,var(--card) 100%,transparent)}.btn.primary{background:var(--primary);border-color:var(--primary);color:var(--primary-fg);font-weight:700}.btn.primary:hover{filter:brightness(1.04)}.wrap{width:min(1200px,100%);margin:0 auto;padding:28px 18px 72px}.folder-head{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-bottom:22px;padding-bottom:18px;border-bottom:1px solid color-mix(in oklch,var(--line) 55%,transparent)}.folder-title{display:flex;align-items:center;gap:12px;min-width:0}.folder-dot{width:14px;height:14px;border-radius:999px;flex:none;box-shadow:0 0 0 4px color-mix(in oklch,var(--line) 45%,transparent)}.folder-head h1{margin:0;font-size:clamp(22px,3vw,30px);font-weight:700;letter-spacing:-.03em;line-height:1.15;overflow-wrap:anywhere}.folder-meta{margin:6px 0 0;color:var(--muted);font-size:13px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}.pill{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:999px;border:1px solid color-mix(in oklch,var(--line) 75%,transparent);background:color-mix(in oklch,var(--card) 80%,transparent);color:var(--muted);font-size:11.5px;font-weight:550}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:14px}.tile{display:flex;flex-direction:column;border:1px solid color-mix(in oklch,var(--line) 72%,transparent);border-radius:14px;background:color-mix(in oklch,var(--card) 82%,transparent);overflow:hidden;text-decoration:none;color:inherit;transition:border-color .16s ease,transform .16s ease,box-shadow .16s ease}.tile:hover{border-color:color-mix(in oklch,var(--primary) 55%,var(--line));transform:translateY(-2px);box-shadow:0 16px 40px rgba(0,0,0,.35)}.thumb{position:relative;aspect-ratio:4/3;background:#050A07;overflow:hidden;display:grid;place-items:center}.thumb img{width:100%;height:100%;object-fit:cover;display:block;transition:transform .25s ease}.tile:hover .thumb img{transform:scale(1.03)}.thumb-badge{display:inline-flex;align-items:center;gap:6px;padding:6px 11px;border-radius:999px;border:1px solid color-mix(in oklch,var(--line) 80%,transparent);background:color-mix(in oklch,var(--card) 90%,transparent);color:var(--muted);font-size:11px;font-weight:700;letter-spacing:0}.tile-meta{padding:11px 12px 12px;display:flex;flex-direction:column;gap:4px;border-top:1px solid color-mix(in oklch,var(--line) 42%,transparent)}.tile-name{font-size:13px;font-weight:600;color:var(--fg);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.tile-sub{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;color:var(--muted)}.empty{border:1px dashed color-mix(in oklch,var(--line) 80%,transparent);border-radius:18px;background:color-mix(in oklch,var(--card) 55%,transparent);padding:56px 24px;text-align:center;color:var(--muted)}.empty strong{display:block;color:var(--fg);font-size:16px;margin-bottom:6px}.center-wrap{min-height:100dvh;display:grid;place-items:center;padding:24px}.card{width:min(420px,100%);border:1px solid color-mix(in oklch,var(--line) 75%,transparent);border-radius:18px;background:color-mix(in oklch,var(--card) 86%,transparent);padding:26px;box-shadow:0 28px 80px rgba(0,0,0,.38)}.card-brand{display:flex;align-items:center;gap:10px;margin-bottom:18px}.card-brand svg{width:32px;height:32px;border-radius:8px;flex:none}.card h1{margin:0 0 8px;font-size:20px;font-weight:700;letter-spacing:-.025em}.card p{margin:0 0 16px;color:var(--muted);font-size:13.5px;line-height:1.55}.alert{margin:0 0 14px;padding:10px 12px;border-radius:10px;border:1px solid color-mix(in oklch,var(--danger) 50%,transparent);background:color-mix(in oklch,var(--danger) 14%,transparent);color:oklch(0.92 0.05 25);font-size:12.5px}.field{display:flex;flex-direction:column;gap:6px;margin-bottom:14px}.field span{font-size:12px;font-weight:600;color:var(--muted)}.field input{width:100%;border:1px solid var(--line);border-radius:10px;background:var(--input);color:var(--fg);padding:10px 12px;font-size:14px;outline:none}.field input:focus{border-color:var(--primary);box-shadow:0 0 0 3px color-mix(in oklch,var(--primary) 22%,transparent)}.full{width:100%}@media (max-width:540px){.bar{padding:10px 14px}.wrap{padding:20px 14px 56px}.grid{grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px}}";

fn safe_hex_color(value: &str) -> &str {
    let bytes = value.as_bytes();
    if matches!(bytes.len(), 4 | 7 | 9)
        && bytes[0] == b'#'
        && bytes[1..].iter().all(|b| b.is_ascii_hexdigit())
    {
        value
    } else {
        "#D45A54"
    }
}

fn file_kind_label(mime: &str, name: &str) -> &'static str {
    if mime.starts_with("image/") {
        "Image"
    } else if mime.starts_with("video/") {
        "Video"
    } else if mime.starts_with("audio/") {
        "Audio"
    } else if mime == "application/pdf" || name.to_ascii_lowercase().ends_with(".pdf") {
        "PDF"
    } else if mime.starts_with("text/") {
        "Text"
    } else {
        "File"
    }
}

// Authorize only the bundled animations, never scripts from uploaded files.
fn effects(db: &Connection) -> anyhow::Result<(String, String)> {
    let mut html = String::new();
    let mut scripts = Vec::new();
    if setting(db, "snowfall")?.as_deref() == Some("1") {
        let intensity = number_setting(db, "snowfall_intensity", 100)?.clamp(5, 800);
        html.push_str(&format!(
            r#"<nimbus-snow data-intensity="{intensity}"></nimbus-snow>"#
        ));
        scripts.push("/snow.js?v=2");
    }
    if setting(db, "dune")?.as_deref() == Some("1") {
        let intensity = number_setting(db, "dune_intensity", 100)?.clamp(5, 800);
        html.push_str(&format!(
            r#"<nimbus-dune data-intensity="{intensity}"></nimbus-dune>"#
        ));
        scripts.push("/dune.js?v=1");
    }
    if setting(db, "fireworks")?.as_deref() == Some("1") {
        html.push_str(r#"<nimbus-fireworks></nimbus-fireworks>"#);
        scripts.push("/fireworks.js?v=1");
    }
    if scripts.is_empty() {
        return Ok((String::new(), String::new()));
    }
    let nonce = security::random_id(18);
    let tags = scripts
        .iter()
        .map(|src| format!(r#"<script nonce="{nonce}" src="{src}" defer></script>"#))
        .collect::<String>();
    Ok((
        format!("{html}{tags}"),
        format!(" script-src 'nonce-{nonce}';"),
    ))
}

fn page(db: &Connection, title: &str, body: &str) -> anyhow::Result<Response> {
    let (effect, policy) = effects(db)?;
    let mut response = Html(format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"robots\" content=\"noindex,nofollow,noarchive\"><meta name=\"theme-color\" content=\"#0B080F\"><title>{}</title><style>{NIMBUS_PAGE_CSS}</style></head><body>{body}{effect}</body></html>",
        escape(title),
    ))
    .into_response();
    tag(
        &mut response,
        "content-security-policy",
        &format!(
            "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self';{policy}"
        ),
    )?;
    Ok(response)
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

fn gate(db: &Connection, file: &File, bad_password: bool) -> anyhow::Result<Response> {
    let message = if bad_password {
        "<div class=\"alert\">That password does not match.</div>"
    } else {
        ""
    };
    let mut response = page(
        db,
        "Protected file",
        &format!(
            "<div class=\"center-wrap\"><main class=\"card\"><div class=\"card-brand\">{NIMBUS_LOGO_SVG}<div><span class=\"brand-name\">Nimbus</span><span class=\"brand-sub\">Protected file</span></div></div><h1>Protected file</h1><p>Enter the password to unlock <strong>{}</strong>.</p>{message}<form action=\"{}/unlock\" method=\"post\"><label class=\"field\"><span>Password</span><input type=\"password\" name=\"password\" autocomplete=\"current-password\" autofocus required></label><button class=\"btn primary full\" type=\"submit\">Unlock</button></form></main></div>",
            escape(file.label()),
            file.raw_url(),
        ),
    )?;
    *response.status_mut() = Status::UNAUTHORIZED;
    no_cache(&mut response);
    Ok(response)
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
            return Ok(gate(db, &file, true)?);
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
            } else {gate(db,&file,false)?}));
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

fn format_bytes(bytes: i64) -> String {
    let b = bytes.max(0) as f64;
    if b < 1024.0 {
        return format!("{} B", bytes.max(0));
    }
    let units = ["KB", "MB", "GB", "TB"];
    let mut val = b / 1024.0;
    let mut idx = 0;
    while val >= 1024.0 && idx + 1 < units.len() {
        val /= 1024.0;
        idx += 1;
    }
    format!("{val:.1} {}", units[idx])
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
        let escape_no_email=|s: &str| escape(s).replace('@', "&#64;");
        let title=escape_no_email(file.label());
        let site_name=escape(&setting(db, "site_name")?.filter(|s|!s.is_empty()).unwrap_or_else(||"Nimbus".into()));
        let thumb=if file.thumbnail.is_some() {format!("/t/{}",encode(&file.name))} else {raw.clone()};
        let base=escape(&app.site_url(db,&req)?);
        let is_pdf=file.mime=="application/pdf";
        let og_type=if file.mime.starts_with("image/")&&file.mime!="image/svg+xml" {"image"} else {"website"};
        let ext_label=std::path::Path::new(&file.name)
            .extension()
            .and_then(|s|s.to_str())
            .filter(|s|!s.is_empty())
            .unwrap_or("FILE")
            .to_uppercase();
        let media=if file.mime.starts_with("image/")&&file.mime!="image/svg+xml" {format!("<img src=\"{raw}\" alt=\"{title}\">")}
            else if file.mime.starts_with("video/") {format!("<video src=\"{raw}\" controls playsinline></video>")}
            else if file.mime.starts_with("audio/") {format!("<audio src=\"{raw}\" controls></audio>")}
            else {format!("<div class=\"document\"><span>{}</span><p>{title}</p></div>",escape(&ext_label))};
        let views_str=if file.views>0 {format!(" · {} views",file.views)} else {String::new()};
        let size_str=format_bytes(file.size);
        let caption=file.caption.as_deref().map(str::trim).filter(|s|!s.is_empty());
        let note=caption.map(|c|format!("<p class=\"note\">{}</p>",escape_no_email(c))).unwrap_or_default();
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
        let extra_frame_css=frame_css.as_deref().map(|c|format!(".framed{{{c}}}")).unwrap_or_default();
        let extra_page_css=page_css.map(|c|format!("body{{{c}}}")).unwrap_or_default();
        let fig_class=if frame_css.is_some() {" class=\"framed\""} else {""};
        let main_body=if is_pdf {
            format!(
                "<div class=\"pdf\"><div class=\"pdf-bar\"><span class=\"pdf-chip\">PDF</span><div class=\"pdf-title\"><strong>{title}</strong><span>{size_str}{views_str}</span></div><div class=\"pdf-actions\"><a class=\"btn\" href=\"{raw}\" target=\"_blank\" rel=\"noreferrer\">Open in new tab</a><a class=\"btn primary\" href=\"{raw}\" download>Download</a></div></div><div class=\"pdf-stage\"><iframe src=\"{raw}#toolbar=1&amp;navpanes=0&amp;view=FitH\" title=\"{title}\" loading=\"lazy\"></iframe></div><div class=\"pdf-foot\"><span>Embedded PDF viewer</span><span>Scroll, zoom, and print from the viewer toolbar.</span></div></div>{note}"
            )
        } else {
            format!(
                "<figure{fig_class}>{media}<figcaption><strong>{title}</strong><span>{size_str}{views_str}</span></figcaption></figure>{note}"
            )
        };
        let (effect, policy) = effects(db)?;
        let mut response=Html(format!(
            "<!doctype html>\n<html lang=\"en\"><head><!--email_off--><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"robots\" content=\"noindex,nofollow,noarchive\"><title>{title} · {site_name}</title><meta property=\"og:title\" content=\"{title}\"><meta property=\"og:type\" content=\"{og_type}\"><meta property=\"og:image\" content=\"{base}{thumb}\"><meta property=\"og:url\" content=\"{base}/p/{}\"><meta name=\"theme-color\" content=\"#0B080F\"><style>:root{{color-scheme:dark;--bg:#070C09;--fg:#F2EDE3;--card:#101712;--muted:#9AA69A;--line:#29362D;--primary:#D45A54;--primary-fg:#1A0808}}*{{box-sizing:border-box}}body{{margin:0;min-height:100dvh;background:radial-gradient(800px 520px at 78% -10%,color-mix(in oklch,var(--primary) 16%,transparent),transparent 65%),var(--bg);color:var(--fg);font-family:\"Geist\",ui-sans-serif,system-ui,-apple-system,\"Segoe UI\",sans-serif;font-size:14px;line-height:1.5}}.bar{{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 14px;border-bottom:1px solid color-mix(in oklch,var(--line) 65%,transparent);background:color-mix(in oklch,var(--bg) 86%,transparent);backdrop-filter:blur(18px);position:sticky;top:0;z-index:2}}.brand{{display:flex;align-items:center;gap:10px;min-width:0;font-weight:650;letter-spacing:-.025em;color:inherit;text-decoration:none;border-radius:10px}}.brand svg{{width:30px;height:30px;flex:none;border-radius:8px}}.brand-name{{max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}}.brand-sub{{display:block;margin-top:1px;color:var(--muted);font-size:9px;font-weight:700;letter-spacing:0}}.actions{{display:flex;gap:7px;flex-wrap:wrap}}.btn{{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);border-radius:8px;background:color-mix(in oklch,var(--card) 84%,transparent);color:var(--fg);padding:7px 10px;font-size:12px;font-weight:550;text-decoration:none}}.btn.primary{{background:var(--primary);border-color:var(--primary);color:var(--primary-fg);font-weight:700}}main{{width:min(1080px,100%);margin:0 auto;padding:22px 16px 60px}}figure{{margin:0;border:1px solid color-mix(in oklch,var(--line) 70%,transparent);border-radius:18px;background:color-mix(in oklch,var(--card) 78%,transparent);overflow:hidden;box-shadow:0 28px 80px rgba(0,0,0,.32)}}img,video{{display:block;width:100%;max-height:76dvh;object-fit:contain;background:#050A07}}audio{{width:calc(100% - 32px);margin:32px 16px}}.document{{display:grid;place-items:center;min-height:340px;gap:12px;background:#050A07;color:var(--muted);text-align:center;padding:28px}}figcaption{{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:13px 16px;border-top:1px solid color-mix(in oklch,var(--line) 45%,transparent);font-size:12px;color:var(--muted)}}figcaption strong{{color:var(--fg);font-weight:600;overflow-wrap:anywhere}}.note{{margin:14px auto 0;max-width:70ch;padding:0 4px;text-align:center;white-space:pre-line;color:var(--muted);font-size:13px;line-height:1.65}}{extra_frame_css}{extra_page_css}.pdf{{overflow:hidden;border:1px solid color-mix(in oklch,var(--line) 70%,transparent);border-radius:18px;background:color-mix(in oklch,var(--card) 78%,transparent)}}.pdf-bar{{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:10px 12px;border-bottom:1px solid color-mix(in oklch,var(--line) 55%,transparent)}}.pdf-stage{{position:relative;height:clamp(480px,74dvh,960px)}}.pdf-stage iframe{{display:block;width:100%;height:100%;border:0;background:#fff}}.pdf-foot{{display:flex;justify-content:space-between;gap:10px;padding:9px 13px;font-size:10px;color:var(--muted)}}</style></head><body><header class=\"bar\"><a class=\"brand\" href=\"/\" title=\"Open {site_name}\"><svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 64 64\" aria-hidden=\"true\"><rect width=\"64\" height=\"64\" rx=\"15\" fill=\"#D45A54\"/><g transform=\"translate(14 14) scale(1.5)\" fill=\"none\" stroke=\"#1A0808\" stroke-width=\"2.1\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M12 13v8\"/><path d=\"M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242\"/><path d=\"m8 17 4-4 4 4\"/></g></svg><div><span class=\"brand-name\">{site_name}</span><span class=\"brand-sub\">File preview</span></div></a><div class=\"actions\"><a class=\"btn\" href=\"{raw}\">Raw file</a><a class=\"btn primary\" href=\"{raw}\" download>Download</a></div></header><main>{main_body}</main>{effect}</body></html>",
            encode(&file.name),
        )).into_response();
        tag(
            &mut response,
            "content-security-policy",
            &format!("default-src 'none'; img-src 'self' data:; media-src 'self'; frame-src 'self'; font-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self';{policy}"),
        )?;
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
            let mut response=page(&tx,
                "Link unavailable · Nimbus",
                &format!("<div class=\"center-wrap\"><main class=\"card\"><div class=\"card-brand\">{NIMBUS_LOGO_SVG}<div><span class=\"brand-name\">Nimbus</span><span class=\"brand-sub\">Short link</span></div></div><h1>Link unavailable</h1><p>This short link is disabled, expired, or has reached its click limit.</p><a class=\"btn full\" href=\"/\">Open Nimbus</a></main></div>"),
            )?;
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
    app.run(move |_, db| {
        if locked(db)? {
            return Ok((Status::SERVICE_UNAVAILABLE, "Lockdown active").into_response());
        }
        let Some(folder) = Folder::lookup(db, &id, false)?.filter(|folder| folder.public) else {
            return Ok((Status::NOT_FOUND, "Folder not found").into_response());
        };
        let previews = setting(db, "preview_pages")?.as_deref() != Some("0");
        let mut stmt = db.prepare(&format!(
            "SELECT {} FROM files WHERE folder_id=?1 AND quarantined=0 AND (expires_at IS NULL OR expires_at>?2) ORDER BY created_at DESC LIMIT 200",
            File::FIELDS
        ))?;
        let files = stmt
            .query_map(params![id, iso_now()], File::read)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let site = setting(db, "site_name")?.unwrap_or_else(|| "Nimbus".into());
        let site_escaped = escape(&site);
        let folder_escaped = escape(&folder.name);
        let dot_color = safe_hex_color(&folder.color);
        let total_bytes: i64 = files.iter().map(|f| f.size.max(0)).sum();
        let count_label = if files.len() == 1 {
            "1 file".to_string()
        } else {
            format!("{} files", files.len())
        };
        let upload_btn = folder
            .token
            .as_deref()
            .filter(|_| folder.drop_state(db).is_ok_and(|state| state.reason.is_none()))
            .map(|token| {
                format!(
                    "<a class=\"btn primary\" href=\"/d/{}\">Upload files</a>",
                    encode(token)
                )
            })
            .unwrap_or_default();

        let mut body = format!(
            "<header class=\"bar\"><a class=\"brand\" href=\"/\" title=\"Open {site_escaped}\">{NIMBUS_LOGO_SVG}<div><span class=\"brand-name\">{site_escaped}</span><span class=\"brand-sub\">Public folder</span></div></a><div class=\"actions\">{upload_btn}</div></header><main class=\"wrap\"><section class=\"folder-head\"><div><div class=\"folder-title\"><span class=\"folder-dot\" style=\"background:{dot_color}\"></span><h1>{folder_escaped}</h1></div><p class=\"folder-meta\"><span>Shared by @{}</span><span class=\"pill\">{count_label}</span><span class=\"pill\">{}</span></p></div></section>",
            escape(&folder.username),
            format_bytes(total_bytes),
        );

        if files.is_empty() {
            body.push_str(
                "<div class=\"empty\"><strong>This folder is empty</strong><span>Files shared in this folder will appear here.</span></div>",
            );
        } else {
            body.push_str("<section class=\"grid\">");
            for file in files {
                let href = if previews {
                    format!("/p/{}", encode(&file.name))
                } else {
                    file.raw_url()
                };
                let label = escape(file.label());
                let kind = file_kind_label(&file.mime, &file.name);
                let visual = if file.protected {
                    "<span class=\"thumb-badge\">Protected</span>".to_string()
                } else if file.thumbnail.is_some() {
                    format!(
                        "<img src=\"/t/{}\" alt=\"\" loading=\"lazy\">",
                        encode(&file.name)
                    )
                } else if file.mime.starts_with("image/") {
                    format!(
                        "<img src=\"{}\" alt=\"\" loading=\"lazy\">",
                        file.raw_url()
                    )
                } else {
                    format!("<span class=\"thumb-badge\">{kind}</span>")
                };
                body.push_str(&format!(
                    "<a class=\"tile\" href=\"{href}\" title=\"{label}\"><div class=\"thumb\">{visual}</div><div class=\"tile-meta\"><span class=\"tile-name\">{label}</span><div class=\"tile-sub\"><span>{}</span><span>{kind}</span></div></div></a>",
                    format_bytes(file.size),
                ));
            }
            body.push_str("</section>");
        }
        body.push_str("</main>");
        let mut response = page(db, &format!("{} · {}", folder.name, site), &body)?;
        no_cache(&mut response);
        Ok(response)
    })
    .await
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
    Ok(app.frontend.serve(request).await)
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

/// Routes with their own handlers must never fall through to the SPA. Keep this
/// list in sync with `public::routes`, the upload/auth routers and the WebDAV
/// mount so static files cannot shadow API or legacy share URLs.
const RESERVED: &[&str] = &[
    "/api/", "/u/", "/t/", "/fr/", "/p/", "/f/", "/s/", "/d/", "/dav/", "/raw/",
];

pub async fn fallback(State(app): State<App>, request: Request) -> HttpResult {
    let path = request.uri().path();
    if path == "/api"
        || path.starts_with("/api/")
        || RESERVED.iter().any(|prefix| path.starts_with(prefix))
    {
        return Ok(Status::NOT_FOUND.into_response());
    }
    Ok(app.frontend.serve(request).await)
}
