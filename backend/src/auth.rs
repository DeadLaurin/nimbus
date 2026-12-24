use axum::{
    Extension, Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode as Status},
    response::IntoResponse,
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

use crate::{
    security::{self, MAX_PASSWORD},
    server::{
        App, AppState, HttpResult, RequestInfo, VERSION, cookie, error, header_str, iso_now,
        json_body, now_ms, number_setting, set_cookie, setting, setup_required,
    },
};

const SESSION_SECONDS: i64 = 30 * 24 * 3600;
const CHALLENGE_SECONDS: i64 = 300;
const DUMMY_HASH: &str = "scrypt$00000000000000000000000000000000$00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000";

#[derive(Clone)]
pub struct Identity {
    pub id: String,
    pub admin: bool,
    pub must_change: bool,
    pub session: bool,
}

pub(crate) struct LoginUser {
    id: String,
    username: String,
    role: String,
    status: String,
    locked_reason: Option<String>,
    hash: String,
    totp_enabled: bool,
    totp_secret: Option<String>,
}

impl LoginUser {
    pub(crate) fn lookup(
        db: &Connection,
        value: &str,
        by_id: bool,
    ) -> rusqlite::Result<Option<Self>> {
        let condition = if by_id {
            "id = ?1"
        } else {
            "lower(username) = ?1"
        };
        db.query_row(&format!("SELECT id, username, role, status, locked_reason, password_hash, two_factor_enabled, two_factor_secret FROM users WHERE {condition}"),
            [value], |row| Ok(Self {
                id: row.get(0)?, username: row.get(1)?, role: row.get(2)?, status: row.get(3)?,
                locked_reason: row.get(4)?, hash: row.get(5)?, totp_enabled: row.get(6)?, totp_secret: row.get(7)?,
            })
        ).optional()
    }
}

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/bootstrap", get(bootstrap))
        .route("/api/setup/status", get(setup_status))
        .route("/api/setup", post(setup))
        .route("/api/auth/login", post(login))
        .route("/api/auth/2fa/verify", post(verify_factor))
        .route("/api/auth/2fa/setup", post(enroll_factor))
        .route("/api/auth/2fa/enable", post(enable_factor))
        .route("/api/auth/2fa/disable", post(disable_factor))
        .route("/api/auth/logout", post(logout))
        .route("/api/auth/me", get(me))
        .route("/api/auth/password", post(password))
        .route("/api/auth/security", get(security_status))
        .route(
            "/api/auth/preferences",
            get(preferences).patch(update_preferences),
        )
        .route("/api/auth/passkeys", get(passkey_list))
        .merge(crate::passkeys::routes())
        .merge(crate::invites::routes())
        .route("/api/tokens", get(list_tokens).post(create_token))
        .route("/api/tokens/{id}", axum::routing::delete(revoke_token))
}

pub fn identity(db: &Connection, headers: &HeaderMap) -> anyhow::Result<Option<Identity>> {
    let lockdown = setting(db, "lockdown")?.as_deref() == Some("1");
    if let Some(session_id) = cookie(headers, "nimbus_session") {
        let session = db.query_row(
            "SELECT u.id, u.role, u.must_change_password FROM sessions s JOIN users u ON u.id=s.user_id
             WHERE s.id=?1 AND s.expires_at>?2 AND u.status='active'",
            params![session_id, now_ms()], |row| Ok(Identity {
                id: row.get(0)?, admin: row.get::<_, String>(1)? == "admin", must_change: row.get(2)?, session: true,
            })
        ).optional()?;
        if let Some(session) = session {
            return Ok((!lockdown || session.admin).then_some(session));
        }
    }
    let raw = header_str(headers, "authorization").trim();
    let token = match raw.split_once(char::is_whitespace) {
        Some((scheme, value)) if scheme.eq_ignore_ascii_case("bearer") => value.trim(),
        _ => raw,
    };
    if token.is_empty() {
        return Ok(None);
    }
    let hash = security::hash_token(token);
    let account = db.query_row(
        "SELECT u.id, u.role, u.must_change_password FROM api_tokens t JOIN users u ON u.id=t.user_id
         WHERE t.token_hash=?1 AND u.status='active'",
        [&hash], |row| Ok(Identity {
            id: row.get(0)?, admin: row.get::<_, String>(1)? == "admin", must_change: row.get(2)?, session: false,
        })
    ).optional()?.filter(|identity| !lockdown || identity.admin);
    if account.is_some() {
        db.execute(
            "UPDATE api_tokens SET last_used_at=?1 WHERE token_hash=?2",
            params![iso_now(), hash],
        )?;
    }
    Ok(account)
}

