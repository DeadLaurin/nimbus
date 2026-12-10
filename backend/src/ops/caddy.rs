//! Managed Caddy installation, configuration, supervision, and log access.

use std::{
    fs::{self, OpenOptions},
    io::Write,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
    time::Duration,
};

use anyhow::{Context, Result, bail, ensure};
use axum::{
    Extension, Json, Router,
    extract::State,
    http::StatusCode as Status,
    response::IntoResponse,
    routing::{get, post},
};
use rusqlite::{Connection, params};
use serde_json::{Value, json};

use crate::{
    auth,
    server::{
        App, AppState, HttpError, HttpResult, RequestInfo, error, iso_now, json_body, setting,
    },
};

static CACHED_VERSION: Mutex<String> = Mutex::new(String::new());

fn caddy_dir(data: &Path) -> PathBuf {
    data.join("caddy")
}
fn binary_path(data: &Path) -> PathBuf {
    caddy_dir(data).join("caddy")
}
fn config_path(data: &Path) -> PathBuf {
    caddy_dir(data).join("Caddyfile")
}
fn pid_path(data: &Path) -> PathBuf {
    caddy_dir(data).join("caddy.pid")
}
fn process_log(data: &Path) -> PathBuf {
    data.join("logs").join("caddy.log")
}
fn access_log(data: &Path) -> PathBuf {
    data.join("logs").join("caddy-access.log")
}

fn setting_or(db: &Connection, key: &str, fallback: &str) -> Result<String> {
    Ok(setting(db, key)?.unwrap_or_else(|| fallback.to_owned()))
}

fn set_setting(db: &Connection, key: &str, value: impl AsRef<str>) -> Result<()> {
    db.execute(
        "INSERT INTO settings (key,value,updated_at) VALUES (?1,?2,?3)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
        params![key, value.as_ref(), iso_now()],
    )?;
    Ok(())
}

fn append_log(data: &Path, level: &str, message: &str) {
    let _ = fs::create_dir_all(data.join("logs"));
    if let Ok(mut file) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(process_log(data))
    {
        let _ = writeln!(file, "{} {level} {message}", iso_now());
    }
}

fn caddy_version_env() -> String {
    std::env::var("NIMBUS_CADDY_VERSION")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "2.10.2".into())
}

fn port_env(key: &str, fallback: u16) -> u16 {
    std::env::var(key)
        .ok()
        .and_then(|value| value.parse().ok())
        .filter(|value| *value > 0)
        .unwrap_or(fallback)
}

fn platform_asset() -> Option<String> {
    let arch = match std::env::consts::ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        "arm" => "armv7",
        _ => return None,
    };
    let platform = match std::env::consts::OS {
        "linux" => "linux",
        "macos" => "darwin",
        _ => return None,
    };
    Some(format!(
        "caddy_{}_{platform}_{arch}.tar.gz",
        caddy_version_env()
    ))
}

fn pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(target_os = "linux")]
    {
        Path::new(&format!("/proc/{pid}")).exists()
    }
    #[cfg(not(target_os = "linux"))]
    {
        Command::new("kill")
            .args(["-0", &pid.to_string()])
            .status()
            .is_ok_and(|status| status.success())
    }
}

fn read_pid(data: &Path) -> Option<u32> {
    let text = fs::read_to_string(pid_path(data)).ok()?;
    let pid: u32 = text.trim().parse().ok()?;
    pid_alive(pid).then_some(pid)
}

fn caddy_env(data: &Path) -> Vec<(String, String)> {
    let mut env = Vec::new();
    if let Ok(path) = std::env::var("PATH") {
        env.push(("PATH".into(), path));
    }
    env.push(("HOME".into(), data.to_string_lossy().into_owned()));
    for key in ["LANG", "TZ"] {
        if let Ok(value) = std::env::var(key) {
            env.push((key.into(), value));
        }
    }
    env
}

fn command_env(command: &mut Command, data: &Path) {
    command.env_clear();
    for (key, value) in caddy_env(data) {
        command.env(key, value);
    }
}

