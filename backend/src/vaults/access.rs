use axum::http::{HeaderMap, StatusCode as Status};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::{Connection, OptionalExtension, params};

use crate::{
    auth::{self, Identity},
    security,
    server::{HttpError, RequestInfo, error, header_str, iso_now, now_ms, setting},
};

use super::{active, within};

#[derive(Clone)]
pub enum Credential {
    Session(Identity),
    Key(String),
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Read,
    Write,
    Delete,
    Manage,
}

#[derive(Clone)]
pub struct Grant {
    pub actor: String,
    pub role: String,
    pub vault: String,
    pub prefix: String,
    pub encrypted: bool,
    pub quota: i64,
    pub created: String,
    pub key_id: Option<String>,
    can_read: bool,
    can_write: bool,
    can_delete: bool,
}

impl Grant {
    pub fn allows(&self, path: &str, action: Action) -> bool {
        let covered = within(path, &self.prefix);
        match action {
            Action::Read => self.can_read && (covered || within(&self.prefix, path)),
            Action::Write => self.can_write && covered,
            Action::Delete => self.can_delete && covered,
            Action::Manage => self.key_id.is_none() && self.role == "owner",
        }
    }

    pub fn check(&self, path: &str, action: Action) -> Result<(), HttpError> {
        if self.allows(path, action) {
            Ok(())
        } else {
            Err(error(
                Status::FORBIDDEN,
                "Vault access denied for this path or action",
            ))
        }
    }
}

pub fn rest(info: &RequestInfo, headers: &HeaderMap) -> Result<Credential, HttpError> {
    let custom = header_str(headers, "x-api-key").trim();
    let bearer = header_str(headers, "authorization").trim();
    let key = if !custom.is_empty() {
        custom
    } else {
        bearer
            .split_once(char::is_whitespace)
            .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("bearer"))
            .map(|(_, key)| key.trim())
            .filter(|key| key.starts_with("nmb_st_"))
            .unwrap_or_default()
    };
    if !key.is_empty() {
        return hashed(key);
    }
    Ok(Credential::Session(auth::require_session(info)?.clone()))
}

pub fn dav(headers: &HeaderMap) -> Result<Credential, HttpError> {
    let value = header_str(headers, "authorization");
    let (scheme, encoded) = value
        .split_once(char::is_whitespace)
        .ok_or_else(unauthorized)?;
    if !scheme.eq_ignore_ascii_case("basic") || encoded.len() > 512 {
        return Err(unauthorized());
    }
    let decoded = String::from_utf8(
        STANDARD
            .decode(encoded.trim())
            .map_err(|_| unauthorized())?,
    )
    .map_err(|_| unauthorized())?;
    let (_, key) = decoded.split_once(':').ok_or_else(unauthorized)?;
    hashed(key)
}

fn hashed(key: &str) -> Result<Credential, HttpError> {
    if !key.starts_with("nmb_st_") || key.len() > 128 {
        return Err(unauthorized());
    }
    Ok(Credential::Key(security::hash_token(key)))
}

pub fn unauthorized() -> HttpError {
    error(
        Status::UNAUTHORIZED,
        "a valid Vault connection key is required",
    )
}

struct Key {
    id: String,
    user: String,
    vault: String,
    prefix: String,
    read: bool,
    write: bool,
    delete: bool,
}

pub fn grant(db: &Connection, cred: &Credential, vault: &str) -> Result<Grant, HttpError> {
    active(db)?;
    let key = match cred {
        Credential::Session(_) => None,
        Credential::Key(hash) => {
            let key=db.query_row(
                "SELECT id,user_id,vault_id,path_prefix,can_read,can_write,can_delete
                 FROM storage_keys WHERE key_hash=?1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?2)",
                params![hash,now_ms()],|r|Ok(Key{id:r.get(0)?,user:r.get(1)?,vault:r.get(2)?,prefix:r.get(3)?,
                    read:r.get(4)?,write:r.get(5)?,delete:r.get(6)?})
            ).optional()?.ok_or_else(unauthorized)?;
            if key.vault != vault {
                return Err(error(Status::NOT_FOUND, "vault not found"));
            }
            Some(key)
        }
    };
    let actor = match cred {
        Credential::Session(id) => &id.id,
        Credential::Key(_) => &key.as_ref().unwrap().user,
    };
    // Recheck account state and ACL inside each operation, including after a streamed PUT.
    let account = db
        .query_row(
            "SELECT role,must_change_password FROM users WHERE id=?1 AND status='active'",
            [actor],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)),
        )
        .optional()?;
    let (account_role, must_change) = account.ok_or_else(unauthorized)?;
    if must_change || (setting(db, "lockdown")?.as_deref() == Some("1") && account_role != "admin")
    {
        return Err(error(
            Status::FORBIDDEN,
            "Vault access is unavailable for this account",
        ));
    }
    let row = db
        .query_row(
            "SELECT v.owner_id,v.encrypted,v.quota_bytes,v.created_at,a.role FROM storage_vaults v
        LEFT JOIN storage_acl a ON a.vault_id=v.id AND a.user_id=?1 WHERE v.id=?2",
            params![actor, vault],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, bool>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<String>>(4)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| error(Status::NOT_FOUND, "vault not found"))?;
    let (owner, encrypted, quota, created, acl) = row;
    let role = if owner == *actor || account_role == "admin" {
        "owner".to_owned()
    } else {
        acl.ok_or_else(|| error(Status::NOT_FOUND, "vault not found"))?
    };
    let writable = matches!(role.as_str(), "owner" | "editor");
    if let Some(key) = &key {
        db.execute("UPDATE storage_keys SET last_used_at=?1 WHERE id=?2 AND (last_used_at IS NULL OR last_used_at<?3)",
            params![iso_now(),key.id,crate::server::iso_at(now_ms()-60_000)])?;
    }
    Ok(Grant {
        actor: actor.to_owned(),
        role,
        vault: vault.into(),
        prefix: key.as_ref().map(|k| k.prefix.clone()).unwrap_or_default(),
        encrypted,
        quota,
        created,
        key_id: key.as_ref().map(|k| k.id.clone()),
        can_read: key.as_ref().is_none_or(|k| k.read),
        can_write: writable && key.as_ref().is_none_or(|k| k.write),
        can_delete: writable && key.as_ref().is_none_or(|k| k.delete),
    })
}

pub fn audit(
    db: &Connection,
    g: &Grant,
    info: &RequestInfo,
    action: &str,
    path: &str,
    detail: serde_json::Value,
) -> Result<(), HttpError> {
    db.execute("INSERT INTO audit_log (id,user_id,username,action,target_type,target_id,ip,user_agent,meta,created_at)
        VALUES (?1,?2,(SELECT username FROM users WHERE id=?2),?3,'vault',?4,?5,?6,?7,?8)",
        params![security::random_id(12),g.actor,action,g.vault,info.ip.to_string(),info.agent,
            serde_json::json!({"path":path,"details":detail,"connectionKeyId":g.key_id}).to_string(),iso_now()])?;
    if let Some(id) = &g.key_id {
        db.execute(
            "UPDATE storage_keys SET last_used_at=?1 WHERE id=?2",
            [&iso_now(), id],
        )?;
    }
    Ok(())
}