fn value<'a>(json: &'a Value, key: &str) -> &'a str {
    json.get(key).and_then(Value::as_str).unwrap_or_default()
}

pub(crate) fn public_preferences(db: &Connection, id: &str) -> anyhow::Result<Value> {
    let mut defaults = json!({
        "declutter":false,"default_expiry":"","default_max_views":0,"default_folder_id":"",
        "default_private":false,"default_link_mode":"raw","copy_after_upload":true,
        "compress_images":"off","filename_mode":"random","strip_metadata":true,"encrypt_uploads":false
    });
    let row: Option<String> = db
        .query_row(
            "SELECT value FROM user_preferences WHERE user_id=?1",
            [id],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(Value::Object(stored)) = row.and_then(|row| serde_json::from_str(&row).ok()) {
        defaults.as_object_mut().unwrap().extend(stored);
    }
    Ok(defaults)
}

pub(crate) fn public_user(db: &Connection, id: &str) -> anyhow::Result<Value> {
    let mut user = db.query_row(
        "SELECT id,username,display_name,email,role,status,created_at,coalesce(updated_at,created_at),
        last_login_at,must_change_password,two_factor_enabled,quota_bytes,max_upload_bytes,file_limit,locked_reason,avatar,avatar_updated_at
        FROM users WHERE id=?1", [id], |r| {
            let avatar: Option<String> = r.get(15)?;
            let version: Option<String> = r.get(16)?;
            let avatar_url = avatar.filter(|s| !s.is_empty()).map(|_| format!("/api/avatars/{}?v={}", crate::public::encode(id), crate::public::encode(version.as_deref().unwrap_or("1"))));
            Ok(json!({
                "id":r.get::<_, String>(0)?, "username":r.get::<_, String>(1)?,
                "displayName":r.get::<_, Option<String>>(2)?, "email":r.get::<_, Option<String>>(3)?,
                "role":r.get::<_, String>(4)?, "status":r.get::<_, String>(5)?,
                "createdAt":r.get::<_, String>(6)?, "updatedAt":r.get::<_, String>(7)?,
                "lastLoginAt":r.get::<_, Option<String>>(8)?, "mustChangePassword":r.get::<_, bool>(9)?,
                "twoFactorEnabled":r.get::<_, bool>(10)?, "quotaBytes":r.get::<_, i64>(11)?,
                "maxUploadBytes":r.get::<_, i64>(12)?, "fileLimit":r.get::<_, i64>(13)?,
                "lockedReason":r.get::<_, Option<String>>(14)?, "avatarUrl":avatar_url
            }))
        }
    )?;
    user["preferences"] = public_preferences(db, id)?;
    Ok(user)
}

pub(crate) fn require_user(req: &RequestInfo) -> Result<&Identity, crate::server::HttpError> {
    req.user
        .as_ref()
        .ok_or_else(|| error(Status::UNAUTHORIZED, "authentication required"))
}

pub(crate) fn require_session(req: &RequestInfo) -> Result<&Identity, crate::server::HttpError> {
    let user = require_user(req)?;
    if !user.session {
        return Err(error(
            Status::FORBIDDEN,
            "this action requires a browser session",
        ));
    }
    Ok(user)
}

pub(crate) fn ensure_can_login(
    db: &Connection,
    user: &LoginUser,
) -> Result<(), crate::server::HttpError> {
    if user.role != "admin" && setting(db, "lockdown")?.as_deref() == Some("1") {
        return Err(error(
            Status::LOCKED,
            "lockdown is active; only administrators can sign in",
        ));
    }
    if user.status != "active" {
        let reason = match (user.status.as_str(), user.locked_reason.as_deref()) {
            ("locked", Some(reason)) if !reason.is_empty() => format!("account locked: {reason}"),
            ("locked", _) => "account locked".into(),
            _ => "account disabled".into(),
        };
        return Err(error(Status::LOCKED, reason));
    }
    Ok(())
}

