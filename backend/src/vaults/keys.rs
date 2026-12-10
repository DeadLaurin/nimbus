use axum::{
    Extension, Json, Router,
    extract::{Path, Query, Request, State},
    http::StatusCode as Status,
    response::IntoResponse,
    routing::get,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rusqlite::{Connection, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use subtle::ConstantTimeEq;

use crate::{
    auth::{self, Identity},
    security,
    server::{
        App, HttpError, HttpResult, RequestInfo, error, iso_at, iso_now, json_body, now_ms, setting,
    },
};

use super::{
    access::{self, Action, Credential},
    ops,
};

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/storage/vaults/{vault}/keys", get(list).post(create))
        .route(
            "/api/storage/vaults/{vault}/keys/{key}",
            axum::routing::delete(revoke),
        )
        .route(
            "/api/storage/vaults/{vault}/entries/{entry}/share",
            axum::routing::post(share),
        )
        .route("/api/storage/download", get(signed_download))
}

fn owner(db: &Connection, req: &RequestInfo, vault: &str) -> Result<access::Grant, HttpError> {
    let identity = auth::require_session(req)?.clone();
    let grant = access::grant(db, &Credential::Session(identity), vault)?;
    grant.check("", Action::Manage)?;
    Ok(grant)
}

async fn list(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(vault): Path<String>,
) -> HttpResult {
    app.run(move |_,db| {
        let grant=owner(db,&req,&vault)?;
        let mut stmt=db.prepare("SELECT id,name,key_prefix,path_prefix,can_read,can_write,can_delete,expires_at,last_used_at,created_at
            FROM storage_keys WHERE vault_id=?1 AND user_id=?2 AND revoked_at IS NULL ORDER BY created_at DESC")?;
        let rows=stmt.query_map(params![vault,grant.actor],|row|Ok(json!({
            "id":row.get::<_,String>(0)?,"name":row.get::<_,String>(1)?,"keyPrefix":row.get::<_,String>(2)?,
            "pathPrefix":row.get::<_,String>(3)?,"read":row.get::<_,bool>(4)?,"write":row.get::<_,bool>(5)?,"delete":row.get::<_,bool>(6)?,
            "expiresAt":row.get::<_,Option<i64>>(7)?.map(iso_at),"lastUsedAt":row.get::<_,Option<String>>(8)?,"createdAt":row.get::<_,String>(9)?,
        })))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(json_body(json!({"keys":rows})))
    }).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewKey {
    name: String,
    #[serde(default)]
    path_prefix: String,
    #[serde(default)]
    read: bool,
    #[serde(default)]
    write: bool,
    #[serde(default)]
    delete: bool,
    expires_in_hours: Option<i64>,
}

async fn create(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(vault): Path<String>,
    Json(input): Json<NewKey>,
) -> HttpResult {
    let name = input.name.trim().to_owned();
    if name.is_empty() || name.len() > 120 || name.chars().any(char::is_control) {
        return Err(error(
            Status::BAD_REQUEST,
            "Connection name must contain 1 to 120 bytes",
        ));
    }
    let prefix = input.path_prefix.trim_matches('/').to_owned();
    ops::validate(&prefix, true)?;
    if !(input.read || input.write || input.delete) {
        return Err(error(
            Status::BAD_REQUEST,
            "Select at least one key permission",
        ));
    }
    let expires = input
        .expires_in_hours
        .map(|hours| {
            if (1..=8760).contains(&hours) {
                Ok(now_ms() + 3_600_000 * hours)
            } else {
                Err(error(
                    Status::BAD_REQUEST,
                    "key expiry must be between 1 hour and 1 year",
                ))
            }
        })
        .transpose()?;
    app.run(move |_,db| {
        let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let grant=owner(&tx,&req,&vault)?;
        let id=ops::hex_id();
        let secret=format!("nmb_st_{}",security::random_id(32));
        let key_prefix=&secret[..15];
        let created=iso_now();
        tx.execute("INSERT INTO storage_keys (id,vault_id,user_id,name,key_prefix,key_hash,path_prefix,can_read,can_write,can_delete,expires_at,created_at)
            VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
            params![id,vault,grant.actor,name,key_prefix,security::hash_token(&secret),prefix,input.read,input.write,input.delete,expires,created])?;
        access::audit(&tx,&grant,&req,"vault.key.create",&prefix,json!({"keyId":id}))?;
        tx.commit()?;
        Ok((Status::CREATED,Json(json!({"key":{
            "id":id,"name":name,"keyPrefix":key_prefix,"secret":secret,"pathPrefix":prefix,"read":input.read,
            "write":input.write,"delete":input.delete,"expiresAt":expires.map(iso_at),"createdAt":created,"lastUsedAt":Value::Null,
        }}))).into_response())
    }).await
}

async fn revoke(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path((vault, id)): Path<(String, String)>,
) -> HttpResult {
    app.run(move |_,db| {
        let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let grant=owner(&tx,&req,&vault)?;
        if tx.execute("UPDATE storage_keys SET revoked_at=?1 WHERE id=?2 AND vault_id=?3 AND user_id=?4 AND revoked_at IS NULL",
            params![iso_now(),id,vault,grant.actor])?==0 {
            return Err(error(Status::NOT_FOUND,"connection key not found"));
        }
        access::audit(&tx,&grant,&req,"vault.key.revoke","",json!({"keyId":id}))?;
        tx.commit()?;
        Ok(Status::NO_CONTENT.into_response())
    }).await
}

#[derive(Deserialize, Serialize)]
struct Link {
    user: String,
    vault: String,
    entry: String,
    etag: String,
    until: i64,
}

fn signature(secret: &str, encoded: &str) -> String {
    URL_SAFE_NO_PAD.encode(security::hmac_bytes(
        secret,
        &format!("vault-download:{encoded}"),
    ))
}

async fn share(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path((vault, id)): Path<(String, String)>,
    Json(input): Json<Value>,
) -> HttpResult {
    let identity = auth::require_session(&req)?.clone();
    let seconds = input["expiresInSeconds"].as_i64().unwrap_or(900);
    if !(60..=3600).contains(&seconds) {
        return Err(error(
            Status::BAD_REQUEST,
            "link expiry must be between 1 minute and 1 hour",
        ));
    }
    app.run(move |app, db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let grant = access::grant(&tx, &Credential::Session(identity), &vault)?;
        if grant.role == "viewer" {
            return Err(error(
                Status::FORBIDDEN,
                "only Vault editors and owners may create temporary links",
            ));
        }
        let entry = ops::by_id(&tx, &vault, &id)?;
        ops::read_check(&grant, &entry)?;
        if entry.directory {
            return Err(error(Status::BAD_REQUEST, "temporary links require a file"));
        }
        if setting(&tx, "lockdown")?.as_deref() == Some("1") {
            return Err(error(
                Status::FORBIDDEN,
                "temporary links are disabled during lockdown",
            ));
        }
        let until = now_ms() + 1000 * seconds;
        let token = Link {
            user: grant.actor.clone(),
            vault,
            entry: id,
            etag: entry.etag,
            until,
        };
        let encoded = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&token)?);
        let sig = signature(&app.secret, &encoded);
        let href = format!(
            "{}/api/storage/download?token={encoded}.{sig}",
            app.site_url(&tx, &req)?
        );
        access::audit(
            &tx,
            &grant,
            &req,
            "vault.share",
            &entry.path,
            json!({"expiresAt":iso_at(until)}),
        )?;
        tx.commit()?;
        Ok(json_body(json!({"url":href,"expiresAt":iso_at(until)})))
    })
    .await
}