pub fn normalize_domain(value: &str) -> Result<String> {
    let host = value
        .trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .split('/')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    if host.is_empty() || host.len() > 253 {
        bail!("a valid Caddy domain is required");
    }
    let labels = host.split('.').collect::<Vec<_>>();
    let valid = labels.iter().all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    });
    ensure!(valid, "Caddy domain must be a bare hostname or IP address");
    Ok(host)
}

pub fn build_caddyfile(data: &Path, port: u16, domain: &str, email: &str) -> Result<String> {
    let host = normalize_domain(domain)?;
    let email = email.trim();
    if !email.is_empty()
        && (email.len() > 160
            || !email
                .chars()
                .all(|c| !c.is_whitespace() && !matches!(c, '{' | '}'))
            || email.matches('@').count() != 1
            || !email
                .split('@')
                .nth(1)
                .is_some_and(|part| part.contains('.')))
    {
        bail!("Caddy email address is invalid");
    }
    let local = host == "localhost" || host.starts_with("127.") || host.ends_with(".local");
    let mut global = vec!["  admin off".to_owned()];
    if !email.is_empty() {
        global.push(format!("  email {email}"));
    }
    let http_port = port_env("NIMBUS_CADDY_HTTP_PORT", 80);
    let https_port = port_env("NIMBUS_CADDY_HTTPS_PORT", 443);
    if http_port != 80 {
        global.push(format!("  http_port {http_port}"));
    }
    if https_port != 443 {
        global.push(format!("  https_port {https_port}"));
    }
    Ok(format!(
        "{{\n{}\n}}\n\n{host} {{\n{}  encode zstd gzip\n  reverse_proxy 127.0.0.1:{port}\n  header {{\n    -Server\n  }}\n  log {{\n    output file {}\n    format json\n  }}\n}}\n",
        global.join("\n"),
        if local { "  tls internal\n" } else { "" },
        access_log(data).to_string_lossy()
    ))
}

fn status(db: &Connection, data: &Path) -> Result<Value> {
    let pid = read_pid(data);
    let version = CACHED_VERSION
        .lock()
        .ok()
        .and_then(|version| (!version.is_empty()).then(|| version.clone()));
    Ok(json!({
        "mode": setting_or(db, "caddy_mode", "external")?,
        "enabled": setting(db, "caddy_enabled")?.as_deref() == Some("1"),
        "domain": setting(db, "caddy_domain")?.unwrap_or_default(),
        "email": setting(db, "caddy_email")?.unwrap_or_default(),
        "binaryPresent": binary_path(data).is_file(),
        "binaryPath": binary_path(data).to_string_lossy(),
        "version": version,
        "running": pid.is_some(),
        "pid": pid,
        "configPath": config_path(data).to_string_lossy(),
        "configPresent": config_path(data).is_file(),
        "logPath": process_log(data).to_string_lossy(),
        "platform": std::env::consts::OS,
        "arch": match std::env::consts::ARCH { "x86_64" => "x64", "aarch64" => "arm64", other => other },
    }))
}