pub(crate) fn session(
    app: &AppState,
    db: &Connection,
    req: &RequestInfo,
    id: &str,
    setup: bool,
) -> HttpResult {
    let session_id = security::random_id(32);
    let now = iso_now();
    db.execute(
        "INSERT INTO sessions (id,user_id,created_at,expires_at,user_agent,ip) VALUES (?1,?2,?3,?4,?5,?6)",
        params![session_id,id,now,now_ms() + SESSION_SECONDS * 1000,req.agent,req.ip.to_string()],
    )?;
    db.execute(
        "UPDATE users SET last_login_at=?1,updated_at=?1 WHERE id=?2",
        params![now, id],
    )?;
    let user = public_user(db, id)?;
    let mut response = if setup {
        (
            Status::CREATED,
            Json(json!({"user":user,"caddy":Value::Null,"setupRequired":false,"siteUrl":app.site_url(db,req)?})),
        )
            .into_response()
    } else {
        json_body(json!({"user":user}))
    };
    set_cookie(
        &mut response,
        "nimbus_session",
        &session_id,
        SESSION_SECONDS,
        app.secure_cookies || req.https || app.site_url(db, req)?.starts_with("https://"),
    )?;
    Ok(response)
}

async fn login(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Json(payload): Json<Value>,
) -> HttpResult {
    let username = value(&payload, "username").trim().to_lowercase();
    let password = value(&payload, "password").to_owned();
    if username.is_empty() || password.is_empty() {
        return Err(error(
            Status::BAD_REQUEST,
            "username and password are required",
        ));
    }
    let ip_key = format!("login-ip:{}", req.ip);
    let account_key = format!(
        "login-account:{}",
        username.chars().take(128).collect::<String>()
    );
    app.run(move |app, db| {
        let attempts = [(ip_key.as_str(), 100), (account_key.as_str(), 20)];
        if !app.reserve(&attempts) { return Err(error(Status::TOO_MANY_REQUESTS, "too many attempts, try again later")); }
        if password.encode_utf16().count() > MAX_PASSWORD {
            return Err(error(Status::BAD_REQUEST, "password is too long"));
        }
        let candidate = LoginUser::lookup(db, &username, false)?;
        let hash = candidate.as_ref().map(|u| u.hash.as_str()).unwrap_or(DUMMY_HASH);
        if !security::verify_password(&password, hash) || candidate.is_none() {
            return Err(error(Status::UNAUTHORIZED, "invalid username or password"));
        }
        app.return_attempts(&attempts);
        let candidate = candidate.unwrap();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let user = LoginUser::lookup(&tx, &candidate.id, true)?
            .filter(|user| user.hash == candidate.hash)
            .ok_or_else(|| error(Status::UNAUTHORIZED, "invalid username or password"))?;
        ensure_can_login(&tx, &user)?;
        let response = if user.totp_enabled {
            let challenge = security::random_id(24);
            tx.execute("DELETE FROM login_challenges WHERE expires_at<=?1", [now_ms()])?;
            tx.execute("INSERT INTO login_challenges (id,user_id,expires_at,created_at) VALUES (?1,?2,?3,?4)",
                params![challenge,user.id,now_ms()+CHALLENGE_SECONDS*1000,iso_now()])?;
            json_body(json!({"requires2fa":true,"challengeId":challenge,"username":user.username,"expiresInSeconds":CHALLENGE_SECONDS}))
        } else {
            session(app, &tx, &req, &user.id, false)?
        };
        tx.commit()?;
        Ok(response)
    }).await
}