#[derive(Deserialize)]
struct Download {
    token: String,
}

async fn signed_download(
    State(app): State<App>,
    Query(query): Query<Download>,
    request: Request,
) -> HttpResult {
    let rejected = || {
        error(
            Status::NOT_FOUND,
            "temporary Vault link is invalid or expired",
        )
    };
    if query.token.len() > 2048 {
        return Err(rejected());
    }
    let (encoded, sig) = query.token.split_once('.').ok_or_else(rejected)?;
    let expected = signature(&app.secret, encoded);
    if !bool::from(expected.as_bytes().ct_eq(sig.as_bytes())) {
        return Err(rejected());
    }
    let token: Link =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(encoded).map_err(|_| rejected())?)
            .map_err(|_| rejected())?;
    if token.until <= now_ms() {
        return Err(rejected());
    }
    let entry = app
        .run(move |_, db| {
            if setting(db, "lockdown")?.as_deref() == Some("1") {
                return Err(rejected());
            }
            let identity = Identity {
                id: token.user,
                admin: false,
                must_change: false,
                session: false,
            };
            let grant = access::grant(db, &Credential::Session(identity), &token.vault)
                .map_err(|_| rejected())?;
            let entry = ops::by_id(db, &token.vault, &token.entry).map_err(|_| rejected())?;
            if grant.role == "viewer"
                || !grant.allows(&entry.path, Action::Read)
                || entry.etag != token.etag
            {
                return Err(rejected());
            }
            Ok(entry)
        })
        .await?;
    ops::serve_blob(&app, entry, request, false).await
}
