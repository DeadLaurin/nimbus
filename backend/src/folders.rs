use axum::{
    Extension, Json, Router,
    extract::{Path, State},
    http::StatusCode as Status,
    response::IntoResponse,
    routing::get,
};
use rusqlite::{Connection, TransactionBehavior, params};
use serde_json::{Value, json};

use crate::{
    auth::{self, Identity},
    public::{Folder, encode},
    security,
    server::{
        App, AppState, HttpError, HttpResult, RequestInfo, error, iso_at, iso_now, json_body,
        now_ms, number_setting, parse_date,
    },
};

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/folders", get(list).post(create))
        .route(
            "/api/folders/{id}",
            axum::routing::patch(update).delete(remove),
        )
}

fn serialized(
    app: &AppState,
    db: &Connection,
    req: &RequestInfo,
    folder: &Folder,
) -> anyhow::Result<Value> {
    let (files, bytes): (i64, i64) = db.query_row(
        "SELECT count(*),coalesce(sum(size),0) FROM files
         WHERE folder_id=?1 AND quarantined=0 AND (expires_at IS NULL OR expires_at>?2)",
        params![folder.id, iso_now()],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let state = folder.drop_state(db)?;
    let base = app.site_url(db, req)?;
    let upload = folder
        .enabled
        .then_some(folder.token.as_deref())
        .flatten()
        .filter(|s| !s.is_empty());
    let enabled = upload.is_some();
    let closed = if enabled {
        state.reason.map(|(code, _)| code)
    } else {
        Some("off")
    };
    Ok(json!({
        "id":folder.id,"name":folder.name,"color":folder.color,"files":files,"bytes":bytes,
        "isPublic":folder.public,"publicUrl":folder.public.then(||format!("{base}/f/{}",encode(&folder.id))),
        "publicUpload":enabled,"uploadUrl":upload.map(|token|format!("{base}/d/{}",encode(token))),
        "uploadClosesAt":folder.closes,"uploadMaxFiles":folder.max,"uploadFiles":state.used,
        "uploadOpen":enabled&&state.reason.is_none(),"uploadClosedReason":closed,
        "uploadMaxUploadBytes":number_setting(db,"folder_public_upload_max_bytes",0)?,"createdAt":folder.created_at,
    }))
}

fn owned(db: &Connection, id: &str, identity: &Identity) -> Result<Folder, HttpError> {
    Folder::lookup(db, id, false)?
        .filter(|folder| folder.owner == identity.id || identity.admin)
        .ok_or_else(|| error(Status::NOT_FOUND, "folder not found"))
}

async fn list(State(app): State<App>, Extension(req): Extension<RequestInfo>) -> HttpResult {
    let identity = auth::require_user(&req)?.clone();
    app.run(move |app, db| {
        let mut stmt =
            db.prepare("SELECT id FROM folders WHERE user_id=?1 ORDER BY created_at ASC")?;
        let ids = stmt
            .query_map([identity.id], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let folders = ids
            .into_iter()
            .map(|id| {
                let folder = Folder::lookup(db, &id, false)?
                    .ok_or_else(|| anyhow::anyhow!("folder disappeared while listing"))?;
                serialized(app, db, &req, &folder)
            })
            .collect::<anyhow::Result<Vec<_>>>()?;
        Ok(json_body(json!({"folders":folders})))
    })
    .await
}

async fn create(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Json(body): Json<Value>,
) -> HttpResult {
    let identity = auth::require_user(&req)?.clone();
    let name: String = body["name"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .chars()
        .take(48)
        .collect();
    if name.is_empty() {
        return Err(error(Status::BAD_REQUEST, "folder name is required"));
    }
    app.run(move |app, db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM folders WHERE user_id=?1 AND lower(name)=lower(?2))",
            params![identity.id, name],
            |r| r.get::<_, bool>(0),
        )? {
            return Err(error(
                Status::CONFLICT,
                "a folder with that name already exists",
            ));
        }
        let color = body["color"]
            .as_str()
            .filter(|color| ["amber", "sky", "green", "rose", "violet"].contains(color))
            .unwrap_or("amber");
        let id = security::random_id(8);
        tx.execute(
            "INSERT INTO folders (id,user_id,name,color,created_at) VALUES (?1,?2,?3,?4,?5)",
            params![id, identity.id, name, color, iso_now()],
        )?;
        let folder = owned(&tx, &id, &identity)?;
        let value = serialized(app, &tx, &req, &folder)?;
        tx.commit()?;
        Ok((Status::CREATED, Json(json!({"folder":value}))).into_response())
    })
    .await
}