async fn verify_factor(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Json(payload): Json<Value>,
) -> HttpResult {
    app.run(move |app, db| {
        let challenge_id = value(&payload, "challengeId");
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row: Option<(String, i64, i64)> = tx.query_row("SELECT user_id, expires_at, attempts FROM login_challenges WHERE id=?1",
            [challenge_id], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
        let (id, _, attempts) = row.filter(|(_, expiry, _)| *expiry > now_ms())
            .ok_or_else(|| error(Status::UNAUTHORIZED, "two-factor challenge expired, sign in again"))?;
        let user = LoginUser::lookup(&tx, &id, true)?.filter(|u| u.totp_enabled)
            .ok_or_else(|| error(Status::UNAUTHORIZED, "two-factor challenge expired, sign in again"))?;
        ensure_can_login(&tx, &user)?;
        let factor_key = format!("factor:{id}");
        let limit = [(factor_key.as_str(), 10)];
        if attempts >= 5 || !app.reserve(&limit) {
            tx.execute("DELETE FROM login_challenges WHERE id=?1", [challenge_id])?;
            tx.commit()?;
            return Err(error(Status::TOO_MANY_REQUESTS, "too many verification attempts, sign in again"));
        }
        tx.execute("UPDATE login_challenges SET attempts=attempts+1 WHERE id=?1", [challenge_id])?;
        let recovery = value(&payload, "recoveryCode");
        let matched = if !recovery.is_empty() {
            let normalized: String = recovery.bytes().filter(u8::is_ascii_alphanumeric).map(|b| char::from(b.to_ascii_uppercase())).collect();
            let hash = data_encoding::HEXLOWER.encode(&security::hmac_bytes(&app.secret, &normalized));
            tx.execute(
                "UPDATE recovery_codes SET used_at=?1 WHERE id=(SELECT id FROM recovery_codes WHERE user_id=?2 AND used_at IS NULL AND code_hash IN (?3,?4) LIMIT 1)",
                params![iso_now(),id,hash,security::hash_token(&normalized)],
            )? == 1
        } else {
            let step = user.totp_secret.as_deref()
                .and_then(|secret| security::decrypt_secret(secret, &app.secret).ok())
                .and_then(|secret| security::totp_step(&secret, value(&payload, "code"), now_ms()/1000));
            match step {
                Some(step) => tx.execute("UPDATE users SET totp_last_step=?1 WHERE id=?2 AND (totp_last_step IS NULL OR totp_last_step<?1)", params![step,id])? == 1,
                None => false,
            }
        };
        if !matched {
            tx.commit()?;
            return Err(error(Status::UNAUTHORIZED, "invalid authentication code"));
        }
        app.return_attempts(&limit);
        tx.execute("DELETE FROM login_challenges WHERE id=?1", [challenge_id])?;
        let response = session(app, &tx, &req, &id, false)?;
        tx.commit()?;
        Ok(response)
    }).await
}

async fn me(State(app): State<App>, Extension(req): Extension<RequestInfo>) -> HttpResult {
    let identity = require_user(&req)?.clone();
    app.run(move |_, db| {
        Ok(json_body(json!({"user":public_user(db,&identity.id)?,"authType":if identity.session {"session"} else {"token"}})))
    }).await
}

async fn logout(State(app): State<App>, Extension(req): Extension<RequestInfo>) -> HttpResult {
    app.run(move |app, db| {
        if let Some(id) = &req.cookie {
            db.execute("DELETE FROM sessions WHERE id=?1", [id])?;
        }
        let mut response = json_body(json!({"ok":true}));
        set_cookie(
            &mut response,
            "nimbus_session",
            "",
            0,
            app.secure_cookies || req.https || app.site_url(db, &req)?.starts_with("https://"),
        )?;
        Ok(response)
    })
    .await
}

async fn password(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Json(payload): Json<Value>,
) -> HttpResult {
    let identity = require_session(&req)?.clone();
    let current = value(&payload, "currentPassword");
    let new = value(&payload, "newPassword");
    let length = new.encode_utf16().count();
    if length < 8 {
        return Err(error(
            Status::BAD_REQUEST,
            "new password must be at least 8 characters",
        ));
    }
    if length > MAX_PASSWORD || current.encode_utf16().count() > MAX_PASSWORD {
        return Err(error(
            Status::BAD_REQUEST,
            "passwords must be at most 128 characters",
        ));
    }
    app.run(move |app, db| {
        let key = format!("password:{}", identity.id);
        let attempts = [(key.as_str(),20)];
        if !app.reserve(&attempts) { return Err(error(Status::TOO_MANY_REQUESTS,"too many attempts, try again later")); }
        let old = LoginUser::lookup(db,&identity.id,true)?.ok_or_else(|| error(Status::UNAUTHORIZED,"authentication required"))?;
        if !security::verify_password(value(&payload,"currentPassword"),&old.hash) {
            return Err(error(Status::UNAUTHORIZED, "current password is incorrect"));
        }
        let new = security::hash_password(value(&payload,"newPassword"));
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if tx.execute("UPDATE users SET password_hash=?1,must_change_password=0,updated_at=?2 WHERE id=?3 AND password_hash=?4 AND status='active'",
            params![new,iso_now(),identity.id,old.hash])? != 1 {
            return Err(error(Status::CONFLICT,"account changed, try again"));
        }
        tx.execute("DELETE FROM sessions WHERE user_id=?1 AND id<>?2", params![identity.id,req.cookie.unwrap_or_default()])?;
        for table in ["api_tokens","passkeys","login_challenges","webauthn_challenges"] {
            tx.execute(&format!("DELETE FROM {table} WHERE user_id=?1"), [&identity.id])?;
        }
        tx.commit()?;
        app.return_attempts(&attempts);
        Ok(json_body(json!({"ok":true})))
    }).await
}

async fn preferences(State(app): State<App>, Extension(req): Extension<RequestInfo>) -> HttpResult {
    let id = require_user(&req)?.id.clone();
    app.run(move |_, db| {
        Ok(json_body(
            json!({"preferences":public_preferences(db,&id)?}),
        ))
    })
    .await
}

async fn update_preferences(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Json(changes): Json<Value>,
) -> HttpResult {
    let identity = require_user(&req)?.clone();
    app.run(move |_, db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut prefs = public_preferences(&tx, &identity.id)?;
        for key in [
            "declutter",
            "default_private",
            "copy_after_upload",
            "strip_metadata",
            "encrypt_uploads",
        ] {
            if let Some(value) = changes[key].as_bool() {
                prefs[key] = json!(value);
            }
        }
        for (key, choices, fallback) in [
            ("default_expiry", &["", "1h", "1d", "7d", "30d"][..], ""),
            ("default_link_mode", &["raw", "preview"][..], "raw"),
            ("compress_images", &["off", "balanced", "small"][..], "off"),
            ("filename_mode", &["random", "original"][..], "random"),
        ] {
            if let Some(value) = changes[key].as_str() {
                prefs[key] = json!(if choices.contains(&value) {
                    value
                } else {
                    fallback
                });
            }
        }
        if let Some(value) = changes["default_max_views"].as_i64() {
            prefs["default_max_views"] = json!(value.clamp(0, 1_000_000));
        }
        if let Some(id) = changes["default_folder_id"].as_str() {
            let owned = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM folders WHERE id=?1 AND user_id=?2)",
                params![id, identity.id],
                |r| r.get::<_, bool>(0),
            )?;
            prefs["default_folder_id"] = json!(if owned { id } else { "" });
        }
        tx.execute(
            "INSERT INTO user_preferences (user_id,value,updated_at) VALUES (?1,?2,?3)
            ON CONFLICT(user_id) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
            params![identity.id, prefs.to_string(), iso_now()],
        )?;
        tx.commit()?;
        Ok(json_body(json!({"preferences":prefs})))
    })
    .await
}

