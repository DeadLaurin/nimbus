use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom},
    path::PathBuf,
    sync::{Arc, Mutex},
};

use axum::{
    Extension,
    extract::{Request, State},
    http::{HeaderMap, StatusCode as Status},
    response::Response,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::json;
use tempfile::NamedTempFile;

use super::{
    Incoming, MULTIPART_SLACK, Options, Published, Source, UploadTarget, allow_size, context,
    options, prepare, read_parts, response, save,
};
use crate::{
    auth, media, security,
    server::{
        App, AppState, HttpError, HttpResult, RequestInfo, error, header_str, iso_at, iso_now,
        json_body, now_ms, setting,
    },
};

const TTL: i64 = 30 * 60 * 1000;

#[derive(Clone, Copy)]
struct Range {
    start: i64,
    end: i64,
    total: i64,
}

impl Range {
    fn parse(headers: &HeaderMap) -> Result<Self, HttpError> {
        let invalid = || {
            error(
                Status::BAD_REQUEST,
                "invalid content-range, expected bytes start-end/total",
            )
        };
        let value = header_str(headers, "content-range")
            .strip_prefix("bytes ")
            .ok_or_else(invalid)?;
        let (range, total) = value.split_once('/').ok_or_else(invalid)?;
        let (start, end) = range.split_once('-').ok_or_else(invalid)?;
        let parse = |value: &str| value.parse::<i64>().map_err(|_| invalid());
        let range = Self {
            start: parse(start)?,
            end: parse(end)?,
            total: parse(total)?,
        };
        if range.start < 0
            || range.end < range.start
            || range.total <= range.end
            || range.total > 9_007_199_254_740_991
        {
            return Err(error(Status::BAD_REQUEST, "invalid content-range"));
        }
        let declared = header_str(headers, "x-zipline-p-content-length");
        if !declared.is_empty() && declared.parse::<i64>().ok() != Some(range.total) {
            return Err(error(
                Status::BAD_REQUEST,
                "declared length does not match content-range",
            ));
        }
        if options::truth(header_str(headers, "x-zipline-p-lastchunk")) && !range.final_chunk() {
            return Err(error(
                Status::BAD_REQUEST,
                "last chunk must end at total size - 1",
            ));
        }
        Ok(range)
    }
    fn final_chunk(self) -> bool {
        self.end + 1 == self.total
    }
}

struct Pending {
    id: String,
    user: String,
    name: String,
    mime: String,
    total: i64,
    received: i64,
    path: PathBuf,
    options: Options,
}

impl Pending {
    fn load(db: &Connection, hash: &str) -> Result<Self, HttpError> {
        let pending=db.query_row(
            "SELECT id,user_id,filename,mime,total,received,path,headers,expires_at FROM partial_uploads WHERE token_hash=?1",
            [hash],|r| {
                let headers:String=r.get(7)?;
                let options=serde_json::from_str(&headers).map_err(|error|
                    rusqlite::Error::FromSqlConversionFailure(7,rusqlite::types::Type::Text,Box::new(error)))?;
                Ok((Self {id:r.get(0)?,user:r.get(1)?,name:r.get(2)?,mime:r.get(3)?,total:r.get(4)?,received:r.get(5)?,
                    path:PathBuf::from(r.get::<_,String>(6)?),options}, r.get::<_,i64>(8)?))
            }
        ).optional()?;
        let (pending, expires) = pending
            .ok_or_else(|| error(Status::GONE, "partial upload expired or token already used"))?;
        if expires <= now_ms() {
            return Err(error(Status::GONE, "partial upload expired"));
        }
        Ok(pending)
    }

    fn validate(&self, owner: &super::Owner, range: Range) -> Result<(), HttpError> {
        if self.user != owner.id || owner.public != self.options.public_upload {
            return Err(error(
                Status::FORBIDDEN,
                "partial upload belongs to another account",
            ));
        }
        if range.start != self.received {
            return Err(error(
                Status::BAD_REQUEST,
                format!(
                    "unexpected chunk offset: expected {}, received {}",
                    self.received, range.start
                ),
            ));
        }
        if range.total != self.total {
            return Err(error(
                Status::BAD_REQUEST,
                "total size changed during partial upload",
            ));
        }
        Ok(())
    }

    fn path(&self, app: &AppState) -> Result<PathBuf, HttpError> {
        let path = self.path.canonicalize()?;
        if !path.starts_with(app.data.join("partials")) || !path.metadata()?.is_file() {
            return Err(
                anyhow::anyhow!("partial upload path is outside its data directory").into(),
            );
        }
        Ok(path)
    }
}

struct Lock {
    key: String,
    active: Arc<Mutex<HashSet<String>>>,
}

impl Lock {
    fn take(active: Arc<Mutex<HashSet<String>>>, key: String) -> Result<Self, HttpError> {
        if !active.lock().unwrap().insert(key.clone()) {
            return Err(error(
                Status::CONFLICT,
                "another chunk is currently being processed",
            ));
        }
        Ok(Self { key, active })
    }
}

impl Drop for Lock {
    fn drop(&mut self) {
        self.active.lock().unwrap().remove(&self.key);
    }
}

fn token() -> String {
    format!("pc_{}", security::random_id(24))
}

fn partial_response(token: String, range: Range) -> Response {
    json_body(
        json!({"files":[],"partialSuccess":true,"partialToken":token,"received":range.end+1,"total":range.total}),
    )
}

pub(super) async fn receive(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    request: Request,
) -> HttpResult {
    let _slot = app.upload_slots.acquire().await?;
    let headers = request.headers().clone();
    let range = match Range::parse(&headers) {
        Ok(range) => range,
        Err(err) => {
            super::drain_small_body(request).await;
            return Err(err);
        }
    };
    let raw_token = header_str(&headers, "x-zipline-p-token").trim();
    if raw_token.is_empty() && range.start != 0 {
        super::drain_small_body(request).await;
        return Err(error(
            Status::BAD_REQUEST,
            "the first chunk must start at byte 0",
        ));
    }
    let previous = (!raw_token.is_empty()).then(|| security::hash_token(raw_token));
    let _lock = match previous
        .as_ref()
        .map(|hash| Lock::take(app.partial_uploads.clone(), hash.clone()))
        .transpose()
    {
        Ok(lock) => lock,
        Err(err) => {
            super::drain_small_body(request).await;
            return Err(err);
        }
    };
    let who = req.clone();
    let prior = previous.clone();
    let max = match app
        .run(move |app, db| {
            let owner = context(app, db, &who, &Source::Upload)?;
            let pending = prior
                .as_deref()
                .map(|hash| Pending::load(db, hash))
                .transpose()?;
            if let Some(pending) = &pending {
                pending.validate(&owner, range)?;
            }
            allow_size(
                db,
                &owner,
                range.total,
                pending.as_ref().map(|pending| pending.id.as_str()),
            )?;
            Ok(owner.max.min(64 * 1024 * 1024))
        })
        .await
    {
        Ok(max) => max,
        Err(err) => {
            super::drain_small_body(request).await;
            return Err(err);
        }
    };
    let expected = range.end - range.start + 1;
    if expected > max {
        super::drain_small_body(request).await;
        return Err(error(
            Status::PAYLOAD_TOO_LARGE,
            "chunk size exceeds the server limit",
        ));
    }
    let (mut parts, form_encrypt) =
        read_parts(&app, request, max, 1, expected + MULTIPART_SLACK).await?;
    let file = parts
        .pop()
        .ok_or_else(|| error(Status::BAD_REQUEST, "no chunk provided"))?;
    if file.size != expected {
        return Err(error(
            Status::BAD_REQUEST,
            format!(
                "chunk size mismatch: content-range declares {expected} bytes, received {}",
                file.size
            ),
        ));
    }

    let _media = if range.final_chunk() {
        Some(app.media_slots.acquire().await?)
    } else {
        None
    };
    app.run(move |app,db| {
        let pending=previous.as_deref().map(|hash|Pending::load(db,hash)).transpose()?;
        let owner=context(app,db,&req,&Source::Upload)?;
        allow_size(db,&owner,range.total,pending.as_ref().map(|p|p.id.as_str()))?;

        if let Some(pending)=pending {
            pending.validate(&owner,range)?;
            let path=pending.path(app)?;
            if !range.final_chunk() {
                let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let checked=Pending::load(&tx,previous.as_deref().unwrap())?;
                checked.validate(&owner,range)?;
                let mut output=OpenOptions::new().write(true).open(&path)?;
                if output.metadata()?.len()<pending.received as u64 {
                    return Err(error(Status::CONFLICT,"partial upload data is incomplete; restart the upload"));
                }
                // Restore the committed prefix if a request died after appending but before rotating its token.
                output.set_len(pending.received as u64)?;
                output.seek(SeekFrom::Start(pending.received as u64))?;
                io::copy(&mut File::open(file.staged.path())?,&mut output)?;
                output.sync_all()?;
                let token=token();
                tx.execute("UPDATE partial_uploads SET received=?1,token_hash=?2,expires_at=?3 WHERE id=?4",
                    params![range.end+1,security::hash_token(&token),now_ms()+TTL,pending.id])?;
                tx.commit()?;
                return Ok(partial_response(token,range));
            }
            // Work on a private copy. If decoding, quota checks, or publishing fails, the old token and bytes remain resumable.
            let mut assembled=NamedTempFile::new_in(app.data.join("tmp"))?;
            let n=io::copy(&mut File::open(&path)?.take(pending.received as u64),assembled.as_file_mut())?;
            if n!=pending.received as u64 {return Err(error(Status::CONFLICT,"partial upload data is incomplete; restart the upload"));}
            io::copy(&mut File::open(file.staged.path())?,assembled.as_file_mut())?;
            let item=Incoming{name:pending.name.clone(),mime:pending.mime.clone(),size:range.total,staged:assembled};
            let ext=pending.options.file_extension(&item.name,&item.mime);
            media::check_blocked(item.staged.path(),&setting(db,"blocked_file_types")?.unwrap_or_default(),&item.mime,&ext)?;
            let item=prepare(app,item,&pending.options)?;
            let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let owner=context(app,&tx,&req,&Source::Upload)?;
            let checked=Pending::load(&tx,previous.as_deref().unwrap())?;
            checked.validate(&owner,range)?;
            let mut published=Published::new();
            let saved=save(app,&tx,UploadTarget {req:&req,owner:&owner,options:&pending.options},item,Some(&pending.id),&mut published)?;
            tx.execute("DELETE FROM partial_uploads WHERE id=?1",[pending.id])?;
            published.sync()?;
            tx.commit()?;
            published.keep();
            if let Err(err)=fs::remove_file(path) {eprintln!("could not remove completed partial upload: {err}");}
            return Ok(response(vec![saved],&pending.options));
        }

        let name=header_str(&headers,"x-zipline-p-filename");
        let name=if name.is_empty() {file.name} else {options::safe_name(name)};
        let supplied=header_str(&headers,"x-zipline-p-content-type");
        let mime=options::mime(&name,if supplied.is_empty() {&file.mime} else {supplied});
        let file=Incoming{name,mime,..file};
        let default=req.user.as_ref().map(|u|auth::public_preferences(db,&u.id)).transpose()?
            .is_some_and(|prefs|prefs["encrypt_uploads"]==true);
        let mut options=Options::from_headers(&headers,owner.public,default)?;
        if !headers.contains_key("x-nimbus-encrypt") && let Some(value)=form_encrypt {options.encrypted=value;}
        let ext=options.file_extension(&file.name,&file.mime);
        media::check_blocked(file.staged.path(),&setting(db,"blocked_file_types")?.unwrap_or_default(),&file.mime,&ext)?;
        if range.final_chunk() {
            let item=prepare(app,file,&options)?;
            let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let owner=context(app,&tx,&req,&Source::Upload)?;
            if owner.public!=options.public_upload {return Err(error(Status::CONFLICT,"upload permissions changed; retry the request"));}
            let mut published=Published::new();
            let saved=save(app,&tx,UploadTarget {req:&req,owner:&owner,options:&options},item,None,&mut published)?;
            published.sync()?;
            tx.commit()?;
            published.keep();
            return Ok(response(vec![saved],&options));
        }

        let id=security::random_id(12);
        let token=token();
        let path=app.data.join("partials").join(format!("{id}.part"));
        let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let owner=context(app,&tx,&req,&Source::Upload)?;
        if owner.public!=options.public_upload {return Err(error(Status::CONFLICT,"upload permissions changed; retry the request"));}
        allow_size(&tx,&owner,range.total,None)?;
        let mut published=Published::new();
        published.add(&file.staged,&path)?;
        tx.execute("INSERT INTO partial_uploads (id,token_hash,user_id,filename,mime,ext,total,received,path,headers,created_at,expires_at)
            VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
            params![id,security::hash_token(&token),owner.id,file.name,file.mime,ext,range.total,range.end+1,
                path.to_str(),serde_json::to_string(&options)?,iso_now(),now_ms()+TTL])?;
        published.sync()?;
        tx.commit()?;
        published.keep();
        Ok(partial_response(token,range))
    }).await
}

pub(super) async fn incomplete(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
) -> HttpResult {
    app.run(move |app,db| {
        let owner=context(app,db,&req,&Source::Upload)?;
        if owner.public {return Err(error(Status::FORBIDDEN,"incomplete uploads require an account"));}
        let mut stmt=db.prepare("SELECT id,filename,mime,total,received,created_at,expires_at FROM partial_uploads
            WHERE user_id=?1 AND expires_at>?2 AND coalesce(json_extract(headers,'$.publicUpload'),0)=0 ORDER BY created_at DESC")?;
        let rows=stmt.query_map(params![owner.id,now_ms()],|r| {
            let total:i64=r.get(3)?;
            let received:i64=r.get(4)?;
            let percent=if total>0 {((received as f64/total as f64)*100.0).round() as i64} else {0};
            Ok(json!({"id":r.get::<_,String>(0)?,"filename":r.get::<_,String>(1)?,"mime":r.get::<_,String>(2)?,
                "total":total,"received":received,"percent":percent,"status":"PROCESSING","createdAt":r.get::<_,String>(5)?,
                "expiresAt":iso_at(r.get::<_,i64>(6)?)}))
        })?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(json_body(json!({"files":rows})))
    }).await
}
