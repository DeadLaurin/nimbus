use std::{
    fs::OpenOptions,
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use axum::{
    extract::{Request, State},
    middleware::Next,
    response::Response,
};
use serde_json::{Value, json};
use time::OffsetDateTime;
use tokio::sync::broadcast;

use crate::{
    security,
    server::{App, RequestInfo, iso_now, now_ms},
};

const RING_SIZE: usize = 1_500;
const BROADCAST_SIZE: usize = 256;

fn level_value(level: &str) -> u8 {
    match level {
        "debug" => 10,
        "info" => 20,
        "warn" => 30,
        "error" => 40,
        _ => 0,
    }
}

fn configured_level() -> u8 {
    let level = std::env::var("NIMBUS_LOG_LEVEL")
        .unwrap_or_else(|_| "info".into())
        .to_ascii_lowercase();
    match level_value(&level) {
        0 => 20,
        value => value,
    }
}

fn sensitive_key(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    [
        "password",
        "passwd",
        "secret",
        "token",
        "authorization",
        "cookie",
        "credential",
        "publickey",
        "recovery",
    ]
    .iter()
    .any(|needle| key.contains(needle))
}

/// Redact secrets and bound the size of values written to the log.
pub fn redact(value: &Value, depth: usize) -> Value {
    if depth > 4 {
        return json!("[deep]");
    }
    match value {
        Value::Null => Value::Null,
        Value::Array(items) => Value::Array(
            items
                .iter()
                .take(20)
                .map(|item| redact(item, depth + 1))
                .collect(),
        ),
        Value::Object(map) => {
            let mut output = serde_json::Map::new();
            for (key, item) in map {
                output.insert(
                    key.clone(),
                    if sensitive_key(key) {
                        json!("[redacted]")
                    } else {
                        redact(item, depth + 1)
                    },
                );
            }
            Value::Object(output)
        }
        Value::String(text) if text.chars().count() > 500 => {
            let shortened: String = text.chars().take(500).collect();
            json!(format!("{shortened}…"))
        }
        other => other.clone(),
    }
}

pub struct Logger {
    dir: PathBuf,
    minimum: u8,
    ring: Mutex<Vec<Value>>,
    sender: broadcast::Sender<Value>,
}

impl Logger {
    pub fn new(dir: impl AsRef<Path>) -> Arc<Self> {
        let (sender, _) = broadcast::channel(BROADCAST_SIZE);
        Arc::new(Self {
            dir: dir.as_ref().to_path_buf(),
            minimum: configured_level(),
            ring: Mutex::new(Vec::new()),
            sender,
        })
    }

    pub fn log(&self, level: &str, scope: &str, message: &str, meta: Value) {
        if level_value(level) < self.minimum && level != "error" {
            return;
        }
        let entry = json!({
            "id": security::random_id(16),
            "at": iso_now(),
            "level": level,
            "scope": scope,
            "message": message,
            "meta": redact(&meta, 0),
        });
        {
            let mut ring = self.ring.lock().unwrap();
            ring.push(entry.clone());
            if ring.len() > RING_SIZE {
                let excess = ring.len() - RING_SIZE;
                ring.drain(0..excess);
            }
        }
        let suffix = entry["meta"]
            .as_object()
            .filter(|meta| !meta.is_empty())
            .map(|meta| format!(" {}", Value::Object(meta.clone())))
            .unwrap_or_default();
        eprintln!(
            "{} {:<5} [{}] {}{}",
            entry["at"].as_str().unwrap_or_default(),
            level.to_uppercase(),
            scope,
            message,
            suffix
        );
        self.append(&entry);
        let _ = self.sender.send(entry);
    }

    pub fn info(&self, scope: &str, message: &str, meta: Value) {
        self.log("info", scope, message, meta);
    }

    pub fn warn(&self, scope: &str, message: &str, meta: Value) {
        self.log("warn", scope, message, meta);
    }

    fn append(&self, entry: &Value) {
        let time = OffsetDateTime::from_unix_timestamp_nanos(i128::from(now_ms()) * 1_000_000)
            .unwrap_or(OffsetDateTime::UNIX_EPOCH);
        let date = format!(
            "{:04}-{:02}-{:02}",
            time.year(),
            u8::from(time.month()),
            time.day()
        );
        let path = self.dir.join(format!("nimbus-{date}.log"));
        let line = format!("{entry}\n");
        if let Ok(mut file) = OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(path)
        {
            let _ = file.write_all(line.as_bytes());
        }
    }

    pub fn file_path(&self, date: &str) -> PathBuf {
        self.dir.join(format!("nimbus-{date}.log"))
    }

    pub fn recent(&self, limit: Option<&str>, level: &str, query: &str) -> Vec<Value> {
        let max = limit
            .and_then(|limit| limit.parse::<usize>().ok())
            .unwrap_or(200)
            .clamp(1, 1_000);
        let threshold = level_value(level);
        let search = query.to_lowercase();
        let ring = self.ring.lock().unwrap();
        let mut entries: Vec<Value> = ring
            .iter()
            .filter(|entry| {
                threshold == 0
                    || level_value(entry["level"].as_str().unwrap_or_default()) >= threshold
            })
            .filter(|entry| {
                if search.is_empty() {
                    return true;
                }
                let message = entry["message"].as_str().unwrap_or_default();
                let scope = entry["scope"].as_str().unwrap_or_default();
                format!("{message} {scope} {}", entry["meta"])
                    .to_lowercase()
                    .contains(&search)
            })
            .cloned()
            .collect();
        let start = entries.len().saturating_sub(max);
        entries.drain(0..start);
        entries.reverse();
        entries
    }

    pub fn clear(&self) {
        self.ring.lock().unwrap().clear();
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Value> {
        self.sender.subscribe()
    }
}

pub async fn middleware(State(app): State<App>, request: Request, next: Next) -> Response {
    let started = std::time::Instant::now();
    let method = request.method().clone();
    let path = request.uri().path().to_owned();
    let user_id = request
        .extensions()
        .get::<RequestInfo>()
        .and_then(|info| info.user.as_ref().map(|user| user.id.clone()));
    let ip = request
        .extensions()
        .get::<RequestInfo>()
        .map(|info| info.ip.to_string());
    let response = next.run(request).await;
    if path.starts_with("/api/") {
        let safe_path = if path.starts_with("/api/invites/") {
            if path.ends_with("/register") {
                "/api/invites/[redacted]/register".to_owned()
            } else {
                "/api/invites/[redacted]".to_owned()
            }
        } else {
            path.clone()
        };
        let status = response.status().as_u16();
        let entry = json!({
            "requestId": security::random_id(12),
            "method": method.as_str(),
            "path": safe_path,
            "status": status,
            "durationMs": (started.elapsed().as_secs_f64() * 1000.0 * 10.0).round() / 10.0,
            "userId": user_id,
            "ip": ip,
        });
        let level = if status >= 500 {
            "error"
        } else if status >= 400 {
            "warn"
        } else {
            "debug"
        };
        let message = match level {
            "error" => "request failed",
            "warn" => "request rejected",
            _ => "request completed",
        };
        app.logger.log(level, "http", message, entry);
    }
    response
}