fn passkeys(db: &Connection, id: &str) -> anyhow::Result<Vec<Value>> {
    let mut stmt = db.prepare("SELECT id,name,created_at,last_used_at FROM passkeys WHERE user_id=?1 ORDER BY created_at DESC")?;
    let rows = stmt.query_map([id], |r| Ok(json!({
        "id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"createdAt":r.get::<_,String>(2)?,"lastUsedAt":r.get::<_,Option<String>>(3)?
    })))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

async fn passkey_list(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
) -> HttpResult {
    let id = require_user(&req)?.id.clone();
    app.run(move |_, db| Ok(json_body(json!({"passkeys":passkeys(db,&id)?}))))
        .await
}

async fn security_status(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
) -> HttpResult {
    let id = require_user(&req)?.id.clone();
    app.run(move |_,db| {
        let enabled: bool = db.query_row("SELECT two_factor_enabled FROM users WHERE id=?1",[&id],|r|r.get(0))?;
        let remaining: i64 = db.query_row("SELECT count(*) FROM recovery_codes WHERE user_id=?1 AND used_at IS NULL",[&id],|r|r.get(0))?;
        Ok(json_body(json!({"twoFactorEnabled":enabled,"recoveryCodesRemaining":remaining,"passkeys":passkeys(db,&id)?})))
    }).await
}

async fn bootstrap(State(app): State<App>, Extension(req): Extension<RequestInfo>) -> HttpResult {
    app.run(move |app,db| {
        let lockdown = setting(db,"lockdown")?.as_deref() == Some("1");
        let public_uploads = setting(db,"public_uploads")?.map_or(app.public_uploads, |s| s=="1") && !lockdown;
        Ok(json_body(json!({
            "name":setting(db,"site_name")?.unwrap_or_else(||"Nimbus".into()),"version":VERSION,
            "setupRequired":setup_required(db)?,"container":std::path::Path::new("/.dockerenv").exists(),
            "siteUrl":app.site_url(db,&req)?,"publicUploads":public_uploads,"lockdown":lockdown,
            "snowfall":setting(db,"snowfall")?.as_deref()==Some("1"),
            "snowfallIntensity":number_setting(db,"snowfall_intensity",100)?.clamp(5,800),
            "dune":setting(db,"dune")?.as_deref()==Some("1"),
            "duneIntensity":number_setting(db,"dune_intensity",100)?.clamp(5,800),
            "fireworks":setting(db,"fireworks")?.as_deref()==Some("1"),
            "publicUploadLimits":{"maxUploadBytes":number_setting(db,"public_max_upload_bytes",app.max_upload)?,
                "quotaBytes":number_setting(db,"public_quota_bytes",app.quota)?,"fileLimit":number_setting(db,"public_file_limit",app.file_limit)?},
            "invitesEnabled":setting(db,"invites_enabled")?.as_deref()!=Some("0"),
            "previewPages":setting(db,"preview_pages")?.as_deref()!=Some("0"),"maxUploadBytes":app.max_upload,"storageQuotaBytes":app.quota,
            "chunkSize":number_setting(db,"chunk_size_bytes",app.chunk_size)?,"encryptedUploads":true,"storageEnabled":crate::vaults::enabled(db)?,"vaultStorage":true,"passkeysAvailable":crate::passkeys::available(app,db,&req)?,
            "auth":{"session":true,"apiTokens":true,"passkeys":crate::passkeys::configured(app,db,&req).is_ok(),"totp":true}
        })))
    }).await
}

async fn setup_status(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
) -> HttpResult {
    app.run(move |app,db| Ok(json_body(json!({
        "setupRequired":setup_required(db)?,"version":VERSION,
        "siteName":setting(db,"site_name")?.unwrap_or_else(||"Nimbus".into()),"siteUrl":app.site_url(db,&req)?,
        "caddy":{"mode":setting(db,"caddy_mode")?.unwrap_or_else(||"external".into()),
            "enabled":setting(db,"caddy_enabled")?.as_deref()==Some("1"),
            "domain":setting(db,"caddy_domain")?.unwrap_or_default()}
    })))).await
}

pub(crate) struct AccountInput<'a> {
    pub username: &'a str,
    pub password: &'a str,
    pub email: String,
    pub display: String,
}
pub(crate) fn account_input(payload: &Value) -> Result<AccountInput<'_>, crate::server::HttpError> {
    let username = value(payload, "username").trim();
    if !(3..=32).contains(&username.len())
        || !username
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    {
        return Err(error(
            Status::BAD_REQUEST,
            "username must be 3-32 characters using letters, numbers, dots, dashes, or underscores",
        ));
    }
    let password = value(payload, "password");
    match password.encode_utf16().count() {
        0..=7 => {
            return Err(error(
                Status::BAD_REQUEST,
                "password must be at least 8 characters",
            ));
        }
        8..=MAX_PASSWORD => {}
        _ => {
            return Err(error(
                Status::BAD_REQUEST,
                "password must be at most 128 characters",
            ));
        }
    }
    let email: String = value(payload, "email").trim().chars().take(160).collect();
    if !email.is_empty()
        && (!email.split_once('@').is_some_and(|(local, domain)| {
            !local.is_empty()
                && domain
                    .split_once('.')
                    .is_some_and(|(a, b)| !a.is_empty() && !b.is_empty())
                && !domain.contains('@')
        }) || email.chars().any(char::is_whitespace))
    {
        return Err(error(Status::BAD_REQUEST, "email address is invalid"));
    }
    let display: String = value(payload, "displayName")
        .trim()
        .chars()
        .take(64)
        .collect();
    Ok(AccountInput {
        username,
        password,
        email,
        display,
    })
}

