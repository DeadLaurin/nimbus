use axum::{
    Extension, Json, Router,
    extract::{Path, State},
    http::StatusCode as Status,
    response::IntoResponse,
    routing::get,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};

use super::access::{self, Action, Credential, Grant};
use crate::{
    auth,
    server::{App, HttpError, HttpResult, RequestInfo, error, iso_now, json_body},
};

pub fn routes() -> Router<App> {
    Router::new()
        .route(
            "/api/storage/vaults/{vault}/members",
            get(list).post(assign),
        )
        .route(
            "/api/storage/vaults/{vault}/members/{user}",
            axum::routing::delete(revoke),
        )
}

fn owner(db: &Connection, req: &RequestInfo, vault: &str) -> Result<Grant, HttpError> {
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
        owner(db,&req,&vault)?;
        let mut stmt=db.prepare(
            "SELECT u.id,u.username,u.display_name,'owner',1 FROM storage_vaults v JOIN users u ON u.id=v.owner_id WHERE v.id=?1
             UNION ALL
             SELECT u.id,u.username,u.display_name,a.role,0
             FROM storage_acl a JOIN users u ON a.user_id=u.id JOIN storage_vaults v ON v.id=a.vault_id
             WHERE a.vault_id=?1 AND u.id<>v.owner_id ORDER BY 5 DESC, 2"
        )?;
        let rows=stmt.query_map([&vault],|r|Ok(json!({
            "id":r.get::<_,String>(0)?,"username":r.get::<_,String>(1)?,"displayName":r.get::<_,Option<String>>(2)?,
            "role":r.get::<_,String>(3)?,"vaultOwner":r.get::<_,bool>(4)?,
        })))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(json_body(json!({"members":rows})))
    }).await
}

#[derive(Deserialize)]
struct Member {
    username: String,
    role: String,
}

async fn assign(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(vault): Path<String>,
    Json(member): Json<Member>,
) -> HttpResult {
    if !matches!(member.role.as_str(), "viewer" | "editor" | "owner") {
        return Err(error(Status::BAD_REQUEST, "invalid Vault role"));
    }
    app.run(move |_,db| {
        let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let grant=owner(&tx,&req,&vault)?;
        let user:Option<(String,String,Option<String>)>=tx.query_row(
            "SELECT id,username,display_name FROM users WHERE lower(username)=lower(?1) AND status='active'",
            [member.username.trim()],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))
        ).optional()?;
        let (id,username,display)=user.ok_or_else(||error(Status::NOT_FOUND,"Nimbus account not found"))?;
        let primary:String=tx.query_row("SELECT owner_id FROM storage_vaults WHERE id=?1",[&vault],|r|r.get(0))?;
        if id==primary {return Err(error(Status::CONFLICT,"the primary owner already has access"));}
        tx.execute("INSERT INTO storage_acl (vault_id,user_id,role,created_at) VALUES (?1,?2,?3,?4)
            ON CONFLICT(vault_id,user_id) DO UPDATE SET role=excluded.role",
            params![vault,id,member.role,iso_now()])?;
        access::audit(&tx,&grant,&req,"vault.member.assign","",json!({"userId":id,"role":member.role}))?;
        tx.commit()?;
        Ok(json_body(json!({"member":{"id":id,"username":username,"displayName":display,"role":member.role,"vaultOwner":false}})))
    }).await
}

async fn revoke(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path((vault, user)): Path<(String, String)>,
) -> HttpResult {
    app.run(move |_,db| {
        let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let grant=owner(&tx,&req,&vault)?;
        if tx.execute("DELETE FROM storage_acl WHERE vault_id=?1 AND user_id=?2",params![vault,user])?==0 {
            return Err(error(Status::NOT_FOUND,"Vault member not found"));
        }
        // Revocation also invalidates the member's keys, including if access is granted again later.
        tx.execute("UPDATE storage_keys SET revoked_at=?1 WHERE vault_id=?2 AND user_id=?3 AND revoked_at IS NULL",
            params![iso_now(),vault,user])?;
        access::audit(&tx,&grant,&req,"vault.member.revoke","",json!({"userId":user,"role":Value::Null}))?;
        tx.commit()?;
        Ok(Status::NO_CONTENT.into_response())
    }).await
}
