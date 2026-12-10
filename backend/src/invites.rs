use axum::{
    Extension, Json, Router,
    extract::{Path, State},
    http::StatusCode as Status,
    response::IntoResponse,
    routing::{delete, get, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

use crate::{
    auth::{account_input, require_session, session},
    public::encode,
    security,
    server::{
        App, HttpError, HttpResult, RequestInfo, error, iso_at, iso_now, json_body, now_ms,
        number_setting, parse_date, setting,
    },
};

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/invites/{code}", get(details))
        .route("/api/invites/{code}/register", post(register))
        .route("/api/admin/invites", get(list).post(create))
        .route("/api/admin/invites/{id}", delete(revoke))
}

struct Invite {
    id: String,
    code: String,
    creator: String,
    note: Option<String>,
    uses: i64,
    max: i64,
    expires: Option<String>,
    revoked: Option<String>,
    created: String,
}

impl Invite {
    const FIELDS: &str =
        "id, code, created_by, note, uses, max_uses, expires_at, revoked_at, created_at";
    fn read(r: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: r.get(0)?,
            code: r.get(1)?,
            creator: r.get(2)?,
            note: r.get(3)?,
            uses: r.get(4)?,
            max: r.get(5)?,
            expires: r.get(6)?,
            revoked: r.get(7)?,
            created: r.get(8)?,
        })
    }

    fn lookup(db: &Connection, code: &str) -> anyhow::Result<Option<Self>> {
        Ok(db
            .query_row(
                &format!("SELECT {} FROM invites WHERE code=?1", Self::FIELDS),
                [code.trim()],
                Self::read,
            )
            .optional()?)
    }

    fn unavailable(&self, locked: bool, enabled: bool) -> Option<&'static str> {
        if self.revoked.is_some() {
            Some("Invite was revoked")
        } else if self
            .expires
            .as_deref()
            .and_then(parse_date)
            .is_some_and(|date| date <= now_ms())
        {
            Some("Invite expired")
        } else if self.max > 0 && self.uses >= self.max {
            Some("Invite has no uses left")
        } else if locked {
            Some("Lockdown is active")
        } else if !enabled {
            Some("Registration is disabled")
        } else {
            None
        }
    }

    fn remaining(&self) -> Option<i64> {
        (self.max > 0).then(|| (self.max - self.uses).max(0))
    }

    fn serialized(&self, base: &str, locked: bool, enabled: bool) -> Value {
        let reason = self.unavailable(locked, enabled);
        json!({"id":self.id,"code":self.code,"note":self.note,"uses":self.uses,"maxUses":self.max,"remaining":self.remaining(),
            "expiresAt":self.expires,"revokedAt":self.revoked,"createdAt":self.created,"valid":reason.is_none(),"reason":reason,
            "link":format!("{base}/register/{}",encode(&self.code))})
    }
}

fn flags(db: &Connection) -> anyhow::Result<(bool, bool)> {
    Ok((
        setting(db, "lockdown")?.as_deref() == Some("1"),
        setting(db, "invites_enabled")?.as_deref() != Some("0"),
    ))
}

fn require_admin(req: &RequestInfo) -> Result<&str, HttpError> {
    let identity = require_session(req)?;
    if !identity.admin {
        return Err(error(Status::FORBIDDEN, "administrator access required"));
    }
    Ok(&identity.id)
}

async fn details(State(app): State<App>, Path(code): Path<String>) -> HttpResult {
    app.run(move |_,db| {
        let Some(invite)=Invite::lookup(db,&code)? else {
            return Ok((Status::NOT_FOUND,Json(json!({"valid":false,"error":"Invite not found"}))).into_response());
        };
        let (locked,enabled)=flags(db)?;
        let reason=invite.unavailable(locked,enabled);
        Ok(json_body(json!({"valid":reason.is_none(),"reason":reason,
            "siteName":setting(db,"site_name")?.unwrap_or_else(||"Nimbus".into()),"expiresAt":invite.expires,"remaining":invite.remaining()})))
    }).await
}

fn valid_invite(db: &Connection, code: &str) -> Result<Invite, HttpError> {
    let invite =
        Invite::lookup(db, code)?.ok_or_else(|| error(Status::NOT_FOUND, "Invite not found"))?;
    let (locked, enabled) = flags(db)?;
    if let Some(reason) = invite.unavailable(locked, enabled) {
        return Err(error(Status::FORBIDDEN, reason));
    }
    Ok(invite)
}