fn binary_version(data: &Path) -> Result<String> {
    let output = Command::new(binary_path(data))
        .arg("version")
        .env_clear()
        .envs(caddy_env(data))
        .output()
        .context("run caddy version")?;
    ensure!(
        output.status.success(),
        "caddy version failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

fn remember_version(version: String) {
    if let Ok(mut cached) = CACHED_VERSION.lock() {
        *cached = version;
    }
}

pub fn stop(data: &Path) -> Result<Value> {
    let Some(pid) = read_pid(data) else {
        let _ = fs::remove_file(pid_path(data));
        return Ok(json!({"stopped": false}));
    };
    if let Err(err) = Command::new("kill")
        .args(["-TERM", &pid.to_string()])
        .status()
    {
        append_log(
            data,
            "WARN",
            &format!("caddy stop signal failed pid={pid}: {err}"),
        );
    }
    for _ in 0..30 {
        if !pid_alive(pid) {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = fs::remove_file(pid_path(data));
    append_log(data, "INFO", &format!("caddy stopped pid={pid}"));
    Ok(json!({"stopped": true}))
}

pub fn install(data: &Path) -> Result<Value> {
    let binary = binary_path(data);
    fs::create_dir_all(caddy_dir(data))?;
    if binary.is_file() {
        let version = binary_version(data)?;
        remember_version(version.clone());
        return Ok(
            json!({"installed": true, "version": version, "binaryPath": binary.to_string_lossy()}),
        );
    }
    let asset = platform_asset().ok_or_else(|| {
        anyhow::anyhow!(
            "managed Caddy is not supported on {}/{}",
            std::env::consts::OS,
            std::env::consts::ARCH
        )
    })?;
    let version = caddy_version_env();
    let base = format!("https://github.com/caddyserver/caddy/releases/download/v{version}");
    append_log(
        data,
        "INFO",
        &format!("downloading caddy asset={asset} version={version}"),
    );
    let temp = data
        .join("tmp")
        .join(format!("caddy-{}", iso_now().replace([':', '.'], "-")));
    fs::create_dir_all(&temp)?;
    let archive = temp.join(&asset);
    let downloaded = Command::new("curl")
        .args(["-fL", "--retry", "2", "--max-time", "120", "-o"])
        .arg(&archive)
        .arg(format!("{base}/{asset}"))
        .status()
        .context("download Caddy (curl is required)")?;
    ensure!(downloaded.success(), "Caddy download failed");
    let checksums = temp.join("checksums.txt");
    let checksum_status = Command::new("curl")
        .args(["-fL", "--retry", "2", "--max-time", "60", "-o"])
        .arg(&checksums)
        .arg(format!("{base}/caddy_{version}_checksums.txt"))
        .status()
        .context("download Caddy checksums")?;
    ensure!(
        checksum_status.success(),
        "Could not download Caddy checksums"
    );
    let text = fs::read_to_string(&checksums)?;
    let line = text
        .lines()
        .find(|line| line.trim_end().ends_with(&format!("  {asset}")))
        .ok_or_else(|| anyhow::anyhow!("Caddy checksum for this platform was not found"))?;
    let expected = line
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let mut hasher = <sha2::Sha512 as sha2::Digest>::new();
    {
        use std::io::Read;
        let mut file = fs::File::open(&archive)?;
        let mut buffer = vec![0u8; 256 * 1024];
        loop {
            let read = file.read(&mut buffer)?;
            if read == 0 {
                break;
            }
            sha2::Digest::update(&mut hasher, &buffer[..read]);
        }
    }
    let actual = data_encoding::HEXLOWER.encode(&sha2::Digest::finalize(hasher));
    if expected != actual {
        let _ = fs::remove_dir_all(&temp);
        bail!("Caddy download failed checksum verification");
    }
    let unpacked = temp.join("unpacked");
    fs::create_dir_all(&unpacked)?;
    let mut archive_file = fs::File::open(&archive)?;
    let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(&mut archive_file));
    tar.unpack(&unpacked)?;
    let extracted = unpacked.join("caddy");
    ensure!(
        extracted.is_file(),
        "Caddy binary was missing from the archive"
    );
    fs::copy(&extracted, &binary)?;
    fs::set_permissions(&binary, fs::Permissions::from_mode(0o755))?;
    let _ = fs::remove_dir_all(&temp);
    let version = binary_version(data)?;
    remember_version(version.clone());
    append_log(
        data,
        "INFO",
        &format!("caddy installed version={version} asset={asset}"),
    );
    Ok(json!({"installed": true, "version": version, "binaryPath": binary.to_string_lossy()}))
}

fn start_process(app: &AppState, db: &Connection, domain: &str, email: &str) -> Result<Value> {
    let data = &app.data;
    if !binary_path(data).is_file() {
        install(data)?;
    }
    let text = build_caddyfile(data, app.port, domain, email)?;
    fs::write(config_path(data), text.as_bytes())?;
    fs::set_permissions(config_path(data), fs::Permissions::from_mode(0o644))?;
    append_log(
        data,
        "INFO",
        &format!("applying managed Caddy for {domain}"),
    );

    let mut format = Command::new(binary_path(data));
    command_env(&mut format, data);
    let format = format
        .args(["fmt", "--overwrite"])
        .arg(config_path(data))
        .output()?;
    ensure!(
        format.status.success(),
        "Caddyfile formatting failed: {}",
        String::from_utf8_lossy(&format.stderr)
    );
    let mut validate = Command::new(binary_path(data));
    command_env(&mut validate, data);
    let validation = validate
        .args(["validate", "--config"])
        .arg(config_path(data))
        .args(["--adapter", "caddyfile"])
        .output()?;
    if !validation.status.success() {
        bail!(
            "Caddyfile validation failed: {}",
            String::from_utf8_lossy(&validation.stderr).trim()
        );
    }
    if !validation.stderr.is_empty() {
        append_log(
            data,
            "WARN",
            String::from_utf8_lossy(&validation.stderr).trim(),
        );
    }

    stop(data)?;
    let log = OpenOptions::new()
        .create(true)
        .append(true)
        .open(process_log(data))?;
    let log_err = log.try_clone()?;
    let mut command = Command::new(binary_path(data));
    command_env(&mut command, data);
    command
        .args(["run", "--config"])
        .arg(config_path(data))
        .args(["--adapter", "caddyfile"])
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log_err));
    use std::os::unix::process::CommandExt;
    command.process_group(0);
    let child = command.spawn().context("start managed Caddy")?;
    let pid = child.id();
    fs::write(pid_path(data), pid.to_string())?;
    std::thread::sleep(Duration::from_millis(400));
    if !pid_alive(pid) {
        bail!("Caddy exited immediately; check the Caddy log in Admin → Server");
    }
    set_setting(db, "caddy_enabled", "1")?;
    set_setting(db, "caddy_mode", "managed")?;
    set_setting(db, "caddy_domain", domain)?;
    set_setting(db, "caddy_email", email)?;
    set_setting(db, "site_url", format!("https://{domain}"))?;
    append_log(
        data,
        "INFO",
        &format!("caddy started pid={pid} domain={domain}"),
    );
    let mut value = status(db, data)?;
    value["ok"] = json!(true);
    Ok(value)
}

pub fn apply(
    app: &AppState,
    db: &Connection,
    domain: &str,
    email: &str,
    enabled: bool,
) -> Result<Value> {
    if !enabled {
        stop(&app.data)?;
        set_setting(db, "caddy_enabled", "0")?;
        let mut value = status(db, &app.data)?;
        value["ok"] = json!(true);
        return Ok(value);
    }
    let domain = normalize_domain(domain)?;
    start_process(app, db, &domain, email)
}

pub fn read_log(data: &Path, lines: usize) -> String {
    let Ok(content) = fs::read_to_string(process_log(data)) else {
        return String::new();
    };
    let lines = lines.clamp(10, 2000);
    let all = content.lines().collect::<Vec<_>>();
    all[all.len().saturating_sub(lines)..].join("\n")
}

/// Re-apply managed Caddy after a restart when it was enabled.
pub async fn ensure_on_boot(app: App) {
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let result = app
        .run(|app, db| {
            if setting(db, "caddy_enabled")?.as_deref() != Some("1")
                || setting(db, "caddy_mode")?.as_deref() != Some("managed")
            {
                return Ok(());
            }
            if read_pid(&app.data).is_some() {
                return Ok(());
            }
            if !binary_path(&app.data).is_file() {
                append_log(
                    &app.data,
                    "WARN",
                    "managed Caddy enabled but binary is missing",
                );
                return Ok(());
            }
            let domain = setting(db, "caddy_domain")?.unwrap_or_default();
            let email = setting(db, "caddy_email")?.unwrap_or_default();
            if let Err(err) = apply(app, db, &domain, &email, true) {
                append_log(
                    &app.data,
                    "ERROR",
                    &format!("caddy did not start on boot: {err}"),
                );
            }
            Ok(())
        })
        .await;
    if let Err(_err) = result {
        eprintln!("managed caddy boot check failed");
    }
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
        .route("/api/admin/caddy", get(status_handler))
        .route("/api/admin/caddy/install", post(install_handler))
        .route("/api/admin/caddy/configure", post(configure_handler))
        .route("/api/admin/caddy/start", post(start_handler))
        .route("/api/admin/caddy/stop", post(stop_handler))
        .route("/api/admin/caddy/logs", get(logs_handler))
}

async fn status_handler(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
) -> HttpResult {
    require_admin(&req)?;
    app.run(move |app, db| Ok(json_body(json!({"caddy": status(db, &app.data)?}))))
        .await
}

async fn install_handler(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
) -> HttpResult {
    require_admin(&req)?;
    let data = app.data.clone();
    let result = tokio::task::spawn_blocking(move || -> Result<Value> {
        let installed = install(&data)?;
        let db = crate::server::open(&data)?;
        let mut response = installed;
        response["caddy"] = status(&db, &data)?;
        Ok(response)
    })
    .await
    .map_err(|err| error(Status::INTERNAL_SERVER_ERROR, err.to_string()))?
    .map_err(|err| error(Status::INTERNAL_SERVER_ERROR, err.to_string()))?;
    Ok(Json(result).into_response())
}

async fn configure_handler(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    body: Option<Json<Value>>,
) -> HttpResult {
    require_admin(&req)?;
    let payload = body.map(|Json(value)| value).unwrap_or_else(|| json!({}));
    app.run(move |app, db| {
        let domain = payload["domain"]
            .as_str()
            .map(str::to_owned)
            .or_else(|| setting(db, "caddy_domain").ok().flatten())
            .unwrap_or_default();
        let email = payload["email"]
            .as_str()
            .map(str::to_owned)
            .or_else(|| setting(db, "caddy_email").ok().flatten())
            .unwrap_or_default();
        let enabled = payload["enabled"] != json!(false);
        let result = apply(app, db, &domain, &email, enabled)
            .map_err(|err| error(Status::INTERNAL_SERVER_ERROR, err.to_string()))?;
        Ok(json_body(json!({"caddy": result})))
    })
    .await
}

async fn start_handler(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
) -> HttpResult {
    require_admin(&req)?;
    app.run(move |app, db| {
        let domain = setting(db, "caddy_domain")?.unwrap_or_default();
        let email = setting(db, "caddy_email")?.unwrap_or_default();
        let result = apply(app, db, &domain, &email, true)
            .map_err(|err| error(Status::INTERNAL_SERVER_ERROR, err.to_string()))?;
        Ok(json_body(json!({"caddy": result})))
    })
    .await
}

async fn stop_handler(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
) -> HttpResult {
    require_admin(&req)?;
    app.run(move |app, db| {
        stop(&app.data).map_err(|err| error(Status::INTERNAL_SERVER_ERROR, err.to_string()))?;
        set_setting(db, "caddy_enabled", "0")?;
        Ok(json_body(json!({"caddy": status(db, &app.data)?})))
    })
    .await
}

async fn logs_handler(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    axum::extract::Query(query): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> HttpResult {
    require_admin(&req)?;
    let lines = query
        .get("lines")
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(200);
    Ok(json_body(json!({"log": read_log(&app.data, lines)})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caddyfile_is_self_contained_and_local_safe() {
        let data = Path::new("/tmp/nimbus-caddy-test");
        let remote = build_caddyfile(data, 3000, "share.example.com", "admin@example.com").unwrap();
        assert!(remote.contains("admin off"));
        assert!(remote.contains("share.example.com"));
        assert!(remote.contains("reverse_proxy 127.0.0.1:3000"));
        assert!(!remote.contains("tls internal"));
        let local = build_caddyfile(data, 3000, "localhost", "").unwrap();
        assert!(local.contains("tls internal"));
        assert!(normalize_domain(":8081 {\n respond \"secret\"\n}\nfoo.example").is_err());
        assert!(normalize_domain("bad host.example").is_err());
    }
}
