//! Git-backed release updater with pre-update backups and restart supervision.

use std::{
    fs::{self, OpenOptions},
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, SystemTime},
};

use axum::{
    Extension, Json, Router,
    extract::State,
    http::StatusCode as Status,
    response::IntoResponse,
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::Connection;
use serde_json::{Value, json};

use super::backups::{self, CreateOptions};
use crate::{
    auth,
    server::{
        App, AppState, HttpError, HttpResult, RequestInfo, VERSION, error, iso_now, json_body,
        setting,
    },
};

const LOCK_STALE: Duration = Duration::from_secs(30 * 60);
static UPDATE_STARTING: AtomicBool = AtomicBool::new(false);

fn root() -> PathBuf {
    std::env::var_os("NIMBUS_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")))
}

fn job_file(data: &Path) -> PathBuf {
    data.join("update-job.json")
}
fn job_log(data: &Path) -> PathBuf {
    data.join("logs").join("update.log")
}
fn lock_file(data: &Path) -> PathBuf {
    data.join("update.lock")
}

fn setting_or(db: &Connection, key: &str, fallback: &str) -> Result<String, HttpError> {
    Ok(setting(db, key)?.unwrap_or_else(|| fallback.to_owned()))
}

pub fn validate_refs(remote: &str, branch: &str) -> Result<(), String> {
    let valid_remote = !remote.is_empty()
        && remote.len() <= 64
        && !remote.starts_with('-')
        && remote
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    if !valid_remote {
        return Err("update remote must be a configured remote name".into());
    }
    let valid_branch = !branch.is_empty()
        && branch.len() <= 200
        && !branch.starts_with('-')
        && !branch.contains("..")
        && branch
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/'));
    if !valid_branch {
        return Err("update branch is invalid".into());
    }
    Ok(())
}

fn read_job(data: &Path) -> Option<Value> {
    let text = fs::read_to_string(job_file(data)).ok()?;
    serde_json::from_str(&text).ok()
}

fn write_job(data: &Path, value: &Value) -> Result<(), String> {
    fs::write(
        job_file(data),
        serde_json::to_vec_pretty(value).map_err(|err| err.to_string())?,
    )
    .map_err(|err| err.to_string())
}

fn running_job(job: &Value) -> bool {
    matches!(
        job["status"].as_str(),
        Some("queued" | "running" | "restarting")
    )
}

struct UpdateLock {
    path: PathBuf,
}