fn on(value: &Value) -> bool {
    value == true || value == 1 || value == "true"
}

async fn update(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HttpResult {
    let identity = auth::require_user(&req)?.clone();
    app.run(move |app,db| {
        let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut folder=owned(&tx,&id,&identity)?;
        let keys=["isPublic","publicUpload","uploadClosesAt","uploadMaxFiles","rotateUploadToken"];
        if !keys.iter().any(|key|body.get(*key).is_some()) {
            return Err(error(Status::BAD_REQUEST,"no folder settings supplied"));
        }
        if let Some(value)=body.get("isPublic") {folder.public=on(value);}
        if let Some(value)=body.get("uploadMaxFiles") {
            let requested=value.as_i64().or_else(||value.as_str().and_then(|n|n.parse().ok())).unwrap_or(0).max(0);
            let ceiling=number_setting(&tx,"folder_public_upload_max_files",0)?;
            folder.max=if ceiling>0 && (requested==0 || requested>ceiling) {ceiling} else {requested};
        }
        if let Some(value)=body.get("uploadClosesAt") {
            folder.closes=if value.is_null() || value=="" {None} else {
                let timestamp=value.as_str().and_then(parse_date).ok_or_else(||error(Status::BAD_REQUEST,"uploadClosesAt must be a valid date"))?;
                let days=number_setting(&tx,"folder_public_upload_max_days",0)?.clamp(0,36_500);
                if days>0 && timestamp>now_ms()+days*86_400_000 {
                    let unit=if days==1 {"day"} else {"days"};
                    return Err(error(Status::BAD_REQUEST,format!("upload links may stay open for at most {days} {unit}")));
                }
                Some(iso_at(timestamp))
            };
        }
        if let Some(value)=body.get("publicUpload") {
            folder.enabled=on(value);
            if folder.enabled {
                if folder.token.is_none() {folder.token=Some(format!("drp_{}",security::random_id(24)));}
                if folder.created.is_none() {folder.created=Some(iso_now());}
            } else {
                folder.token=None;
                folder.created=None;
                folder.closes=None;
            }
        }
        if on(&body["rotateUploadToken"]) {
            if !folder.enabled {return Err(error(Status::BAD_REQUEST,"enable public uploads before rotating the link"));}
            folder.token=Some(format!("drp_{}",security::random_id(24)));
            folder.created=Some(iso_now());
        }
        tx.execute("UPDATE folders SET is_public=?1,public_upload_enabled=?2,public_upload_token=?3,public_upload_closes_at=?4,
              public_upload_max_files=?5,public_upload_created_at=?6 WHERE id=?7",
            params![folder.public,folder.enabled,folder.token,folder.closes,folder.max,folder.created,id])?;
        let value=serialized(app,&tx,&req,&folder)?;
        tx.commit()?;
        Ok(json_body(json!({"folder":value})))
    }).await
}

async fn remove(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Path(id): Path<String>,
) -> HttpResult {
    let identity = auth::require_user(&req)?.clone();
    app.run(move |_, db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        owned(&tx, &id, &identity)?;
        tx.execute("DELETE FROM folders WHERE id=?1", [id])?;
        tx.commit()?;
        Ok(json_body(json!({"ok":true})))
    })
    .await
}
