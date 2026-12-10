use std::fs;

use axum::{
    Extension, Json, Router,
    extract::{Request, State},
    http::StatusCode as Status,
    routing::post,
};
use image::imageops::FilterType;
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};

use crate::{
    api::{PartError, decode_image, read_part_inner},
    auth, security,
    server::{App, AppState, HttpError, HttpResult, RequestInfo, error, iso_now, json_body},
};

const AVATAR_LIMIT: usize = 5 * 1024 * 1024;

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/profile", axum::routing::patch(update))
        .route(
            "/api/profile/avatar",
            post(upload_avatar).delete(delete_avatar),
        )
}

fn valid_username(username: &str) -> bool {
    (3..=32).contains(&username.len())
        && username
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

async fn update(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    Json(body): Json<Value>,
) -> HttpResult {
    let identity = auth::require_session(&req)?.clone();
    let username = body
        .get("username")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .chars()
        .take(32)
        .collect::<String>();
    if !valid_username(&username) {
        return Err(error(
            Status::BAD_REQUEST,
            "username must be 3-32 characters",
        ));
    }
    app.run(move |_, db| {
        let clash: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM users WHERE lower(username)=lower(?1) AND id<>?2)",
            params![username, identity.id],
            |row| row.get(0),
        )?;
        if clash {
            return Err(error(Status::CONFLICT, "username is already taken"));
        }
        db.execute(
            "UPDATE users SET username=?1,updated_at=?2 WHERE id=?3",
            params![username, iso_now(), identity.id],
        )?;
        Ok(json_body(
            json!({"user":auth::public_user(db,&identity.id)?}),
        ))
    })
    .await
}

fn save_avatar(app: &AppState, user: &str, data: &[u8]) -> Result<String, HttpError> {
    let (image, _) = decode_image(data)
        .map_err(|_| error(Status::BAD_REQUEST, "that image could not be processed"))?;
    let image = image.resize_to_fill(256, 256, FilterType::Lanczos3);
    let filename = format!("{}-{}.webp", user, security::random_id(8));
    let target = app.data.join("avatars").join(&filename);
    let mut temp = tempfile::NamedTempFile::new_in(app.data.join("tmp"))?;
    image
        .write_to(temp.as_file_mut(), image::ImageFormat::WebP)
        .map_err(|_| error(Status::BAD_REQUEST, "that image could not be processed"))?;
    temp.persist(&target)
        .map_err(|_| error(Status::INTERNAL_SERVER_ERROR, "could not store the avatar"))?;
    Ok(filename)
}

async fn upload_avatar(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    request: Request,
) -> HttpResult {
    let identity = auth::require_session(&req)?.clone();
    let part: Option<crate::api::Part> =
        match read_part_inner(request, "avatar", AVATAR_LIMIT).await {
            Ok(part) => part,
            Err(PartError::TooLarge) => {
                return Err(error(
                    Status::PAYLOAD_TOO_LARGE,
                    "avatar is too large (5 MB max)",
                ));
            }
            Err(PartError::Bad(message)) => return Err(error(Status::BAD_REQUEST, message)),
        };
    app.run(move |app, db| {
        let Some(part) = part.as_ref().filter(|part| !part.data.is_empty()) else {
            return Err(error(Status::BAD_REQUEST, "choose an image to upload"));
        };
        if !part.mime.starts_with("image/") {
            return Err(error(Status::BAD_REQUEST, "avatar must be an image"));
        }
        let filename = save_avatar(app, &identity.id, &part.data)?;
        let previous: Option<String> = db
            .query_row(
                "SELECT avatar FROM users WHERE id=?1",
                [&identity.id],
                |row| row.get(0),
            )
            .optional()?
            .flatten();
        let now = iso_now();
        db.execute(
            "UPDATE users SET avatar=?1,avatar_updated_at=?2,updated_at=?2 WHERE id=?3",
            params![filename, now, identity.id],
        )?;
        if let Some(previous) = previous.filter(|previous| previous != &filename) {
            let name = std::path::Path::new(&previous)
                .file_name()
                .map(|name| name.to_owned());
            if let Some(name) = name {
                let _ = fs::remove_file(app.data.join("avatars").join(name));
            }
        }
        Ok(json_body(
            json!({"user":auth::public_user(db,&identity.id)?}),
        ))
    })
    .await
}

async fn delete_avatar(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
) -> HttpResult {
    let identity = auth::require_session(&req)?.clone();
    app.run(move |app, db| {
        let previous: Option<String> = db
            .query_row(
                "SELECT avatar FROM users WHERE id=?1",
                [&identity.id],
                |row| row.get(0),
            )
            .optional()?
            .flatten();
        db.execute(
            "UPDATE users SET avatar=NULL,avatar_updated_at=NULL,updated_at=?1 WHERE id=?2",
            params![iso_now(), identity.id],
        )?;
        if let Some(previous) = previous {
            let name = std::path::Path::new(&previous)
                .file_name()
                .map(|name| name.to_owned());
            if let Some(name) = name {
                let _ = fs::remove_file(app.data.join("avatars").join(name));
            }
        }
        Ok(json_body(
            json!({"user":auth::public_user(db,&identity.id)?}),
        ))
    })
    .await
}