impl Drop for UpdateLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn acquire_lock(data: &Path) -> Result<Option<UpdateLock>, String> {
    fs::create_dir_all(data).map_err(|err| err.to_string())?;
    let path = lock_file(data);
    for attempt in 0..2 {
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
        {
            Ok(mut file) => {
                let _ = writeln!(file, "{}", json!({"pid":std::process::id(),"at":iso_now()}));
                return Ok(Some(UpdateLock { path }));
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists && attempt == 0 => {
                let stale = fs::metadata(&path)
                    .and_then(|metadata| metadata.modified())
                    .ok()
                    .and_then(|modified| SystemTime::now().duration_since(modified).ok())
                    .is_some_and(|age| age > LOCK_STALE);
                if stale {
                    let _ = fs::remove_file(&path);
                    continue;
                }
                return Ok(None);
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => return Ok(None),
            Err(err) => return Err(err.to_string()),
        }
    }
    Ok(None)
}

fn auth_env() -> Vec<(String, String)> {
    let Some(token) = std::env::var("NIMBUS_GITHUB_TOKEN")
        .ok()
        .filter(|token| !token.is_empty())
    else {
        return Vec::new();
    };
    let header = format!(
        "Authorization: Basic {}",
        STANDARD.encode(format!("x-access-token:{token}"))
    );
    vec![
        ("GIT_CONFIG_COUNT".into(), "1".into()),
        (
            "GIT_CONFIG_KEY_0".into(),
            "http.https://github.com/.extraheader".into(),
        ),
        ("GIT_CONFIG_VALUE_0".into(), header),
    ]
}

fn git(args: &[&str], timeout: Duration) -> Result<String, String> {
    let mut command = Command::new("git");
    command
        .args(args)
        .current_dir(root())
        .envs(auth_env())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let child = command.spawn().map_err(|err| err.to_string())?;
    let output = child.wait_with_output().map_err(|err| err.to_string())?;
    let _ = timeout;
    if !output.status.success() {
        let reason = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        return Err(if reason.is_empty() {
            format!("git {} failed", args.join(" "))
        } else {
            reason
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

fn supported() -> bool {
    root().join(".git").exists()
}

fn mask_remote(url: &str) -> String {
    if let Some((scheme, rest)) = url.split_once("//")
        && let Some((_, tail)) = rest.split_once('@')
    {
        return format!("{scheme}//***@{tail}");
    }
    url.to_owned()
}

fn container() -> bool {
    Path::new("/.dockerenv").exists()
}

fn base_status(db: &Connection) -> Result<Value, HttpError> {
    Ok(json!({
        "supported": supported(),
        "enabled": setting(db, "updates_enabled")?.as_deref() == Some("1"),
        "autoUpdate": setting(db, "auto_update")?.as_deref() == Some("1"),
        "branch": setting_or(db, "update_branch", "main")?,
        "remote": setting_or(db, "update_remote", "origin")?,
        "version": VERSION,
        "commit": null,
        "branchName": null,
        "dirty": false,
        "behind": null,
        "ahead": null,
        "available": null,
        "latest": null,
        "checkedAt": null,
        "job": null,
        "jobLog": null,
        "restartMode": if std::env::var_os("NIMBUS_UPDATE_RESTART_CMD").is_some() { "restart-command" } else { "self-restart" },
        "supervisedRestart": std::env::var_os("NIMBUS_UPDATE_RESTART_CMD").is_some(),
        "container": container(),
    }))
}

pub fn status_value(app: &AppState, db: &Connection) -> Result<Value, HttpError> {
    let mut status = base_status(db)?;
    let job = read_job(&app.data);
    status["job"] = job.clone().unwrap_or(Value::Null);
    status["jobLog"] = json!(job_log(&app.data).to_string_lossy());
    if !supported() {
        return Ok(status);
    }
    let remote = status["remote"].as_str().unwrap_or("origin").to_owned();
    let branch = status["branch"].as_str().unwrap_or("main").to_owned();
    if let Err(reason) = validate_refs(&remote, &branch) {
        status["error"] = json!(reason);
        return Ok(status);
    }
    match (
        git(&["rev-parse", "--short", "HEAD"], Duration::from_secs(30)),
        git(
            &["rev-parse", "--abbrev-ref", "HEAD"],
            Duration::from_secs(30),
        ),
        git(&["status", "--porcelain"], Duration::from_secs(30)),
    ) {
        (Ok(commit), Ok(branch_name), Ok(porcelain)) => {
            status["commit"] = json!(commit);
            status["branchName"] = json!(branch_name);
            status["dirty"] = json!(!porcelain.is_empty());
            let remote_url = git(&["remote", "get-url", &remote], Duration::from_secs(30))
                .ok()
                .map(|url| mask_remote(&url));
            status["remoteUrl"] = json!(remote_url);
            if let Some(job) = job.filter(|job| job["checkedAt"].is_string()) {
                let completed = job["status"].as_str() == Some("success");
                status["behind"] = if completed {
                    json!(0)
                } else {
                    job["behind"].clone()
                };
                status["ahead"] = if completed {
                    json!(0)
                } else {
                    job["ahead"].clone()
                };
                status["available"] = if completed {
                    json!(false)
                } else {
                    job["available"].clone()
                };
                status["latest"] = job["latest"].clone();
                status["checkedAt"] = job["checkedAt"].clone();
            }
        }
        (Err(err), _, _) | (_, Err(err), _) | (_, _, Err(err)) => {
            status["error"] = json!(err);
        }
    }
    Ok(status)
}

pub fn check_for_update(app: &AppState, db: &Connection) -> Result<Value, HttpError> {
    let status = status_value(app, db)?;
    if status["supported"] != json!(true) {
        return Err(error(
            Status::BAD_REQUEST,
            "update checks require a git checkout",
        ));
    }
    let remote = status["remote"].as_str().unwrap_or("origin").to_owned();
    let branch = status["branch"].as_str().unwrap_or("main").to_owned();
    validate_refs(&remote, &branch).map_err(|reason| error(Status::BAD_REQUEST, reason))?;
    git(
        &["fetch", &remote, &branch, "--prune"],
        Duration::from_secs(60),
    )
    .map_err(|reason| error(Status::BAD_GATEWAY, reason))?;
    let remote_ref = format!("{remote}/{branch}");
    let behind = git(
        &["rev-list", "--count", &format!("HEAD..{remote_ref}")],
        Duration::from_secs(30),
    )
    .map_err(|reason| error(Status::BAD_GATEWAY, reason))?;
    let ahead = git(
        &["rev-list", "--count", &format!("{remote_ref}..HEAD")],
        Duration::from_secs(30),
    )
    .map_err(|reason| error(Status::BAD_GATEWAY, reason))?;
    let latest = git(
        &["log", "-1", "--format=%h %s", &remote_ref],
        Duration::from_secs(30),
    )
    .map_err(|reason| error(Status::BAD_GATEWAY, reason))?;
    let behind: i64 = behind.parse().unwrap_or_default();
    let ahead: i64 = ahead.parse().unwrap_or_default();
    let mut info = status;
    info["behind"] = json!(behind);
    info["ahead"] = json!(ahead);
    info["available"] = json!(behind > 0);
    info["latest"] = json!(latest);
    info["checkedAt"] = json!(iso_now());
    let mut job = read_job(&app.data).unwrap_or_else(|| json!({"id":null,"status":"idle"}));
    job["behind"] = json!(behind);
    job["ahead"] = json!(ahead);
    job["available"] = json!(behind > 0);
    job["latest"] = json!(latest);
    job["checkedAt"] = json!(iso_now());
    write_job(&app.data, &job).map_err(|reason| error(Status::INTERNAL_SERVER_ERROR, reason))?;
    Ok(info)
}

fn append_job_log(data: &Path, message: &str) {
    let _ = fs::create_dir_all(data.join("logs"));
    if let Ok(mut file) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(job_log(data))
    {
        let _ = writeln!(file, "[{}] {message}", iso_now());
    }
}

pub fn start_update(app: &AppState, db: &Connection) -> Result<Value, HttpError> {
    if UPDATE_STARTING.swap(true, Ordering::SeqCst) {
        return Err(error(Status::CONFLICT, "an update is already starting"));
    }
    let lock = match acquire_lock(&app.data) {
        Ok(Some(lock)) => lock,
        Ok(None) => {
            UPDATE_STARTING.store(false, Ordering::SeqCst);
            return Err(error(Status::CONFLICT, "an update is already starting"));
        }
        Err(reason) => {
            UPDATE_STARTING.store(false, Ordering::SeqCst);
            return Err(error(Status::INTERNAL_SERVER_ERROR, reason));
        }
    };
    let result = (|| {
        if setting(db, "updates_enabled")?.as_deref() != Some("1") {
            return Err(error(
                Status::FORBIDDEN,
                "web updates are disabled in server settings",
            ));
        }
        if !supported() {
            return Err(error(
                Status::BAD_REQUEST,
                "updates require Nimbus to run from a git checkout",
            ));
        }
        if container() {
            return Err(error(
                Status::CONFLICT,
                "in-container self updates are disabled; rebuild the image instead",
            ));
        }
        if let Some(current) = read_job(&app.data)
            && running_job(&current)
        {
            return Err(error(Status::CONFLICT, "an update is already running"));
        }
        let status = check_for_update(app, db)?;
        if status["dirty"] == json!(true) {
            return Err(error(
                Status::CONFLICT,
                "the working tree has local changes; commit or stash them before updating",
            ));
        }
        if status["available"] != json!(true) {
            return Err(error(Status::CONFLICT, "Nimbus is already up to date"));
        }
        let backup = backups::create_backup(
            &app.data,
            db,
            &CreateOptions {
                label: "pre-update".into(),
                ..CreateOptions::legacy("pre-update".into())
            },
        )
        .map_err(|err| error(Status::INTERNAL_SERVER_ERROR, err.to_string()))?;
        let job = json!({
            "id": crate::security::random_id(16),
            "status": "queued",
            "step": "preparing",
            "startedAt": iso_now(),
            "finishedAt": null,
            "fromVersion": VERSION,
            "toVersion": null,
            "toCommit": null,
            "behind": status["behind"],
            "ahead": status["ahead"],
            "latest": status["latest"],
            "checkedAt": status["checkedAt"],
            "logFile": job_log(&app.data).to_string_lossy(),
            "backup": backup.name,
            "error": null,
        });
        write_job(&app.data, &job)
            .map_err(|reason| error(Status::INTERNAL_SERVER_ERROR, reason))?;
        append_job_log(
            &app.data,
            &format!(
                "update {} starting: {} commit(s) behind {}/{}",
                job["id"].as_str().unwrap_or_default(),
                status["behind"],
                status["remote"].as_str().unwrap_or("origin"),
                status["branch"].as_str().unwrap_or("main")
            ),
        );
        fs::create_dir_all(app.data.join("logs"))?;
        let out = OpenOptions::new()
            .create(true)
            .append(true)
            .open(job_log(&app.data))?;
        let err = out.try_clone()?;
        let mut command =
            Command::new(std::env::var("NIMBUS_NODE_BIN").unwrap_or_else(|_| "node".into()));
        command
            .arg("scripts/update.mjs")
            .current_dir(root())
            .stdin(Stdio::null())
            .stdout(Stdio::from(out))
            .stderr(Stdio::from(err))
            .env("NIMBUS_UPDATE_JOB_FILE", job_file(&app.data))
            .env("NIMBUS_UPDATE_LOG", job_log(&app.data))
            .env("NIMBUS_UPDATE_PARENT_PID", std::process::id().to_string())
            .env(
                "NIMBUS_UPDATE_REMOTE",
                status["remote"].as_str().unwrap_or("origin"),
            )
            .env(
                "NIMBUS_UPDATE_BRANCH",
                status["branch"].as_str().unwrap_or("main"),
            )
            .env("NIMBUS_UPDATE_BACKUP", &backup.name);
        if let Ok(restart) = std::env::var("NIMBUS_UPDATE_RESTART_CMD") {
            command.env("NIMBUS_UPDATE_RESTART_CMD", restart);
        }
        use std::os::unix::process::CommandExt;
        command.process_group(0);
        let child = command.spawn();
        match child {
            Ok(_) => {}
            Err(reason) => {
                let mut failed = job;
                failed["status"] = json!("failed");
                failed["step"] = json!("interrupted");
                failed["error"] = json!(reason.to_string());
                failed["finishedAt"] = json!(iso_now());
                let _ = write_job(&app.data, &failed);
                return Err(error(Status::INTERNAL_SERVER_ERROR, reason.to_string()));
            }
        }
        Ok(json!({"job": job, "backup": backup.name}))
    })();
    UPDATE_STARTING.store(false, Ordering::SeqCst);
    drop(lock);
    result
}

pub fn read_job_and_log(data: &Path) -> Value {
    let job = read_job(data);
    let log = fs::read_to_string(job_log(data))
        .map(|content| {
            let lines = content.lines().collect::<Vec<_>>();
            lines[lines.len().saturating_sub(300)..].join("\n")
        })
        .unwrap_or_default();
    json!({"job": job, "log": log})
}

pub fn reconcile(app: &AppState, db: &Connection) -> Result<Value, HttpError> {
    let Some(job) = read_job(&app.data) else {
        return Ok(Value::Null);
    };
    if !running_job(&job) {
        return Ok(job);
    }
    let status = status_value(app, db)?;
    let target = job["toCommit"].as_str().map(str::to_owned).or_else(|| {
        job["latest"]
            .as_str()
            .and_then(|latest| latest.split_whitespace().next())
            .map(str::to_owned)
    });
    if let Some(target) = target
        && status["commit"].as_str() == Some(target.as_str())
    {
        let mut finished = job;
        finished["status"] = json!("success");
        finished["step"] = json!("complete");
        finished["behind"] = json!(0);
        finished["ahead"] = json!(0);
        finished["available"] = json!(false);
        finished["finishedAt"] = json!(iso_now());
        finished["updatedAt"] = json!(iso_now());
        finished["error"] = json!(null);
        write_job(&app.data, &finished)
            .map_err(|reason| error(Status::INTERNAL_SERVER_ERROR, reason))?;
        append_job_log(
            &app.data,
            &format!("reconciled update job after restart commit={target}"),
        );
        return Ok(finished);
    }
    let started = job["updatedAt"]
        .as_str()
        .or_else(|| job["startedAt"].as_str())
        .and_then(crate::server::parse_date)
        .unwrap_or_else(crate::server::now_ms);
    if crate::server::now_ms() - started > 30 * 60_000 {
        let mut failed = job;
        failed["status"] = json!("failed");
        failed["step"] = json!("interrupted");
        failed["finishedAt"] = json!(iso_now());
        failed["updatedAt"] = json!(iso_now());
        failed["error"] = json!("update job was interrupted before the new server became healthy");
        write_job(&app.data, &failed)
            .map_err(|reason| error(Status::INTERNAL_SERVER_ERROR, reason))?;
        return Ok(failed);
    }
    Ok(job)
}

fn require_admin(req: &RequestInfo) -> Result<(), HttpError> {
    let identity = auth::require_session(req)?;
    if !identity.admin {
        return Err(error(Status::FORBIDDEN, "administrator access required"));
    }
    Ok(())
}

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/admin/update", get(status_handler))
        .route("/api/admin/update/check", post(check_handler))
        .route("/api/admin/update/apply", post(apply_handler))
        .route("/api/admin/update/job", get(job_handler))
}

async fn status_handler(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
) -> HttpResult {
    require_admin(&req)?;
    app.run(move |app, db| Ok(json_body(status_value(app, db)?)))
        .await
}

async fn check_handler(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
) -> HttpResult {
    require_admin(&req)?;
    app.run(move |app, db| Ok(json_body(check_for_update(app, db)?)))
        .await
}

async fn apply_handler(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
) -> HttpResult {
    require_admin(&req)?;
    app.run(move |app, db| Ok(Json(start_update(app, db)?).into_response()))
        .await
}

async fn job_handler(State(app): State<App>, Extension(req): Extension<RequestInfo>) -> HttpResult {
    require_admin(&req)?;
    Ok(json_body(read_job_and_log(&app.data)))
}

/// Reconcile an interrupted job shortly after boot.
pub async fn reconcile_on_boot(app: App) {
    tokio::time::sleep(Duration::from_secs(1)).await;
    let _ = app
        .run(|app, db| {
            let _ = reconcile(app, db);
            Ok(())
        })
        .await;
}

/// Automatic update checks run every six hours after the first ten minutes.
pub async fn scheduler(app: App) {
    tokio::time::sleep(Duration::from_secs(10 * 60)).await;
    let mut timer = tokio::time::interval(Duration::from_secs(6 * 60 * 60));
    loop {
        timer.tick().await;
        let _ = app
            .run(|app, db| {
                if setting(db, "updates_enabled")?.as_deref() != Some("1")
                    || setting(db, "auto_update")?.as_deref() != Some("1")
                {
                    return Ok(());
                }
                if read_job(&app.data).is_some_and(|job| running_job(&job)) {
                    return Ok(());
                }
                let Ok(status) = check_for_update(app, db) else {
                    return Ok(());
                };
                if status["available"] == json!(true)
                    && status["dirty"] != json!(true)
                    && status["ahead"].as_i64().unwrap_or(0) <= 0
                {
                    let _ = start_update(app, db);
                }
                Ok(())
            })
            .await;
    }
}
