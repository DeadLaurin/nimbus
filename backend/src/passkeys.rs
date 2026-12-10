use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

use axum::{
    Extension, Json, Router,
    extract::{Path, State},
    http::StatusCode as Status,
    response::IntoResponse,
    routing::{delete, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};
use url::Url;
use webauthn_rs::prelude::*;

use crate::{
    auth::{LoginUser, ensure_can_login, require_session, session},
    security,
    server::{
        App, AppState, HttpError, HttpResult, RequestInfo, error, iso_now, json_body, setting,
    },
};

const KEY_PREFIX: &str = "rust-passkey-v1:";

#[derive(Default)]
pub struct Challenges(Mutex<HashMap<String, Pending>>);

struct Pending {
    origin: Url,
    deadline: Instant,
    ceremony: Ceremony,
}

enum Ceremony {
    Registration {
        user: String,
        session: String,
        state: PasskeyRegistration,
    },
    Login(DiscoverableAuthentication),
}

impl Challenges {
    fn insert(&self, origin: Url, ceremony: Ceremony) -> Result<String, HttpError> {
        let mut pending = self.0.lock().unwrap();
        let now = Instant::now();
        pending.retain(|_, entry| entry.deadline > now);
        if pending.len() >= 2048 {
            return Err(error(
                Status::TOO_MANY_REQUESTS,
                "too many pending passkey requests",
            ));
        }
        let id = security::random_id(18);
        pending.insert(
            id.clone(),
            Pending {
                origin,
                deadline: now + Duration::from_secs(300),
                ceremony,
            },
        );
        Ok(id)
    }

    fn take(&self, id: &str, origin: &Url) -> Option<Ceremony> {
        self.0
            .lock()
            .unwrap()
            .remove(id)
            .filter(|entry| entry.deadline > Instant::now() && &entry.origin == origin)
            .map(|entry| entry.ceremony)
    }
}

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/auth/passkeys/options", post(register_options))
        .route("/api/auth/passkeys/verify", post(register_verify))
        .route(
            "/api/auth/passkeys/authenticate/options",
            post(login_options),
        )
        .route("/api/auth/passkeys/authenticate/verify", post(login_verify))
        .route("/api/auth/passkeys/{id}", delete(remove))
}

pub fn configured(app: &AppState, db: &Connection, req: &RequestInfo) -> Result<Url, HttpError> {
    let site = if app.public_url.is_empty() {
        setting(db, "site_url")?.unwrap_or_default()
    } else {
        app.public_url.clone()
    };
    let trusted = !site.is_empty();
    let raw = if trusted {
        site
    } else {
        app.site_url(db, req)?
    };
    let origin = Url::parse(&raw)
        .ok()
        .and_then(|url| Url::parse(&url.origin().ascii_serialization()).ok())
        .filter(|url| {
            let localhost = url.domain() == Some("localhost");
            (trusted && url.domain().is_some() && url.scheme() == "https")
                || (localhost
                    && matches!(url.scheme(), "http" | "https")
                    && (trusted || req.ip.is_loopback()))
        })
        .ok_or_else(|| {
            error(
                Status::BAD_REQUEST,
                "configure an HTTPS DNS origin or use localhost before using passkeys",
            )
        })?;
    Ok(origin)
}

pub fn available(app: &AppState, db: &Connection, req: &RequestInfo) -> anyhow::Result<bool> {
    Ok(configured(app, db, req).is_ok()
        && db.query_row(
            "SELECT EXISTS(SELECT 1 FROM passkeys k JOIN users u ON u.id=k.user_id
         WHERE substr(k.public_key,1,?1)=?2 AND u.status='active')",
            params![KEY_PREFIX.len() as i64, KEY_PREFIX],
            |r| r.get(0),
        )?)
}