async fn setup(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Json(payload): Json<Value>,
) -> HttpResult {
    app.run(move |app,db| {
        if !setup_required(db)? {
            return Err(error(Status::CONFLICT,"Nimbus is already configured"));
        }
        let AccountInput {username,password,email,display} = account_input(&payload)?;
        let raw_url = value(&payload,"siteUrl").trim();
        let site_url = if raw_url.is_empty() { String::new() } else {
            url::Url::parse(raw_url).ok().filter(|url| matches!(url.scheme(),"http"|"https") && url.host().is_some())
                .map(|url|url.origin().ascii_serialization())
                .ok_or_else(||error(Status::BAD_REQUEST,"site URL must be a valid http(s) origin"))?
        };
        let caddy = match value(&payload,"caddyMode") {
            "external" => "external",
            "managed" => return Err(error(Status::NOT_IMPLEMENTED,"managed Caddy setup is not available in this build")),
            _ => "none",
        };
        let name: String = value(&payload,"siteName").trim().chars().take(64).collect();
        let name = if name.is_empty() {"Nimbus"} else {&name};
        let hash = security::hash_password(password);
        let id = format!("usr_{}",security::random_id(12));
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if !setup_required(&tx)? {
            return Err(error(Status::CONFLICT,"Nimbus is already configured"));
        }
        tx.execute(
            "INSERT INTO users (id,username,password_hash,role,status,email,display_name,quota_bytes,max_upload_bytes,file_limit,created_at,updated_at)
             VALUES (?1,?2,?3,'admin','active',nullif(?4,''),nullif(?5,''),?6,?7,?8,?9,?9)",
            params![id,username,hash,email,display,number_setting(&tx,"default_quota_bytes",app.quota)?,
                number_setting(&tx,"default_max_upload_bytes",app.max_upload)?,number_setting(&tx,"default_file_limit",app.file_limit)?,iso_now()],
        )?;
        for (key,value) in [("site_name",name),("site_url",&site_url),("caddy_mode",caddy),("caddy_enabled","0")] {
            tx.execute("INSERT INTO settings (key,value,updated_at) VALUES (?1,?2,?3) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
                params![key,value,iso_now()])?;
        }
        let response = session(app,&tx,&req,&id,true)?;
        tx.commit()?;
        Ok(response)
    }).await
}

