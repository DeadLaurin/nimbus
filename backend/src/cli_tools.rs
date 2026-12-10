//! Offline maintenance commands.
//!
//! These replace `scripts/import-zipline.mjs` and
//! `scripts/backfill-thumbnails.mjs`. They operate directly on a stopped
//! Nimbus `DATA_DIR` so no Node.js runtime is required on the host.

use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::Path,
    process::Command,
};

use anyhow::{Context, Result, ensure};
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::{media, security, server};

const SETTINGS: &[(&str, &str)] = &[
    ("site_name", "Nimbus"),
    ("site_url", "https://share.example.com"),
    ("max_users", "100"),
    ("default_quota_bytes", "0"),
    ("default_max_upload_bytes", "10737418240"),
    ("default_file_limit", "100000"),
    ("public_uploads", "0"),
    ("preview_pages", "1"),
    ("invites_enabled", "1"),
    ("lockdown", "0"),
    ("chunk_size_bytes", "26214400"),
    ("blocked_file_types", ""),
    ("caddy_mode", "external"),
    ("backups_enabled", "1"),
    ("backups_interval_hours", "24"),
    ("backups_retention", "7"),
    ("updates_enabled", "0"),
];

/* ------------------------------------------------------------- Zipline --- */

#[derive(Deserialize)]
struct Export {
    data: ExportData,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportData {
    #[serde(default)]
    users: Vec<ZUser>,
    #[serde(default)]
    folders: Vec<ZFolder>,
    #[serde(default)]
    files: Vec<ZFile>,
    #[serde(default)]
    urls: Vec<ZUrl>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ZUser {
    id: String,
    username: String,
    display_name: Option<String>,
    created_at: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ZFolder {
    id: String,
    user_id: String,
    name: Option<String>,
    public: Option<bool>,
    created_at: Option<String>,
    #[serde(default)]
    files: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ZFile {
    id: String,
    name: String,
    original_name: Option<String>,
    #[serde(rename = "type")]
    mime: Option<String>,
    folder_id: Option<String>,
    user_id: String,
    created_at: Option<String>,
    max_views: Option<i64>,
    views: Option<i64>,
    password: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ZUrl {
    code: String,
    vanity: Option<String>,
    destination: String,
    user_id: String,
    enabled: Option<bool>,
    created_at: Option<String>,
    views: Option<i64>,
}

#[derive(Serialize)]
struct UserReport {
    username: String,
    id: String,
    reused: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    password: Option<String>,
}

#[derive(Serialize)]
struct Report {
    users: Vec<UserReport>,
    folders: usize,
    files: usize,
    files_skipped_missing: Vec<String>,
    files_skipped_existing: Vec<String>,
    thumbnails: usize,
    thumbs_failed: usize,
    short_links: usize,
    protected_files_dropped: Vec<String>,
    bytes: i64,
    errors: Vec<String>,
}

struct FolderRow {
    id: String,
    user_id: String,
    name: String,
    is_public: i64,
    created_at: String,
}

struct FileRow {
    id: String,
    user_id: String,
    name: String,
    original_name: String,
    ext: String,
    mime: String,
    size: i64,
    path: String,
    created_at: String,
    max_views: i64,
    views: i64,
    folder_id: Option<String>,
    thumbnail: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
}

struct LinkRow {
    id: String,
    code: String,
    url: String,
    user_id: String,
    created_at: String,
    clicks: i64,
}

/// Import a Zipline v4 export. Uploads must already be copied into
/// `<DATA_DIR>/uploads`; thumbnails are regenerated from those files.
pub fn import_zipline(export: &Path, data_dir: &Path, dry_run: bool) -> Result<()> {
    let export: Export = serde_json::from_reader(
        File::open(export).with_context(|| format!("open export {}", export.display()))?,
    )
    .context("parse Zipline export JSON")?;
    let data = export.data;
    let data_dir = data_dir
        .canonicalize()
        .with_context(|| format!("resolve DATA_DIR {}", data_dir.display()))?;
    let database = data_dir.join("nimbus.db");
    ensure!(
        database.is_file(),
        "{} is missing - start Nimbus once, then import while it is stopped",
        database.display()
    );
    let mut db = server::open(&data_dir)?;
    let now = server::iso_now();
    let uploads = data_dir.join("uploads");
    let thumbs = data_dir.join("thumbnails");

    let (owner_id, owner_username): (String, String) = db
        .query_row(
            "SELECT id, username FROM users WHERE role = 'admin' ORDER BY created_at ASC LIMIT 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .context("no administrator exists yet - complete the Nimbus setup wizard first")?;
    println!("data dir: {}", data_dir.display());
    println!("owner: {owner_username} ({owner_id})");

    let mut report = Report {
        users: Vec::new(),
        folders: 0,
        files: 0,
        files_skipped_missing: Vec::new(),
        files_skipped_existing: Vec::new(),
        thumbnails: 0,
        thumbs_failed: 0,
        short_links: 0,
        protected_files_dropped: Vec::new(),
        bytes: 0,
        errors: Vec::new(),
    };

    /* users */
    let mut existing_by_id = HashMap::new();
    let mut existing_by_name = HashMap::new();
    let mut used_usernames = HashSet::new();
    {
        let mut statement = db.prepare("SELECT id, username FROM users")?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let username: String = row.get(1)?;
            existing_by_name.insert(username.to_lowercase(), id.clone());
            existing_by_id.insert(id, username.clone());
            used_usernames.insert(username.to_lowercase());
        }
    }
    let mut user_map = HashMap::new();
    for user in &data.users {
        let username = user.username.trim();
        ensure!(
            !username.is_empty(),
            "Zipline user {} has no username",
            user.id
        );
        let key = username.to_lowercase();
        if used_usernames.contains(&key) {
            let existing_id = existing_by_id
                .contains_key(&user.id)
                .then(|| user.id.clone())
                .or_else(|| existing_by_name.get(&key).cloned())
                .with_context(|| format!("existing username {username} could not be resolved"))?;
            user_map.insert(user.id.clone(), existing_id.clone());
            report.users.push(UserReport {
                username: username.into(),
                id: existing_id,
                reused: true,
                password: None,
            });
            continue;
        }
        let id = security::random_id(10);
        let password = security::random_id(9);
        let quota: i64 = if user.id == "cmrqusy8l000501p78o0surxh" {
            100_000_000_000
        } else {
            0
        };
        let created = user.created_at.clone().unwrap_or_else(|| now.clone());
        if !dry_run {
            db.execute(
                "INSERT INTO users (id, username, password_hash, role, status, display_name, quota_bytes,
                   max_upload_bytes, file_limit, must_change_password, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'user', 'active', ?4, ?5, 0, 0, 1, ?6, ?7)",
                params![
                    id,
                    username,
                    security::hash_password(&password),
                    user.display_name,
                    quota,
                    created,
                    now,
                ],
            )?;
        }
        used_usernames.insert(key);
        user_map.insert(user.id.clone(), id.clone());
        report.users.push(UserReport {
            username: username.into(),
            id,
            reused: false,
            password: (!dry_run).then_some(password),
        });
    }

    /* folders */
    let existing_folders: HashSet<String> = {
        let mut statement = db.prepare("SELECT id FROM folders")?;
        let mut rows = statement.query([])?;
        let mut set = HashSet::new();
        while let Some(row) = rows.next()? {
            set.insert(row.get::<_, String>(0)?);
        }
        set
    };
    let mut folder_rows = Vec::new();
    for folder in &data.folders {
        let Some(user_id) = user_map.get(&folder.user_id) else {
            continue;
        };
        if existing_folders.contains(&folder.id) {
            continue;
        }
        folder_rows.push(FolderRow {
            id: folder.id.clone(),
            user_id: user_id.clone(),
            name: folder
                .name
                .as_deref()
                .unwrap_or("Folder")
                .chars()
                .take(80)
                .collect(),
            is_public: i64::from(folder.public.unwrap_or(false)),
            created_at: folder.created_at.clone().unwrap_or_else(|| now.clone()),
        });
    }
    report.folders = folder_rows.len();
    let folder_owner: HashMap<String, String> = folder_rows
        .iter()
        .map(|folder| (folder.id.clone(), folder.user_id.clone()))
        .collect();
    let mut folder_by_file = HashMap::new();
    for folder in &data.folders {
        for file_id in &folder.files {
            folder_by_file.insert(file_id.clone(), folder.id.clone());
        }
    }

    /* files */
    let existing_names: HashSet<String> = {
        let mut statement = db.prepare("SELECT name FROM files")?;
        let mut rows = statement.query([])?;
        let mut set = HashSet::new();
        while let Some(row) = rows.next()? {
            set.insert(row.get::<_, String>(0)?);
        }
        set
    };
    let mut existing_ids: HashSet<String> = {
        let mut statement = db.prepare("SELECT id FROM files")?;
        let mut rows = statement.query([])?;
        let mut set = HashSet::new();
        while let Some(row) = rows.next()? {
            set.insert(row.get::<_, String>(0)?);
        }
        set
    };
    let on_disk: HashSet<String> = match fs::read_dir(&uploads) {
        Ok(entries) => {
            let mut set = HashSet::new();
            for entry in entries {
                let name = entry?.file_name().to_string_lossy().into_owned();
                if !name.starts_with('.') {
                    set.insert(name);
                }
            }
            set
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => HashSet::new(),
        Err(error) => return Err(error).context("read uploads directory"),
    };

    let mut file_rows = Vec::new();
    let mut pending = Vec::new();
    for file in &data.files {
        let name = file.name.as_str();
        if existing_names.contains(name) {
            report.files_skipped_existing.push(name.into());
            continue;
        }
        if !valid_basename(name) {
            report
                .errors
                .push(format!("skipped unsafe Zipline filename: {name}"));
            continue;
        }
        if !on_disk.contains(name) {
            report.files_skipped_missing.push(name.into());
            continue;
        }
        let source = uploads.join(name);
        let Ok(metadata) = fs::metadata(&source) else {
            report.files_skipped_missing.push(name.into());
            continue;
        };
        let Some(owner) = user_map.get(&file.user_id) else {
            report.files_skipped_missing.push(name.into());
            continue;
        };
        let mut id = security::random_id(10);
        while existing_ids.contains(&id) {
            id = security::random_id(10);
        }
        existing_ids.insert(id.clone());

        let mime = file
            .mime
            .clone()
            .unwrap_or_else(|| "application/octet-stream".into());
        let wanted_folder = file
            .folder_id
            .clone()
            .or_else(|| folder_by_file.get(&file.id).cloned());
        let folder_id = wanted_folder.filter(|folder| folder_owner.get(folder) == Some(owner));
        if file.password.is_some() {
            report.protected_files_dropped.push(name.into());
        }
        let size = i64::try_from(metadata.len()).unwrap_or(i64::MAX);
        report.bytes += size;
        let index = file_rows.len();
        file_rows.push(FileRow {
            id: id.clone(),
            user_id: owner.clone(),
            name: name.into(),
            original_name: file
                .original_name
                .as_deref()
                .unwrap_or(name)
                .chars()
                .take(180)
                .collect(),
            ext: extension_of(name),
            mime: mime.clone(),
            size,
            path: source.to_string_lossy().into_owned(),
            created_at: file.created_at.clone().unwrap_or_else(|| now.clone()),
            max_views: file.max_views.unwrap_or(0),
            views: file.views.unwrap_or(0),
            folder_id,
            thumbnail: None,
            width: None,
            height: None,
        });
        if mime.starts_with("image/") {
            pending.push((index, id, source));
        }
    }

    println!(
        "files to import: {} ({:.2} GB)",
        file_rows.len(),
        report.bytes as f64 / 1e9
    );
    println!("missing on disk: {}", report.files_skipped_missing.len());

    /* thumbnails */
    if !dry_run && !pending.is_empty() {
        fs::create_dir_all(&thumbs)?;
        let total = pending.len();
        let workers = 6.min(total);
        let chunk = total.div_ceil(workers);
        let results = std::thread::scope(|scope| {
            let handles: Vec<_> = pending
                .chunks(chunk)
                .map(|chunk| {
                    let thumbs = &thumbs;
                    scope.spawn(move || {
                        chunk
                            .iter()
                            .map(|(index, id, source)| {
                                let out = thumbs.join(format!("{id}.webp"));
                                match thumbnail(source, &out) {
                                    Ok((width, height)) => Ok((*index, out, width, height)),
                                    Err(error) => {
                                        let _ = fs::remove_file(&out);
                                        Err((source.clone(), error))
                                    }
                                }
                            })
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            handles
                .into_iter()
                .flat_map(|handle| handle.join().expect("thumbnail worker panicked"))
                .collect::<Vec<_>>()
        });
        for (done, result) in results.into_iter().enumerate() {
            match result {
                Ok((index, out, width, height)) => {
                    let row = &mut file_rows[index];
                    row.thumbnail = Some(out.to_string_lossy().into_owned());
                    row.width = Some(width);
                    row.height = Some(height);
                    report.thumbnails += 1;
                }
                Err((source, error)) => {
                    report.thumbs_failed += 1;
                    report.errors.push(format!(
                        "thumb {}: {error:#}",
                        source.file_name().unwrap_or_default().to_string_lossy()
                    ));
                }
            }
            if (done + 1) % 200 == 0 {
                println!("  thumbnails {}/{}", done + 1, total);
            }
        }
        println!(
            "thumbnails done: {}, failed: {}",
            report.thumbnails, report.thumbs_failed
        );
    }

    /* short links */
    let mut existing_codes: HashSet<String> = {
        let mut statement = db.prepare("SELECT code FROM short_links")?;
        let mut rows = statement.query([])?;
        let mut set = HashSet::new();
        while let Some(row) = rows.next()? {
            set.insert(row.get::<_, String>(0)?);
        }
        set
    };
    let mut link_rows = Vec::new();
    for url in &data.urls {
        let Some(user_id) = user_map.get(&url.user_id) else {
            continue;
        };
        if url.enabled != Some(true) {
            continue;
        }
        let mut codes = vec![url.code.clone()];
        if let Some(vanity) = &url.vanity
            && vanity != &url.code
        {
            codes.push(vanity.clone());
        }
        for code in codes {
            if !existing_codes.insert(code.clone()) {
                continue;
            }
            link_rows.push(LinkRow {
                id: security::random_id(10),
                code,
                url: url.destination.clone(),
                user_id: user_id.clone(),
                created_at: url.created_at.clone().unwrap_or_else(|| now.clone()),
                clicks: url.views.unwrap_or(0),
            });
        }
    }
    report.short_links = link_rows.len();

    /* write */
    if !dry_run {
        let transaction = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        {
            let mut insert = transaction.prepare(
                "INSERT INTO folders (id, user_id, name, color, is_public, created_at)
                 VALUES (?1, ?2, ?3, 'amber', ?4, ?5)",
            )?;
            for folder in &folder_rows {
                insert.execute(params![
                    folder.id,
                    folder.user_id,
                    folder.name,
                    folder.is_public,
                    folder.created_at,
                ])?;
            }
        }
        {
            let mut insert = transaction.prepare(
                "INSERT INTO files (id, user_id, name, original_name, ext, mime, size, width, height,
                   path, thumbnail, created_at, expires_at, max_views, views, password_hash, protected,
                   removed_gps, folder_id, upload_ip, upload_user_agent, uploaded_public)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, NULL, ?13, ?14,
                   NULL, 0, 0, ?15, NULL, NULL, 0)",
            )?;
            for row in &file_rows {
                insert.execute(params![
                    row.id,
                    row.user_id,
                    row.name,
                    row.original_name,
                    row.ext,
                    row.mime,
                    row.size,
                    row.width,
                    row.height,
                    row.path,
                    row.thumbnail,
                    row.created_at,
                    row.max_views,
                    row.views,
                    row.folder_id,
                ])?;
            }
        }
        {
            let mut insert = transaction.prepare(
                "INSERT INTO short_links (id, code, url, user_id, created_at, clicks)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )?;
            for link in &link_rows {
                insert.execute(params![
                    link.id,
                    link.code,
                    link.url,
                    link.user_id,
                    link.created_at,
                    link.clicks,
                ])?;
            }
        }
        {
            let mut setting = transaction.prepare(
                "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            )?;
            for (key, value) in SETTINGS {
                setting.execute(params![key, value, now])?;
            }
        }
        transaction.execute(
            "UPDATE users SET quota_bytes = 0 WHERE id = ?1",
            [&owner_id],
        )?;
        transaction.commit()?;
        report.files = file_rows.len();
    }

    /* report */
    let dir = tempfile::Builder::new()
        .prefix("nimbus-import-")
        .tempdir_in(std::env::temp_dir())
        .context("create private report directory")?;
    let path = dir.path().join("report.json");
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)?;
    file.write_all(serde_json::to_string_pretty(&report)?.as_bytes())?;
    file.sync_all()?;
    println!("\n=== import report ===");
    println!(
        "{}",
        serde_json::to_string_pretty(&json!({
            "users": report.users,
            "folders": report.folders,
            "files": report.files,
            "filesSkippedMissing": report.files_skipped_missing,
            "filesSkippedExisting": report.files_skipped_existing,
            "thumbnails": report.thumbnails,
            "thumbsFailed": report.thumbs_failed,
            "shortLinks": report.short_links,
            "protectedFilesDropped": report.protected_files_dropped,
            "bytes": report.bytes,
            "thumbnailsFailedSample": report.errors.iter().take(10).collect::<Vec<_>>(),
        }))?
    );
    println!("\nreport written to {}", path.display());
    if report.users.iter().any(|user| user.password.is_some()) {
        println!(
            "The report contains temporary passwords. Distribute them, then delete it:\n  shred -u {} && rmdir {}",
            path.display(),
            dir.path().display()
        );
    } else {
        println!(
            "Delete it when you are done:\n  rm -rf {}",
            dir.path().display()
        );
    }
    // Keep the directory alive until after the messages above.
    std::mem::forget(dir);
    Ok(())
}

fn valid_basename(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains(['/', '\\', '\0'])
        && Path::new(name).file_name().and_then(|n| n.to_str()) == Some(name)
}

fn extension_of(filename: &str) -> String {
    let ext = Path::new(filename)
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default()
        .to_lowercase();
    if !ext.is_empty() && ext.len() <= 12 && ext.chars().all(|ch| ch.is_ascii_alphanumeric()) {
        ext
    } else {
        String::new()
    }
}

fn thumbnail(source: &Path, destination: &Path) -> Result<(u32, u32)> {
    let reader = ImageReader::open(source)?.with_guessed_format()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(16_384);
    limits.max_image_height = Some(16_384);
    limits.max_alloc = Some(256_000_000);
    let mut reader = reader;
    reader.limits(limits);
    let mut decoder = reader.into_decoder()?;
    let orientation = decoder.orientation()?;
    let mut image = DynamicImage::from_decoder(decoder)?;
    image.apply_orientation(orientation);
    let image = if image.width() > 900 || image.height() > 900 {
        image.thumbnail(900, 900)
    } else {
        image
    };
    let (width, height) = (image.width(), image.height());
    let mut output = File::create(destination)?;
    image.write_to(&mut output, ImageFormat::WebP)?;
    output.sync_all()?;
    Ok((width, height))
}

/* ------------------------------------------------------- backfill CLI --- */

pub struct Backfill<'a> {
    pub data_dir: &'a Path,
    pub dry_run: bool,
    /// 0 means no limit.
    pub limit: usize,
    pub force: bool,
    pub kind: Option<&'a str>,
}

struct BackfillRow {
    id: String,
    name: String,
    ext: String,
    mime: String,
    path: String,
    thumbnail: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PreviewKind {
    Video,
    Pdf,
}

impl PreviewKind {
    fn of(mime: &str, ext: &str) -> Option<Self> {
        let mime = mime.to_ascii_lowercase();
        let ext = ext.to_ascii_lowercase();
        const VIDEO_EXTENSIONS: &[&str] = &[
            "mp4", "m4v", "webm", "mov", "mkv", "avi", "ogv", "mpg", "mpeg", "3gp", "ts",
        ];
        if mime.starts_with("video/") || VIDEO_EXTENSIONS.contains(&ext.as_str()) {
            Some(Self::Video)
        } else if mime == "application/pdf" || ext == "pdf" {
            Some(Self::Pdf)
        } else {
            None
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Video => "video",
            Self::Pdf => "pdf",
        }
    }
}

/// Generate missing video poster frames and PDF first-page previews.
pub fn backfill_thumbnails(options: Backfill<'_>) -> Result<()> {
    let only = match options.kind {
        None | Some("") => None,
        Some("video") => Some(PreviewKind::Video),
        Some("pdf") => Some(PreviewKind::Pdf),
        Some(other) => anyhow::bail!("--kind must be \"video\" or \"pdf\", not {other:?}"),
    };
    let data_dir = options
        .data_dir
        .canonicalize()
        .with_context(|| format!("resolve DATA_DIR {}", options.data_dir.display()))?;
    ensure!(
        data_dir.join("nimbus.db").is_file(),
        "{} is missing - run Nimbus once first",
        data_dir.join("nimbus.db").display()
    );
    let db = server::open(&data_dir)?;
    let rows: Vec<BackfillRow> = {
        let mut statement = db.prepare(
            "SELECT id, name, coalesce(ext, ''), mime, path, thumbnail
               FROM files
              WHERE mime LIKE 'video/%' OR lower(coalesce(ext, '')) = 'pdf' OR mime = 'application/pdf'
              ORDER BY created_at DESC",
        )?;
        let mut rows = statement.query([])?;
        let mut result = Vec::new();
        while let Some(row) = rows.next()? {
            result.push(BackfillRow {
                id: row.get(0)?,
                name: row.get(1)?,
                ext: row.get(2)?,
                mime: row.get(3)?,
                path: row.get(4)?,
                thumbnail: row.get(5)?,
            });
        }
        result
    };
    let queue: Vec<(BackfillRow, PreviewKind)> = rows
        .into_iter()
        .filter_map(|row| {
            let kind = PreviewKind::of(&row.mime, &row.ext)?;
            if only.is_some_and(|only| only != kind) {
                return None;
            }
            if !options.force
                && row
                    .thumbnail
                    .as_deref()
                    .is_some_and(|thumbnail| Path::new(thumbnail).is_file())
            {
                return None;
            }
            Some((row, kind))
        })
        .collect();
    let total = queue.len();
    let queue = if options.limit > 0 {
        &queue[..total.min(options.limit)]
    } else {
        &queue[..]
    };
    println!(
        "media files: {} need thumbnails{}{}",
        total,
        if options.limit > 0 {
            format!(", processing {}", queue.len())
        } else {
            String::new()
        },
        if options.dry_run { " (dry run)" } else { "" }
    );

    let mut generated = 0;
    let mut failed = 0;
    let mut missing = 0;
    let mut skipped = 0;
    let tmp = data_dir.join("tmp");
    let thumbs = data_dir.join("thumbnails");
    fs::create_dir_all(&tmp)?;
    fs::create_dir_all(&thumbs)?;
    for (index, (row, kind)) in queue.iter().enumerate() {
        let label = format!(
            "{}/{} {} {}",
            index + 1,
            queue.len(),
            kind.label(),
            row.name
        );
        let source = Path::new(&row.path);
        if !source.is_file() {
            missing += 1;
            println!("{label} - missing on disk");
            continue;
        }
        if options.dry_run {
            generated += 1;
            println!("{label} - would generate");
            continue;
        }
        let mime = match kind {
            PreviewKind::Pdf => "application/pdf",
            PreviewKind::Video => "video/mp4",
        };
        let details = media::inspect(source, &tmp, mime, false, true);
        let Some(thumbnail) = details.thumbnail else {
            skipped += 1;
            println!("{label} - no thumbnail produced");
            continue;
        };
        let output = thumbs.join(format!("{}.webp", row.id));
        if let Err(error) = thumbnail.persist(&output) {
            failed += 1;
            println!("{label} - failed: {}", error.error);
            continue;
        }
        let (width, height) = match kind {
            PreviewKind::Video => video_dimensions(source).unwrap_or((0, 0)),
            PreviewKind::Pdf => (0, 0),
        };
        let (width, height) = (
            (width > 0).then_some(width as i64),
            (height > 0).then_some(height as i64),
        );
        db.execute(
            "UPDATE files SET thumbnail = ?1, width = COALESCE(?2, width), height = COALESCE(?3, height) WHERE id = ?4",
            params![output.to_string_lossy(), width, height, row.id],
        )?;
        generated += 1;
        println!("{label} - ok");
    }
    println!("done: {generated} generated, {skipped} skipped, {failed} failed, {missing} missing");
    Ok(())
}

fn video_dimensions(source: &Path) -> Option<(u32, u32)> {
    let output = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height",
            "-of",
            "csv=p=0:s=x",
        ])
        .arg(source)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut parts = text.trim().split('x');
    let width = parts.next()?.parse().ok()?;
    let height = parts.next()?.parse().ok()?;
    Some((width, height))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extension_of_matches_node_rules() {
        assert_eq!(extension_of("Photo.JPG"), "jpg");
        assert_eq!(extension_of("archive.tar.gz"), "gz");
        assert_eq!(extension_of("no-extension"), "");
        assert_eq!(extension_of("bad.extension-is-way-too-long"), "");
        assert_eq!(extension_of("bad.we!rd"), "");
    }

    #[test]
    fn basenames_cannot_escape_the_upload_directory() {
        assert!(valid_basename("photo.png"));
        assert!(!valid_basename("../photo.png"));
        assert!(!valid_basename("a/b.png"));
        assert!(!valid_basename("a\\b.png"));
        assert!(!valid_basename(".."));
        assert!(!valid_basename(""));
    }

    #[test]
    fn preview_kind_detects_video_and_pdf_by_mime_or_extension() {
        assert!(matches!(
            PreviewKind::of("video/mp4", ""),
            Some(PreviewKind::Video)
        ));
        assert!(matches!(
            PreviewKind::of("application/octet-stream", "MKV"),
            Some(PreviewKind::Video)
        ));
        assert!(matches!(
            PreviewKind::of("application/pdf", ""),
            Some(PreviewKind::Pdf)
        ));
        assert!(matches!(
            PreviewKind::of("application/octet-stream", "pdf"),
            Some(PreviewKind::Pdf)
        ));
        assert!(PreviewKind::of("image/png", "png").is_none());
    }
}