async fn register(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(code): Path<String>,
    Json(payload): Json<Value>,
) -> HttpResult {
    app.run(move |app,db| {
        let key=format!("invite-register:{}",req.ip);
        if !app.reserve(&[(key.as_str(),30)]) {return Err(error(Status::TOO_MANY_REQUESTS,"too many attempts, try again later"));}
        valid_invite(db,&code)?;
        let account=account_input(&payload)?;
        let hash=security::hash_password(account.password);
        let id=format!("usr_{}",security::random_id(12));
        let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let invite=valid_invite(&tx,&code)?;
        let clash:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM users WHERE lower(username)=lower(?1))",[account.username],|r|r.get(0))?;
        if clash {return Err(error(Status::CONFLICT,"username is already in use"));}
        let max=number_setting(&tx,"max_users",100)?;
        let total:i64=tx.query_row("SELECT count(*) FROM users",[],|r|r.get(0))?;
        if max>0&&total>=max {return Err(error(Status::CONFLICT,"this instance has reached its account limit"));}
        let now=iso_now();
        tx.execute("INSERT INTO users (id,username,password_hash,role,status,email,display_name,quota_bytes,max_upload_bytes,file_limit,created_by,created_at,updated_at)
            VALUES (?1,?2,?3,'user','active',nullif(?4,''),nullif(?5,''),?6,?7,?8,?9,?10,?10)",
            params![id,account.username,hash,account.email,account.display,number_setting(&tx,"default_quota_bytes",app.quota)?,
                number_setting(&tx,"default_max_upload_bytes",app.max_upload)?,number_setting(&tx,"default_file_limit",app.file_limit)?,invite.creator,now])?;
        tx.execute("UPDATE invites SET uses=uses+1 WHERE id=?1",[invite.id])?;
        let mut response=session(app,&tx,&req,&id,false)?;
        *response.status_mut()=Status::CREATED;
        tx.commit()?;
        Ok(response)
    }).await
}

async fn list(State(app): State<App>, Extension(req): Extension<RequestInfo>) -> HttpResult {
    require_admin(&req)?;
    app.run(move |app, db| {
        let (locked, enabled) = flags(db)?;
        let base = app.site_url(db, &req)?;
        let mut stmt = db.prepare(&format!(
            "SELECT {} FROM invites ORDER BY created_at DESC LIMIT 200",
            Invite::FIELDS
        ))?;
        let rows = stmt
            .query_map([], Invite::read)?
            .map(|r| r.map(|invite| invite.serialized(&base, locked, enabled)))
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(json_body(
            json!({"invites":rows,"enabled":enabled,"lockdown":locked}),
        ))
    })
    .await
}

async fn create(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Json(payload): Json<Value>,
) -> HttpResult {
    let creator = require_admin(&req)?.to_owned();
    app.run(move |app,db| {
        let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (locked,enabled)=flags(&tx)?;
        if locked {return Err(error(Status::LOCKED,"lockdown is active"));}
        if !enabled {return Err(error(Status::BAD_REQUEST,"enable invite-based registration in site settings first"));}
        let max=payload["maxUses"].as_i64().filter(|count|*count!=0).unwrap_or(1).clamp(0,10_000);
        let hours=payload["expiresInHours"].as_i64().filter(|hours|*hours!=0).unwrap_or(168).clamp(1,8760);
        let note:String=payload["note"].as_str().unwrap_or_default().trim().chars().take(160).collect();
        let code=format!("inv_{}",security::random_id(18));
        tx.execute("INSERT INTO invites (id,code,created_by,max_uses,expires_at,note,created_at) VALUES (?1,?2,?3,?4,?5,nullif(?6,''),?7)",
            params![security::random_id(10),code,creator,max,iso_at(now_ms()+hours*3600000),note,iso_now()])?;
        let invite=Invite::lookup(&tx,&code)?.unwrap();
        let result=invite.serialized(&app.site_url(&tx,&req)?,locked,enabled);
        tx.commit()?;
        Ok((Status::CREATED,Json(json!({"invite":result}))).into_response())
    }).await
}

async fn revoke(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(id): Path<String>,
) -> HttpResult {
    require_admin(&req)?;
    app.run(move |_, db| {
        if db.execute(
            "UPDATE invites SET revoked_at=?1 WHERE id=?2",
            params![iso_now(), id],
        )? != 1
        {
            return Err(error(Status::NOT_FOUND, "invite not found"));
        }
        Ok(json_body(json!({"ok":true})))
    })
    .await
}