async fn enroll_factor(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    _: Json<Value>,
) -> HttpResult {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let identity = require_session(&req)?.clone();
    app.run(move |app,db| {
        let user=LoginUser::lookup(db,&identity.id,true)?.ok_or_else(||error(Status::UNAUTHORIZED,"authentication required"))?;
        if user.totp_enabled {return Err(error(Status::CONFLICT,"two-factor authentication is already enabled"));}
        let secret=security::new_totp_secret();
        let issuer=setting(db,"site_name")?.unwrap_or_else(||"Nimbus".into());
        let label=crate::public::encode(&format!("{issuer}:{}",user.username));
        let uri=format!("otpauth://totp/{label}?secret={secret}&issuer={}&algorithm=SHA1&digits=6&period=30",crate::public::encode(&issuer));
        let qr=qrcode::QrCode::new(&uri)?.render::<image::Luma<u8>>().min_dimensions(240,240).build();
        let mut png=std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageLuma8(qr).write_to(&mut png,image::ImageFormat::Png)?;
        let updated=db.execute("UPDATE users SET two_factor_secret=?1,updated_at=?2 WHERE id=?3 AND two_factor_enabled=0",params![security::encrypt_secret(&secret,&app.secret)?,iso_now(),identity.id])?;
        if updated!=1 {return Err(error(Status::CONFLICT,"two-factor authentication is already enabled"));}
        Ok(json_body(json!({"secret":secret,"otpauth":uri,"qrDataUrl":format!("data:image/png;base64,{}",STANDARD.encode(png.into_inner()))})))
    }).await
}

async fn enable_factor(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Json(payload): Json<Value>,
) -> HttpResult {
    let identity = require_session(&req)?.clone();
    app.run(move |app, db| {
        let key = format!("factor-edit:{}", identity.id);
        let attempts = [(key.as_str(), 10)];
        if !app.reserve(&attempts) {
            return Err(error(
                Status::TOO_MANY_REQUESTS,
                "too many attempts, try again later",
            ));
        }
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let user = LoginUser::lookup(&tx, &identity.id, true)?
            .ok_or_else(|| error(Status::UNAUTHORIZED, "authentication required"))?;
        if user.totp_enabled {
            return Err(error(
                Status::CONFLICT,
                "two-factor authentication is already enabled",
            ));
        }
        let secret = user
            .totp_secret
            .as_deref()
            .ok_or_else(|| error(Status::BAD_REQUEST, "start two-factor setup first"))?;
        let secret = security::decrypt_secret(secret, &app.secret)?;
        if security::totp_step(&secret, value(&payload, "code"), now_ms() / 1000).is_none() {
            return Err(error(Status::BAD_REQUEST, "invalid authenticator code"));
        }
        tx.execute(
            "DELETE FROM recovery_codes WHERE user_id=?1",
            [&identity.id],
        )?;
        let mut recovery = Vec::new();
        for _ in 0..8 {
            let (normalized, formatted) = security::new_recovery_code();
            let hash =
                data_encoding::HEXLOWER.encode(&security::hmac_bytes(&app.secret, &normalized));
            tx.execute(
                "INSERT INTO recovery_codes (id,user_id,code_hash,created_at) VALUES (?1,?2,?3,?4)",
                params![security::random_id(8), identity.id, hash, iso_now()],
            )?;
            recovery.push(formatted);
        }
        tx.execute(
            "UPDATE users SET two_factor_enabled=1,totp_last_step=NULL,updated_at=?1 WHERE id=?2",
            params![iso_now(), identity.id],
        )?;
        tx.commit()?;
        app.return_attempts(&attempts);
        Ok(json_body(json!({"ok":true,"recoveryCodes":recovery})))
    })
    .await
}

