//! Periodic maintenance for expired files, partial uploads, sessions, and challenges.

use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

use rusqlite::{Connection, TransactionBehavior};

use crate::server::{App, AppState, HttpError, iso_now, now_ms};

fn inside(path: &Path, root: &Path) -> bool {
    path.canonicalize()
        .ok()
        .is_some_and(|path| path.starts_with(root) && path.is_file())
}

fn remove_asset(app: &AppState, stored: &str, folder: &str) {
    if stored.is_empty() {
        return;
    }
    let path = PathBuf::from(stored);
    let path = if path.is_absolute() {
        path
    } else {
        app.data.join(folder).join(path)
    };
    let root = app.data.join(folder);
    if inside(&path, &root)
        && let Err(err) = fs::remove_file(&path)
        && err.kind() != std::io::ErrorKind::NotFound
    {
        eprintln!("could not remove expired {folder} asset: {err}");
    }
}

fn remove_partial(app: &AppState, stored: &str) {
    let path = PathBuf::from(stored);
    let root = app.data.join("partials");
    if inside(&path, &root)
        && let Err(err) = fs::remove_file(&path)
        && err.kind() != std::io::ErrorKind::NotFound
    {
        eprintln!("could not remove expired partial upload: {err}");
    }
}

fn cleanup_tmp(app: &AppState) {
    let tmp = app.data.join("tmp");
    let Ok(entries) = fs::read_dir(tmp) else {
        return;
    };
    let cutoff = SystemTime::now() - Duration::from_secs(3600);
    for entry in entries.flatten() {
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if !metadata.is_file() {
            continue;
        }
        if entry.file_name() == "backup.lock" {
            continue;
        }
        if metadata.modified().is_ok_and(|modified| modified < cutoff)
            && let Err(err) = fs::remove_file(entry.path())
            && err.kind() != std::io::ErrorKind::NotFound
        {
            eprintln!("could not remove stale temporary file: {err}");
        }
    }
}

fn cleanup(app: &AppState, db: &mut Connection) -> Result<(), HttpError> {
    let now = iso_now();
    let expired = {
        let mut statement = db.prepare(
            "SELECT id, path, thumbnail, frame_image FROM files
             WHERE expires_at IS NOT NULL AND expires_at <= ?1 LIMIT 256",
        )?;
        statement
            .query_map([&now], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut removed_files = 0usize;
    for (id, path, thumbnail, frame_image) in expired {
        let transaction = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if transaction.execute("DELETE FROM files WHERE id=?1", [&id])? == 1 {
            transaction.commit()?;
            remove_asset(app, &path, "uploads");
            if let Some(thumbnail) = thumbnail {
                remove_asset(app, &thumbnail, "thumbnails");
            }
            if let Some(frame) = frame_image {
                remove_asset(app, &frame, "frames");
            }
            removed_files += 1;
        }
    }

    let partials = {
        let transaction = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let paths = {
            let mut statement = transaction.prepare(
                "DELETE FROM partial_uploads WHERE id IN (
                    SELECT id FROM partial_uploads WHERE expires_at<=?1 LIMIT 256
                 ) RETURNING path",
            )?;
            statement
                .query_map([now_ms()], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?
        };
        transaction.commit()?;
        paths
    };
    for path in partials {
        remove_partial(app, &path);
    }

    let vault_uploads = {
        let transaction = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ids = {
            let mut statement = transaction.prepare(
                "DELETE FROM storage_upload_sessions WHERE id IN (
                    SELECT id FROM storage_upload_sessions WHERE expires_at<=?1 LIMIT 256
                 ) RETURNING id",
            )?;
            statement
                .query_map([now_ms()], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?
        };
        transaction.commit()?;
        ids
    };
    for id in vault_uploads {
        let part = app
            .data
            .join("storage")
            .join("tmp")
            .join(format!("chunk-{id}.part"));
        let _ = fs::remove_file(part);
    }

    let sessions = db.execute("DELETE FROM sessions WHERE expires_at<=?1", [now_ms()])?;
    let login = db.execute(
        "DELETE FROM login_challenges WHERE expires_at<=?1",
        [now_ms()],
    )?;
    let webauthn = db.execute(
        "DELETE FROM webauthn_challenges WHERE expires_at<=?1",
        [now_ms()],
    )?;
    cleanup_tmp(app);
    app.prune_attempts();
    if removed_files + sessions + login + webauthn > 0 {
        eprintln!(
            "cleanup removed files={removed_files} sessions={sessions} loginChallenges={login} webauthnChallenges={webauthn}"
        );
    }
    Ok(())
}

/// Spawn the once-a-minute maintenance loop.
pub async fn run(app: App) {
    let mut timer = tokio::time::interval(Duration::from_secs(60));
    loop {
        timer.tick().await;
        let result = app.run(cleanup).await;
        if result.is_err() {
            eprintln!("background cleanup failed");
        }
    }
}
