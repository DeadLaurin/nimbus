use axum::http::{HeaderMap, StatusCode as Status};
use rand::{RngCore, rngs::OsRng, seq::SliceRandom};
use serde::{Deserialize, Serialize};
use time::OffsetDateTime;

use crate::{
    security::{self, MAX_PASSWORD},
    server::{HttpError, error, header_str, iso_at, now_ms, parse_date},
};

#[derive(Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Options {
    pub deletes_at: Option<String>,
    pub format: String,
    pub filename: Option<String>,
    pub extensionless: bool,
    pub extension: String,
    pub max_views: i64,
    pub password_hash: Option<String>,
    pub folder_id: Option<String>,
    pub domain: Option<String>,
    pub no_json: bool,
    pub share_mode: String,
    pub strip_metadata: bool,
    pub public_upload: bool,
    pub encrypted: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            deletes_at: None,
            format: "random".into(),
            filename: None,
            extensionless: false,
            extension: String::new(),
            max_views: 0,
            password_hash: None,
            folder_id: None,
            domain: None,
            no_json: false,
            share_mode: String::new(),
            strip_metadata: true,
            public_upload: false,
            encrypted: false,
        }
    }
}

pub fn truth(value: &str) -> bool {
    matches!(
        value.to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

fn expiry(value: &str) -> Option<i64> {
    let value = value.strip_prefix("date=").unwrap_or(value);
    if let Some(date) = parse_date(value) {
        return Some(date);
    }
    if let Ok(date) = time::Date::parse(
        value,
        time::macros::format_description!("[year]-[month]-[day]"),
    ) {
        return Some(date.midnight().assume_utc().unix_timestamp() * 1000);
    }
    let split = value.len().checked_sub(1)?;
    if !value.is_char_boundary(split) {
        return None;
    }
    let unit = match value[split..].to_ascii_lowercase().as_str() {
        "s" => 1_000,
        "m" => 60_000,
        "h" => 3_600_000,
        "d" => 86_400_000,
        "w" => 604_800_000,
        _ => return None,
    };
    let duration = value[..split].trim().parse::<f64>().ok()? * f64::from(unit);
    if !duration.is_finite() || !(0.0..=3.0e12).contains(&duration) {
        return None;
    }
    Some(now_ms() + duration as i64)
}

fn sanitized_extension(value: &str) -> String {
    value
        .bytes()
        .filter(u8::is_ascii_alphanumeric)
        .take(12)
        .map(|byte| char::from(byte.to_ascii_lowercase()))
        .collect()
}

pub fn extension(value: &str) -> String {
    std::path::Path::new(value)
        .extension()
        .and_then(|ext| ext.to_str())
        .filter(|ext| ext.len() <= 12 && ext.bytes().all(|byte| byte.is_ascii_alphanumeric()))
        .unwrap_or_default()
        .to_ascii_lowercase()
}

impl Options {
    pub fn from_headers(
        headers: &HeaderMap,
        public: bool,
        encrypt_default: bool,
    ) -> Result<Self, HttpError> {
        let header = |name| header_str(headers, name);
        let date = header("x-zipline-deletes-at").trim();
        let deletes_at = if date.is_empty() || date == "never" {
            None
        } else {
            Some(iso_at(
                expiry(date).ok_or_else(|| error(Status::BAD_REQUEST, "invalid date"))?,
            ))
        };
        let password = header("x-zipline-password");
        let password_hash = if password.is_empty() {
            None
        } else {
            match password.encode_utf16().count() {
                0..=7 => {
                    return Err(error(
                        Status::BAD_REQUEST,
                        "file passwords must be at least 8 characters",
                    ));
                }
                8..=MAX_PASSWORD => Some(security::hash_password(password)),
                _ => return Err(error(Status::BAD_REQUEST, "file password is too long")),
            }
        };
        let domain = header("x-zipline-domain")
            .split(',')
            .next()
            .unwrap_or_default()
            .trim();
        let domain = if domain.is_empty() {
            None
        } else {
            let url = if domain.contains("://") {
                domain.to_owned()
            } else {
                format!("https://{domain}")
            };
            let parsed = url::Url::parse(&url)
                .ok()
                .filter(|url| {
                    matches!(url.scheme(), "http" | "https")
                        && url.host().is_some()
                        && url.username().is_empty()
                        && url.password().is_none()
                        && url.query().is_none()
                        && url.fragment().is_none()
                })
                .ok_or_else(|| error(Status::BAD_REQUEST, "invalid upload domain"))?;
            Some(parsed.as_str().trim_end_matches('/').to_owned())
        };
        let encrypt = header("x-nimbus-encrypt");
        Ok(Self {
            deletes_at,
            format: header("x-zipline-format").to_ascii_lowercase(),
            filename: (!header("x-zipline-filename").is_empty())
                .then(|| header("x-zipline-filename").to_owned()),
            extensionless: truth(header("x-zipline-extensionless")),
            extension: sanitized_extension(header("x-zipline-file-extension")),
            max_views: header("x-zipline-max-views")
                .parse::<f64>()
                .ok()
                .filter(|n| n.is_finite() && *n >= 0.0)
                .map(|n| n as i64)
                .unwrap_or(0),
            password_hash,
            folder_id: (!public && !header("x-zipline-folder").is_empty())
                .then(|| header("x-zipline-folder").to_owned()),
            domain,
            no_json: truth(header("x-zipline-no-json")) || truth(header("no-json")),
            share_mode: header("x-nimbus-share-mode").to_ascii_lowercase(),
            strip_metadata: !matches!(
                header("x-nimbus-strip-metadata")
                    .to_ascii_lowercase()
                    .as_str(),
                "0" | "false" | "no" | "off"
            ),
            public_upload: public,
            encrypted: if encrypt.is_empty() {
                encrypt_default
            } else {
                truth(encrypt)
            },
        })
    }

    pub fn file_extension(&self, name: &str, mime: &str) -> String {
        if !self.extension.is_empty() {
            return self.extension.clone();
        }
        let explicit = self.filename.as_deref().map(extension).unwrap_or_default();
        if !explicit.is_empty() {
            return explicit;
        }
        let original = extension(name);
        if !original.is_empty() {
            return original;
        }
        match mime {
            "image/jpeg" => "jpg",
            "image/png" => "png",
            "text/plain" => "txt",
            "application/octet-stream" => "bin",
            _ => mime_guess::get_mime_extensions_str(mime)
                .and_then(|exts| exts.first().copied())
                .unwrap_or("bin"),
        }
        .into()
    }

    pub fn stem(&self, name: &str) -> String {
        let original = |value: &str| {
            let safe = safe_name(value);
            let stem = safe
                .rsplit_once('.')
                .map_or(safe.as_str(), |(stem, _)| stem);
            let mut result = String::new();
            for char in stem.chars().take(180) {
                let char = if char.is_ascii_alphanumeric() || "._-".contains(char) {
                    char
                } else {
                    '-'
                };
                if char != '-' || !result.ends_with('-') {
                    result.push(char);
                }
            }
            result
                .trim_matches(['-', '_', '.'])
                .chars()
                .take(96)
                .collect::<String>()
        };
        let stem = if let Some(name) = &self.filename {
            original(name)
        } else {
            match self.format.as_str() {
                "name" => original(name),
                "date" => {
                    let date = OffsetDateTime::now_utc();
                    date.format(time::macros::format_description!(
                        "[year]-[month]-[day]-[hour][minute][second]"
                    ))
                    .unwrap_or_default()
                }
                "uuid" => {
                    let mut data = [0; 16];
                    OsRng.fill_bytes(&mut data);
                    data[6] = (data[6] & 0x0f) | 0x40;
                    data[8] = (data[8] & 0x3f) | 0x80;
                    let hex = data_encoding::HEXLOWER.encode(&data);
                    format!(
                        "{}-{}-{}-{}-{}",
                        &hex[..8],
                        &hex[8..12],
                        &hex[12..16],
                        &hex[16..20],
                        &hex[20..]
                    )
                }
                "gfycat" | "random-words" => {
                    let adjectives = [
                        "amber", "brisk", "calm", "crimson", "gentle", "golden", "lunar", "quiet",
                        "silver", "velvet",
                    ];
                    let nouns = [
                        "badger", "crane", "falcon", "fox", "gecko", "otter", "owl", "sparrow",
                        "turtle", "wolf",
                    ];
                    format!(
                        "{}-{}-{}",
                        adjectives.choose(&mut OsRng).unwrap(),
                        adjectives.choose(&mut OsRng).unwrap(),
                        nouns.choose(&mut OsRng).unwrap()
                    )
                }
                _ => {
                    let mut key = [0; 6];
                    OsRng.fill_bytes(&mut key);
                    data_encoding::HEXLOWER.encode(&key)
                }
            }
        };
        if stem.is_empty() {
            security::random_id(7)
        } else {
            stem
        }
    }
}

pub fn safe_name(value: &str) -> String {
    let value = value.rsplit(['/', '\\']).next().unwrap_or_default();
    let value: String = value.chars().filter(|ch| !ch.is_control()).collect();
    let value = value.trim();
    if value.is_empty() {
        "upload".into()
    } else {
        value.chars().take(180).collect()
    }
}

pub fn mime(name: &str, supplied: &str) -> String {
    let supplied = supplied
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if !supplied.is_empty() && supplied != "application/octet-stream" && supplied.contains('/') {
        return supplied;
    }
    match extension(name).as_str() {
        "exe" => "application/vnd.microsoft.portable-executable".into(),
        "js" => "text/javascript".into(),
        _ => mime_guess::from_path(name)
            .first_raw()
            .unwrap_or("application/octet-stream")
            .into(),
    }
}