async fn disable_factor(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Json(payload): Json<Value>,
) -> HttpResult {
    let identity = require_session(&req)?.clone();
    app.run(move |app,db| {
        let key=format!("factor-edit:{}",identity.id);
        let attempts=[(key.as_str(),10)];
        if !app.reserve(&attempts) {return Err(error(Status::TOO_MANY_REQUESTS,"too many attempts, try again later"));}
        let user=LoginUser::lookup(db,&identity.id,true)?.ok_or_else(||error(Status::UNAUTHORIZED,"authentication required"))?;
        if !user.totp_enabled {return Err(error(Status::BAD_REQUEST,"two-factor authentication is not enabled"));}
        if value(&payload,"password").encode_utf16().count()>MAX_PASSWORD {
            return Err(error(Status::BAD_REQUEST,"passwords must be at most 128 characters"));
        }
        if !security::verify_password(value(&payload,"password"),&user.hash) {return Err(error(Status::UNAUTHORIZED,"password is incorrect"));}
        let envelope=user.totp_secret.as_deref().ok_or_else(||error(Status::BAD_REQUEST,"invalid authenticator code"))?;
        let secret=security::decrypt_secret(envelope,&app.secret)?;
        if security::totp_step(&secret,value(&payload,"code"),now_ms()/1000).is_none() {
            return Err(error(Status::BAD_REQUEST,"invalid authenticator code"));
        }
        let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if tx.execute("UPDATE users SET two_factor_enabled=0,two_factor_secret=NULL,totp_last_step=NULL,updated_at=?1
            WHERE id=?2 AND password_hash=?3 AND two_factor_secret=?4 AND two_factor_enabled=1",
            params![iso_now(),identity.id,user.hash,envelope])? != 1
        {
            return Err(error(Status::CONFLICT,"account changed, try again"));
        }
        tx.execute("DELETE FROM recovery_codes WHERE user_id=?1",[&identity.id])?;
        tx.execute("DELETE FROM login_challenges WHERE user_id=?1",[&identity.id])?;
        tx.commit()?;
        app.return_attempts(&attempts);
        Ok(json_body(json!({"ok":true})))
    }).await
}

async fn list_tokens(State(app): State<App>, Extension(req): Extension<RequestInfo>) -> HttpResult {
    let identity = require_session(&req)?.clone();
    app.run(move |_,db| {
        let mut stmt=db.prepare("SELECT id,name,prefix,created_at,last_used_at FROM api_tokens WHERE user_id=?1 ORDER BY created_at DESC")?;
        let rows=stmt.query_map([identity.id],|r|Ok(json!({
            "id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"prefix":r.get::<_,String>(2)?,
            "createdAt":r.get::<_,String>(3)?,"lastUsedAt":r.get::<_,Option<String>>(4)?,
        })))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(json_body(json!({"tokens":rows})))
    }).await
}

async fn create_token(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Json(payload): Json<Value>,
) -> HttpResult {
    let identity = require_session(&req)?.clone();
    let name: String = value(&payload, "name").trim().chars().take(48).collect();
    if name.is_empty() {
        return Err(error(Status::BAD_REQUEST, "token name is required"));
    }
    app.run(move |_,db| {
        let secret=format!("nmb_{}",security::random_id(24));
        let id=security::random_id(8);
        let prefix=&secret[..12];
        let now=iso_now();
        db.execute("INSERT INTO api_tokens (id,user_id,name,token_hash,prefix,created_at) VALUES (?1,?2,?3,?4,?5,?6)",
            params![id,identity.id,name,security::hash_token(&secret),prefix,now])?;
        Ok((Status::CREATED,Json(json!({"token":{"id":id,"name":name,"prefix":prefix,"secret":secret,"createdAt":now,"lastUsedAt":Value::Null}}))).into_response())
    }).await
}

async fn revoke_token(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(id): Path<String>,
) -> HttpResult {
    let identity = require_session(&req)?.clone();
    app.run(move |_, db| {
        if db.execute(
            "DELETE FROM api_tokens WHERE id=?1 AND user_id=?2",
            params![id, identity.id],
        )? == 0
        {
            return Err(error(Status::NOT_FOUND, "token not found"));
        }
        Ok(json_body(json!({"ok":true})))
    })
    .await
}