fn rp(origin: &Url, db: &Connection) -> Result<Webauthn, HttpError> {
    let host = origin
        .host_str()
        .ok_or_else(|| error(Status::BAD_REQUEST, "invalid passkey site URL"))?;
    let name = setting(db, "site_name")?.unwrap_or_else(|| "Nimbus".into());
    Ok(WebauthnBuilder::new(host, origin)?.rp_name(&name).build()?)
}

fn handle(app: &AppState, id: &str) -> Uuid {
    let hash = security::hmac_bytes(&app.secret, &format!("webauthn-user:{id}"));
    Uuid::from_bytes(hash[..16].try_into().unwrap())
}

fn allow(app: &AppState, req: &RequestInfo, scope: &str) -> Result<(), HttpError> {
    let key = format!("webauthn:{scope}:{}", req.ip);
    if !app.reserve(&[(key.as_str(), 60)]) {
        return Err(error(
            Status::TOO_MANY_REQUESTS,
            "too many attempts, try again later",
        ));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Registration {
    challenge_id: String,
    response: RegisterPublicKeyCredential,
    #[serde(default)]
    name: String,
}

async fn register_options(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    _: Json<Value>,
) -> HttpResult {
    let identity = require_session(&req)?.clone();
    app.run(move |app, db| {
        allow(app, &req, "registration")?;
        let origin = configured(app, db, &req)?;
        let webauthn = rp(&origin, db)?;
        let (username, display): (String, String) = db.query_row(
            "SELECT username,coalesce(nullif(display_name,''),username) FROM users WHERE id=?1",
            [&identity.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let mut stmt = db.prepare(
            "SELECT credential_id FROM passkeys WHERE user_id=?1 AND substr(public_key,1,?2)=?3",
        )?;
        let existing = stmt
            .query_map(
                params![identity.id, KEY_PREFIX.len() as i64, KEY_PREFIX],
                |r| r.get::<_, String>(0),
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?
            .into_iter()
            .map(|id| URL_SAFE_NO_PAD.decode(id).map(CredentialID::from))
            .collect::<Result<Vec<_>, _>>()?;
        let (options, state) = webauthn.start_passkey_registration(
            handle(app, &identity.id),
            &username,
            &display,
            Some(existing),
        )?;
        let mut options = serde_json::to_value(options.public_key)?;
        // The Nimbus sign-in flow is username-less and needs discoverable credentials.
        options["authenticatorSelection"]["residentKey"] = json!("required");
        options["authenticatorSelection"]["requireResidentKey"] = json!(true);
        let id = app.passkeys.insert(
            origin,
            Ceremony::Registration {
                user: identity.id,
                session: req.cookie.unwrap_or_default(),
                state,
            },
        )?;
        Ok(json_body(json!({"options":options,"challengeId":id})))
    })
    .await
}

async fn register_verify(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Json(payload): Json<Registration>,
) -> HttpResult {
    let identity = require_session(&req)?.clone();
    app.run(move |app, db| {
        allow(app, &req, "registration")?;
        let origin = configured(app, db, &req)?;
        let Some(Ceremony::Registration {
            user,
            session: owner_session,
            state,
        }) = app.passkeys.take(&payload.challenge_id, &origin)
        else {
            return Err(error(Status::BAD_REQUEST, "registration challenge expired"));
        };
        if user != identity.id || Some(owner_session.as_str()) != req.cookie.as_deref() {
            return Err(error(Status::BAD_REQUEST, "registration challenge expired"));
        }
        let key = rp(&origin, db)?
            .finish_passkey_registration(&payload.response, &state)
            .map_err(|_| {
                error(
                    Status::BAD_REQUEST,
                    "passkey registration could not be verified",
                )
            })?;
        let credential = URL_SAFE_NO_PAD.encode(key.cred_id().as_slice());
        let serialized = format!("{KEY_PREFIX}{}", serde_json::to_string(&key)?);
        let name: String = payload.name.trim().chars().take(64).collect();
        let name = if name.is_empty() { "Passkey" } else { &name };
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(user) = LoginUser::lookup(&tx, &identity.id, true)? {
            ensure_can_login(&tx, &user)?;
        }
        let active: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?1 AND user_id=?2 AND expires_at>?3)",
            params![owner_session, identity.id, crate::server::now_ms()],
            |r| r.get(0),
        )?;
        if !active {
            return Err(error(Status::UNAUTHORIZED, "authentication required"));
        }
        if tx.execute(
            "INSERT INTO passkeys (id,user_id,name,credential_id,public_key,created_at)
            VALUES (?1,?2,?3,?4,?5,?6) ON CONFLICT(credential_id) DO NOTHING",
            params![
                security::random_id(12),
                identity.id,
                name,
                credential,
                serialized,
                iso_now()
            ],
        )? != 1
        {
            return Err(error(Status::CONFLICT, "passkey is already registered"));
        }
        tx.commit()?;
        Ok((Status::CREATED, Json(json!({"ok":true}))).into_response())
    })
    .await
}

async fn login_options(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    _: Json<Value>,
) -> HttpResult {
    app.run(move |app, db| {
        allow(app, &req, "login")?;
        let origin = configured(app, db, &req)?;
        let (options, state) = rp(&origin, db)?.start_discoverable_authentication()?;
        let challenge_id = app.passkeys.insert(origin, Ceremony::Login(state))?;
        Ok(json_body(
            json!({"options":options.public_key,"challengeId":challenge_id}),
        ))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Assertion {
    challenge_id: String,
    response: PublicKeyCredential,
}

async fn login_verify(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Json(payload): Json<Assertion>,
) -> HttpResult {
    app.run(move |app, db| {
        allow(app, &req, "login")?;
        let origin = configured(app, db, &req)?;
        let Some(Ceremony::Login(state)) = app.passkeys.take(&payload.challenge_id, &origin) else {
            return Err(error(Status::BAD_REQUEST, "passkey challenge expired"));
        };
        let webauthn = rp(&origin, db)?;
        let invalid = || error(Status::UNAUTHORIZED, "passkey could not be verified");
        let (uuid, credential) = webauthn
            .identify_discoverable_authentication(&payload.response)
            .map_err(|_| invalid())?;
        let credential = URL_SAFE_NO_PAD.encode(credential);
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (key_id, user_id, serialized): (String, String, String) = tx
            .query_row(
                "SELECT id,user_id,public_key FROM passkeys WHERE credential_id=?1",
                [&credential],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?
            .ok_or_else(invalid)?;
        let serialized = serialized.strip_prefix(KEY_PREFIX).ok_or_else(invalid)?;
        let mut key: Passkey = serde_json::from_str(serialized)?;
        if uuid != handle(app, &user_id) {
            return Err(invalid());
        }
        let result = webauthn
            .finish_discoverable_authentication(
                &payload.response,
                state,
                &[DiscoverableKey::from(&key)],
            )
            .map_err(|_| invalid())?;
        let user = LoginUser::lookup(&tx, &user_id, true)?.ok_or_else(invalid)?;
        ensure_can_login(&tx, &user)?;
        key.update_credential(&result).ok_or_else(invalid)?;
        let serialized = format!("{KEY_PREFIX}{}", serde_json::to_string(&key)?);
        tx.execute(
            "UPDATE passkeys SET last_used_at=?1,counter=?2,public_key=?3 WHERE id=?4",
            params![iso_now(), result.counter(), serialized, key_id],
        )?;
        let response = session(app, &tx, &req, &user_id, false)?;
        tx.commit()?;
        Ok(response)
    })
    .await
}

async fn remove(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(id): Path<String>,
) -> HttpResult {
    let identity = require_session(&req)?.clone();
    app.run(move |_, db| {
        if db.execute(
            "DELETE FROM passkeys WHERE id=?1 AND user_id=?2",
            params![id, identity.id],
        )? != 1
        {
            return Err(error(Status::NOT_FOUND, "passkey not found"));
        }
        Ok(json_body(json!({"ok":true})))
    })
    .await
}
