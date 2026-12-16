//! Streaming, checksummed Nimbus backups with verify and atomic restore.

use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{self, BufReader, BufWriter, Read, Write},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Component, Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, SystemTime},
};

use aes_gcm::{
    Aes256Gcm, KeyInit,
    aead::{Aead, Payload},
};
use anyhow::{Context, Result, bail, ensure};
use axum::{
    Extension, Router,
    body::{Body, Bytes},
    extract::{Path as RoutePath, State},
    http::{HeaderValue, StatusCode as Status, header},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use hkdf::Hkdf;
use rand::RngCore;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::{Builder as TempBuilder, TempDir};

use crate::{
    auth, database,
    server::{
        App, HttpError, HttpResult, RequestInfo, VERSION, error, iso_at, iso_now, json_body,
        now_ms, number_setting, setting,
    },
};

const ENC_MAGIC: &[u8; 10] = b"NIMBUSENC1";
const ENC_CHUNK: usize = 1024 * 1024;
const SECRET_FILE: &str = ".nimbus-secret";
static BACKUP_RUNNING: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Scope {
    Core,
    Full,
}

impl Scope {
    pub fn parse(value: &str) -> Result<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "core" => Ok(Self::Core),
            "full" => Ok(Self::Full),
            other => bail!("unknown backup scope {other:?}; expected core or full"),
        }
    }
    fn label(self) -> &'static str {
        match self {
            Self::Core => "core",
            Self::Full => "full",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Format {
    Gzip,
    Zstd,
}

impl Format {
    fn extension(self) -> &'static str {
        match self {
            Self::Gzip => ".tar.gz",
            Self::Zstd => ".tar.zst",
        }
    }
}

#[derive(Clone, Debug)]
pub struct CreateOptions {
    pub label: String,
    pub scope: Scope,
    pub format: Format,
    pub encrypt: bool,
    /// Legacy archives omit recovery codes, invites, and 2FA material, matching server/backups.js.
    pub legacy_strip: bool,
    pub user_id: Option<String>,
}

impl CreateOptions {
    pub fn cli(label: String, scope: Scope, encrypt: bool) -> Self {
        Self {
            label,
            scope,
            format: Format::Zstd,
            encrypt,
            legacy_strip: false,
            user_id: None,
        }
    }
    pub fn legacy(label: String) -> Self {
        Self {
            label,
            scope: Scope::Core,
            format: Format::Gzip,
            encrypt: false,
            legacy_strip: true,
            user_id: None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ManifestEntry {
    pub path: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    #[serde(default)]
    pub product: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub schema_version: Option<i64>,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub data_dir: Option<String>,
    #[serde(default)]
    pub files: i64,
    #[serde(default)]
    pub bytes: i64,
    #[serde(default)]
    pub users: i64,
    #[serde(default)]
    pub includes: Vec<String>,
    #[serde(default)]
    pub warning: Option<String>,
    #[serde(default)]
    pub entries: Vec<ManifestEntry>,
    #[serde(default)]
    pub total_bytes: Option<u64>,
    #[serde(default)]
    pub archive: Option<Value>,
    #[serde(default)]
    pub user: Option<Value>,
}

#[derive(Clone, Debug)]
struct ArchiveFile {
    source: PathBuf,
    archive: String,
    size: u64,
    sha256: String,
    mode: u32,
    mtime: u64,
}

#[derive(Debug)]
pub struct BackupResult {
    pub name: String,
    pub path: PathBuf,
    pub size: u64,
    pub created_at: String,
    pub manifest: Manifest,
}

pub struct VerifiedArchive {
    pub manifest: Manifest,
    #[allow(dead_code)]
    temp: TempDir,
    pub database: Option<PathBuf>,
    pub encrypted: bool,
}

struct BackupLock {
    path: PathBuf,
}

impl Drop for BackupLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
        BACKUP_RUNNING.store(false, Ordering::SeqCst);
    }
}

fn acquire_lock(data: &Path) -> Result<BackupLock> {
    ensure!(
        !BACKUP_RUNNING.swap(true, Ordering::SeqCst),
        "a backup is already running"
    );
    let dir = data.join("tmp");
    fs::create_dir_all(&dir)?;
    let path = dir.join("backup.lock");
    for attempt in 0..2 {
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
        {
            Ok(mut file) => {
                let _ = writeln!(file, "{} {}", std::process::id(), iso_now());
                return Ok(BackupLock { path });
            }
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists && attempt == 0 => {
                let stale = fs::metadata(&path)
                    .and_then(|metadata| metadata.modified())
                    .ok()
                    .and_then(|modified| SystemTime::now().duration_since(modified).ok())
                    .is_some_and(|age| age > Duration::from_secs(6 * 3600));
                if stale {
                    let _ = fs::remove_file(&path);
                    continue;
                }
                BACKUP_RUNNING.store(false, Ordering::SeqCst);
                bail!("a backup is already running");
            }
            Err(err) => {
                BACKUP_RUNNING.store(false, Ordering::SeqCst);
                return Err(err.into());
            }
        }
    }
    BACKUP_RUNNING.store(false, Ordering::SeqCst);
    bail!("a backup is already running")
}

pub fn running() -> bool {
    BACKUP_RUNNING.load(Ordering::SeqCst)
}

pub fn safe_name(name: &str) -> bool {
    if name.len() > 220 || name.contains('/') || name.contains('\\') || name.contains("..") {
        return false;
    }
    let lower = name.to_ascii_lowercase();
    lower.starts_with("nimbus-")
        && (lower.ends_with(".tar.gz")
            || lower.ends_with(".tar.zst")
            || lower.ends_with(".tar.zst.enc"))
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

pub fn backup_path(data: &Path, name: &str) -> Option<PathBuf> {
    safe_name(name).then(|| data.join("backups").join(name))
}

fn iso_mtime(path: &Path) -> String {
    let millis = fs::metadata(path)
        .and_then(|metadata| metadata.modified())
        .ok()
        .and_then(|modified| modified.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map_or_else(now_ms, |duration| duration.as_millis() as i64);
    iso_at(millis)
}

pub fn list_backups(data: &Path) -> Vec<Value> {
    let directory = data.join("backups");
    let Ok(entries) = fs::read_dir(directory) else {
        return Vec::new();
    };
    let mut backups = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !safe_name(&name) {
                return None;
            }
            let path = entry.path();
            let size = entry.metadata().ok()?.len();
            Some(json!({"name":name,"size":size,"createdAt":iso_mtime(&path)}))
        })
        .collect::<Vec<_>>();
    backups.sort_by(|a, b| {
        b["createdAt"]
            .as_str()
            .unwrap_or_default()
            .cmp(a["createdAt"].as_str().unwrap_or_default())
    });
    backups
}

pub fn prune(data: &Path, retention: i64) -> Vec<String> {
    let keep = retention.max(1) as usize;
    let backups = list_backups(data);
    let mut removed = Vec::new();
    for backup in backups.into_iter().skip(keep) {
        let Some(name) = backup["name"].as_str() else {
            continue;
        };
        if let Some(path) = backup_path(data, name)
            && fs::remove_file(path).is_ok()
        {
            removed.push(name.to_owned());
        }
    }
    if !removed.is_empty() {
        eprintln!("old backups pruned: removed={} keep={keep}", removed.len());
    }
    removed
}

fn safe_label(label: &str) -> String {
    let label = label
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '-'
            }
        })
        .take(24)
        .collect::<String>();
    if label.is_empty() {
        "manual".into()
    } else {
        label
    }
}

fn stamp() -> String {
    iso_now().replace([':', '.'], "-")
}

fn archive_name(label: &str, format: Format, user: Option<&str>, encrypt: bool) -> String {
    let label = safe_label(label);
    let user = user.map(|_| "user-".to_owned());
    let enc = if encrypt { ".enc" } else { "" };
    format!(
        "nimbus-{}-{}{}{}{}",
        stamp(),
        user.unwrap_or_default(),
        label,
        format.extension(),
        enc
    )
}

fn file_hash(path: &Path) -> Result<(u64, String)> {
    let mut file = File::open(path).with_context(|| format!("open {}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 256 * 1024];
    let mut size = 0u64;
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        size += read as u64;
        hasher.update(&buffer[..read]);
    }
    Ok((size, data_encoding::HEXLOWER.encode(&hasher.finalize())))
}

struct HashingReader<R> {
    inner: R,
    hasher: Sha256,
}

impl<R: Read> Read for HashingReader<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let read = self.inner.read(buffer)?;
        self.hasher.update(&buffer[..read]);
        Ok(read)
    }
}

fn encryption_key(material: &[u8], salt: &[u8]) -> [u8; 32] {
    let hkdf = Hkdf::<Sha256>::new(Some(salt), material);
    let mut key = [0u8; 32];
    hkdf.expand(b"nimbus-backup-v1", &mut key)
        .expect("32-byte HKDF output");
    key
}

pub fn key_material() -> Option<Vec<u8>> {
    let value = std::env::var("NIMBUS_BACKUP_KEY").ok()?.trim().to_owned();
    if value.is_empty() {
        return None;
    }
    if value.len() == 64
        && value.chars().all(|c| c.is_ascii_hexdigit())
        && let Ok(bytes) = data_encoding::HEXLOWER.decode(value.to_ascii_lowercase().as_bytes())
    {
        return Some(bytes);
    }
    if let Ok(bytes) = STANDARD.decode(&value)
        && bytes.len() == 32
    {
        return Some(bytes);
    }
    Some(value.into_bytes())
}

fn require_key() -> Result<Vec<u8>> {
    key_material().ok_or_else(|| {
        anyhow::anyhow!("NIMBUS_BACKUP_KEY is required for encrypted backup archives")
    })
}

struct EncryptWriter<W: Write> {
    inner: W,
    cipher: Aes256Gcm,
    nonce_prefix: [u8; 8],
    counter: u32,
}

impl<W: Write> EncryptWriter<W> {
    fn new(mut inner: W, material: &[u8]) -> Result<Self> {
        let mut salt = [0u8; 16];
        let mut nonce_prefix = [0u8; 8];
        rand::thread_rng().fill_bytes(&mut salt);
        rand::thread_rng().fill_bytes(&mut nonce_prefix);
        let key = encryption_key(material, &salt);
        inner.write_all(ENC_MAGIC)?;
        inner.write_all(&salt)?;
        inner.write_all(&nonce_prefix)?;
        Ok(Self {
            inner,
            cipher: Aes256Gcm::new_from_slice(&key).expect("AES-256 key"),
            nonce_prefix,
            counter: 0,
        })
    }

    fn nonce(&mut self) -> [u8; 12] {
        let mut nonce = [0u8; 12];
        nonce[..8].copy_from_slice(&self.nonce_prefix);
        nonce[8..].copy_from_slice(&self.counter.to_be_bytes());
        self.counter = self.counter.wrapping_add(1);
        nonce
    }

    fn frame(&mut self, plain: &[u8]) -> io::Result<()> {
        let nonce = self.nonce();
        let ciphertext = self
            .cipher
            .encrypt(
                &nonce.into(),
                Payload {
                    msg: plain,
                    aad: ENC_MAGIC,
                },
            )
            .map_err(|_| io::Error::other("backup encryption failed"))?;
        self.inner
            .write_all(&(ciphertext.len() as u32).to_le_bytes())?;
        self.inner.write_all(&ciphertext)?;
        Ok(())
    }

    fn finish(mut self) -> io::Result<W> {
        self.frame(&[])?;
        self.inner.flush()?;
        Ok(self.inner)
    }
}

impl<W: Write> Write for EncryptWriter<W> {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        for chunk in buffer.chunks(ENC_CHUNK) {
            self.frame(chunk)?;
        }
        Ok(buffer.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

struct DecryptReader<R: Read> {
    inner: R,
    cipher: Aes256Gcm,
    nonce_prefix: [u8; 8],
    counter: u32,
    buffer: Vec<u8>,
    offset: usize,
    finished: bool,
}

impl<R: Read> DecryptReader<R> {
    fn new(mut inner: R, material: &[u8]) -> Result<Self> {
        let mut magic = [0u8; 10];
        inner.read_exact(&mut magic)?;
        ensure!(
            &magic == ENC_MAGIC,
            "not an encrypted Nimbus backup archive"
        );
        let mut salt = [0u8; 16];
        let mut nonce_prefix = [0u8; 8];
        inner.read_exact(&mut salt)?;
        inner.read_exact(&mut nonce_prefix)?;
        let key = encryption_key(material, &salt);
        Ok(Self {
            inner,
            cipher: Aes256Gcm::new_from_slice(&key).expect("AES-256 key"),
            nonce_prefix,
            counter: 0,
            buffer: Vec::new(),
            offset: 0,
            finished: false,
        })
    }

    fn nonce(&mut self) -> [u8; 12] {
        let mut nonce = [0u8; 12];
        nonce[..8].copy_from_slice(&self.nonce_prefix);
        nonce[8..].copy_from_slice(&self.counter.to_be_bytes());
        self.counter = self.counter.wrapping_add(1);
        nonce
    }

    fn read_frame(&mut self) -> io::Result<()> {
        if self.finished {
            return Ok(());
        }
        let mut length = [0u8; 4];
        self.inner.read_exact(&mut length)?;
        let length = u32::from_le_bytes(length) as usize;
        if !(16..=ENC_CHUNK + 16).contains(&length) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid encrypted backup frame",
            ));
        }
        let mut ciphertext = vec![0u8; length];
        self.inner.read_exact(&mut ciphertext)?;
        let nonce = self.nonce();
        let plain = self
            .cipher
            .decrypt(
                &nonce.into(),
                Payload {
                    msg: &ciphertext,
                    aad: ENC_MAGIC,
                },
            )
            .map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidData, "backup authentication failed")
            })?;
        if plain.is_empty() {
            self.finished = true;
            let mut extra = [0u8; 1];
            if self.inner.read(&mut extra)? != 0 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "trailing data after encrypted backup",
                ));
            }
        } else {
            self.buffer = plain;
            self.offset = 0;
        }
        Ok(())
    }
}

impl<R: Read> Read for DecryptReader<R> {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        while self.offset >= self.buffer.len() && !self.finished {
            self.read_frame()?;
        }
        if self.offset >= self.buffer.len() {
            return Ok(0);
        }
        let count = output.len().min(self.buffer.len() - self.offset);
        output[..count].copy_from_slice(&self.buffer[self.offset..self.offset + count]);
        self.offset += count;
        Ok(count)
    }
}

fn open_archive_reader(path: &Path) -> Result<Box<dyn Read>> {
    let file =
        BufReader::new(File::open(path).with_context(|| format!("open {}", path.display()))?);
    let name = path.to_string_lossy().to_ascii_lowercase();
    let encrypted = name.ends_with(".enc");
    let reader: Box<dyn Read> = if encrypted {
        Box::new(DecryptReader::new(file, &require_key()?)?)
    } else {
        Box::new(file)
    };
    if name.ends_with(".tar.zst") || name.ends_with(".tar.zst.enc") {
        Ok(Box::new(zstd::stream::read::Decoder::new(reader)?))
    } else if name.ends_with(".tar.gz") || name.ends_with(".tar.gz.enc") {
        Ok(Box::new(GzDecoder::new(reader)))
    } else {
        bail!("unsupported backup archive extension: {}", path.display())
    }
}

fn archive_header(path: &str, size: u64, mode: u32, mtime: u64) -> Result<tar::Header> {
    let mut header = tar::Header::new_gnu();
    header.set_path(path)?;
    header.set_size(size);
    header.set_mode(mode);
    header.set_uid(0);
    header.set_gid(0);
    header.set_mtime(mtime);
    header.set_entry_type(if path.ends_with('/') {
        tar::EntryType::Directory
    } else {
        tar::EntryType::Regular
    });
    header.set_cksum();
    Ok(header)
}

fn append_archive<W: Write>(sink: W, files: &[ArchiveFile], manifest: &Path) -> Result<W> {
    let mut builder = tar::Builder::new(sink);
    builder.mode(tar::HeaderMode::Deterministic);
    builder.follow_symlinks(false);
    let metadata = fs::metadata(manifest)?;
    let mtime = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map_or_else(now_ms, |duration| duration.as_secs() as i64) as u64;
    let mut header = archive_header("manifest.json", metadata.len(), 0o600, mtime)?;
    builder.append_data(
        &mut header,
        "manifest.json",
        BufReader::new(File::open(manifest)?),
    )?;
    for file in files {
        let expected = file.clone();
        let mut reader = HashingReader {
            inner: BufReader::new(File::open(&file.source)?),
            hasher: Sha256::new(),
        };
        let mut header = archive_header(&file.archive, file.size, file.mode, file.mtime)?;
        builder.append_data(&mut header, &file.archive, &mut reader)?;
        let digest = data_encoding::HEXLOWER.encode(&reader.hasher.finalize());
        ensure!(
            file.size == expected.size && digest == expected.sha256,
            "{} changed while the backup was being written",
            file.source.display()
        );
    }
    Ok(builder.into_inner()?)
}

fn write_archive(
    output: &Path,
    files: &[ArchiveFile],
    manifest: &Path,
    format: Format,
    encrypt: bool,
) -> Result<()> {
    if let Some(parent) = output.parent() {
        fs::create_dir_all(parent)?;
    }
    let partial = output.with_file_name(format!(
        "{}.partial",
        output.file_name().unwrap_or_default().to_string_lossy()
    ));
    let _ = fs::remove_file(&partial);
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&partial)?;
    let writer = BufWriter::new(file);
    let key = if encrypt { Some(require_key()?) } else { None };
    let result = (|| -> Result<()> {
        match (format, key.as_deref()) {
            (Format::Gzip, None) => {
                let gzip = GzEncoder::new(writer, Compression::default());
                let gzip = append_archive(gzip, files, manifest)?;
                gzip.finish()?;
            }
            (Format::Zstd, None) => {
                let encoder = zstd::stream::write::Encoder::new(writer, 3)?;
                let encoder = append_archive(encoder, files, manifest)?;
                encoder.finish()?;
            }
            (Format::Gzip, Some(key)) => {
                let encrypted = EncryptWriter::new(writer, key)?;
                let gzip = GzEncoder::new(encrypted, Compression::default());
                let gzip = append_archive(gzip, files, manifest)?;
                let encrypted = gzip.finish()?;
                encrypted.finish()?;
            }
            (Format::Zstd, Some(key)) => {
                let encrypted = EncryptWriter::new(writer, key)?;
                let encoder = zstd::stream::write::Encoder::new(encrypted, 3)?;
                let encoder = append_archive(encoder, files, manifest)?;
                let encrypted = encoder.finish()?;
                encrypted.finish()?;
            }
        }
        Ok(())
    })();
    if let Err(err) = result {
        let _ = fs::remove_file(&partial);
        return Err(err);
    }
    fs::rename(&partial, output)?;
    Ok(())
}

fn collect_tree(
    root: &Path,
    prefix: &str,
    files: &mut Vec<ArchiveFile>,
    hashes: &mut BTreeMap<String, (u64, String)>,
) -> Result<()> {
    let Ok(metadata) = fs::symlink_metadata(root) else {
        return Ok(());
    };
    if metadata.file_type().is_symlink() {
        return Ok(());
    }
    if metadata.is_file() {
        let (size, sha256) = file_hash(root)?;
        let archive = format!(
            "{prefix}/{}",
            root.file_name().unwrap_or_default().to_string_lossy()
        );
        hashes.insert(archive.clone(), (size, sha256.clone()));
        files.push(ArchiveFile {
            source: root.to_owned(),
            archive,
            size,
            sha256,
            mode: metadata.permissions().mode() & 0o777,
            mtime: metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(SystemTime::UNIX_EPOCH).ok())
                .map_or_else(now_ms, |duration| duration.as_secs() as i64)
                as u64,
        });
        return Ok(());
    }
    let mut entries = fs::read_dir(root)?.collect::<std::result::Result<Vec<_>, _>>()?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.is_dir() {
            collect_tree(
                &path,
                &format!("{prefix}/{}", entry.file_name().to_string_lossy()),
                files,
                hashes,
            )?;
        } else if meta.is_file() && !meta.file_type().is_symlink() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let archive = format!("{prefix}/{name}");
            let (size, sha256) = file_hash(&path)?;
            hashes.insert(archive.clone(), (size, sha256.clone()));
            files.push(ArchiveFile {
                source: path,
                archive,
                size,
                sha256,
                mode: meta.permissions().mode() & 0o777,
                mtime: meta
                    .modified()
                    .ok()
                    .and_then(|time| time.duration_since(SystemTime::UNIX_EPOCH).ok())
                    .map_or_else(now_ms, |duration| duration.as_secs() as i64)
                    as u64,
            });
        }
    }
    Ok(())
}

fn add_file(
    source: &Path,
    archive: &str,
    files: &mut Vec<ArchiveFile>,
    hashes: &mut BTreeMap<String, (u64, String)>,
) -> Result<bool> {
    let Ok(metadata) = fs::symlink_metadata(source) else {
        return Ok(false);
    };
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Ok(false);
    }
    let (size, sha256) = file_hash(source)?;
    hashes.insert(archive.to_owned(), (size, sha256.clone()));
    files.push(ArchiveFile {
        source: source.to_owned(),
        archive: archive.to_owned(),
        size,
        sha256,
        mode: metadata.permissions().mode() & 0o777,
        mtime: metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(SystemTime::UNIX_EPOCH).ok())
            .map_or_else(now_ms, |duration| duration.as_secs() as i64) as u64,
    });
    Ok(true)
}

fn snapshot_database(db: &Connection, path: &Path) -> Result<()> {
    if path.exists() {
        fs::remove_file(path)?;
    }
    db.execute("VACUUM INTO ?1", [path.to_string_lossy().as_ref()])?;
    Ok(())
}

fn strip_snapshot(
    path: &Path,
    legacy: bool,
    user_id: Option<&str>,
) -> Result<(i64, i64, i64, i64)> {
    let database = Connection::open(path)?;
    database.execute_batch("PRAGMA foreign_keys=OFF;")?;
    database.execute_batch(
        "DELETE FROM sessions;
         DELETE FROM login_challenges;
         DELETE FROM webauthn_challenges;
         DELETE FROM partial_uploads;",
    )?;
    if legacy {
        database.execute_batch(
            "DELETE FROM recovery_codes;
             DELETE FROM invites;
             UPDATE users SET two_factor_enabled=0, two_factor_secret=NULL;",
        )?;
    }
    if let Some(user_id) = user_id {
        // A new server or Vault table must never silently become part of a user export.
        let tables = database
            .prepare(
                "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'",
            )?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for table in tables {
            let quoted = table.replace('"', "\"\"");
            let delete = format!("DELETE FROM \"{quoted}\"");
            match table.as_str() {
                "users" => database.execute(&format!("{delete} WHERE id IS NOT ?1"), [user_id])?,
                "folders" | "files" | "short_links" | "user_preferences" | "api_tokens"
                | "passkeys" => {
                    database.execute(&format!("{delete} WHERE user_id IS NOT ?1"), [user_id])?
                }
                _ => database.execute(&delete, [])?,
            };
        }
        // Rebuild the file so deleted records cannot survive in unused SQLite pages.
        database.execute_batch("VACUUM")?;
    }
    let integrity: String = database.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
    ensure!(
        integrity == "ok",
        "backup snapshot integrity check failed: {integrity}"
    );
    let schema_version: i64 = database.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    let (files, bytes) = database.query_row(
        "SELECT COUNT(*), COALESCE(SUM(size),0) FROM files WHERE ?1 IS NULL OR user_id=?1",
        [user_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let users: i64 = database.query_row(
        "SELECT COUNT(*) FROM users WHERE ?1 IS NULL OR id=?1",
        [user_id],
        |row| row.get(0),
    )?;
    Ok((files, bytes, users, schema_version))
}

fn collect_snapshot_files(
    data: &Path,
    db: &Connection,
    scope: Scope,
    user_id: Option<&str>,
    files: &mut Vec<ArchiveFile>,
    hashes: &mut BTreeMap<String, (u64, String)>,
) -> Result<()> {
    if let Some(user_id) = user_id {
        let mut statement =
            db.prepare("SELECT path, thumbnail, frame_image FROM files WHERE user_id=?1")?;
        let rows = statement
            .query_map([user_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (path, thumbnail, frame) in rows {
            for (source, directory) in [
                (path, "uploads"),
                (thumbnail.unwrap_or_default(), "thumbnails"),
                (frame.unwrap_or_default(), "frames"),
            ] {
                if source.is_empty() {
                    continue;
                }
                let source = PathBuf::from(source);
                let Some(name) = source.file_name() else {
                    continue;
                };
                add_file(
                    &source,
                    &format!("{directory}/{}", name.to_string_lossy()),
                    files,
                    hashes,
                )?;
            }
        }
        let avatar: Option<String> =
            db.query_row("SELECT avatar FROM users WHERE id=?1", [user_id], |row| {
                row.get(0)
            })?;
        if let Some(avatar) = avatar {
            let name = Path::new(&avatar).file_name().unwrap_or_default();
            add_file(
                &data.join("avatars").join(name),
                &format!("avatars/{}", name.to_string_lossy()),
                files,
                hashes,
            )?;
        }
    } else {
        for directory in ["uploads", "thumbnails", "frames", "avatars"] {
            collect_tree(&data.join(directory), directory, files, hashes)?;
        }
        add_file(
            &data.join("caddy").join("Caddyfile"),
            "caddy/Caddyfile",
            files,
            hashes,
        )?;
        if scope == Scope::Full {
            collect_tree(&data.join("storage"), "storage", files, hashes)?;
        }
    }
    Ok(())
}

fn validate_references(
    db: &Connection,
    user_id: Option<&str>,
    files: &[ArchiveFile],
) -> Result<()> {
    let archive_paths = files
        .iter()
        .map(|file| file.archive.as_str())
        .collect::<HashSet<_>>();
    let mut statement = db
        .prepare("SELECT path, thumbnail, frame_image FROM files WHERE ?1 IS NULL OR user_id=?1")?;
    let rows = statement
        .query_map([user_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (path, thumbnail, frame_image) in rows {
        for (stored, directory) in [
            (path, "uploads"),
            (thumbnail.unwrap_or_default(), "thumbnails"),
            (frame_image.unwrap_or_default(), "frames"),
        ] {
            if stored.is_empty() {
                continue;
            }
            let name = Path::new(&stored)
                .file_name()
                .ok_or_else(|| anyhow::anyhow!("invalid asset path in snapshot: {stored}"))?;
            let archive = format!("{directory}/{}", name.to_string_lossy());
            ensure!(
                archive_paths.contains(archive.as_str()),
                "snapshot references {} but the file is missing from the backup set",
                stored
            );
        }
    }
    if let Some(user_id) = user_id {
        let avatar: Option<String> = db
            .query_row("SELECT avatar FROM users WHERE id=?1", [user_id], |row| {
                row.get(0)
            })
            .optional()?
            .flatten();
        if let Some(avatar) = avatar {
            let name = Path::new(&avatar).file_name().unwrap_or_default();
            let archive = format!("avatars/{}", name.to_string_lossy());
            ensure!(
                archive_paths.contains(archive.as_str()),
                "snapshot references avatar {avatar} but the file is missing from the backup set"
            );
        }
    }
    Ok(())
}

fn create_archive(
    data: &Path,
    db: &Connection,
    output: &Path,
    options: &CreateOptions,
) -> Result<BackupResult> {
    let label = safe_label(&options.label);
    let temp = TempBuilder::new()
        .prefix("backup-")
        .tempdir_in(data.join("tmp"))?;
    let snapshot = temp.path().join("nimbus.db");
    snapshot_database(db, &snapshot)?;
    let (file_count, bytes, users, schema_version) =
        strip_snapshot(&snapshot, options.legacy_strip, options.user_id.as_deref())?;

    let mut files = Vec::new();
    let mut hashes = BTreeMap::new();
    add_file(&snapshot, "nimbus.db", &mut files, &mut hashes)?;
    if options.user_id.is_none() {
        add_file(
            &data.join(SECRET_FILE),
            SECRET_FILE,
            &mut files,
            &mut hashes,
        )?;
    }
    let snapshot_db = Connection::open(&snapshot)?;
    collect_snapshot_files(
        data,
        &snapshot_db,
        options.scope,
        options.user_id.as_deref(),
        &mut files,
        &mut hashes,
    )?;
    files.sort_by(|a, b| a.archive.cmp(&b.archive));
    validate_references(&snapshot_db, options.user_id.as_deref(), &files)?;

    let user = if let Some(user_id) = options.user_id.as_deref() {
        snapshot_db
            .query_row(
                "SELECT id, username, display_name, email FROM users WHERE id=?1",
                [user_id],
                |row| {
                    Ok(json!({
                        "id":row.get::<_,String>(0)?,
                        "username":row.get::<_,String>(1)?,
                        "displayName":row.get::<_,Option<String>>(2)?,
                        "email":row.get::<_,Option<String>>(3)?,
                    }))
                },
            )
            .optional()?
    } else {
        None
    };

    let mut includes = vec![
        "nimbus.db".to_owned(),
        "uploads/".to_owned(),
        "thumbnails/".to_owned(),
        "frames/".to_owned(),
        "avatars/".to_owned(),
    ];
    if options.scope == Scope::Full {
        includes.push("storage/".to_owned());
    }
    if options.user_id.is_none() && data.join("caddy/Caddyfile").is_file() {
        includes.push("caddy/Caddyfile".to_owned());
    }
    if options.user_id.is_none() && data.join(SECRET_FILE).is_file() {
        includes.push(SECRET_FILE.to_owned());
    }
    let warning = if options.legacy_strip {
        if options.user_id.is_some() {
            "Single-account backup for manual recovery. Vaults and the instance secret are omitted. Encrypted files require the original instance secret.".to_owned()
        } else {
            "Restore while Nimbus is stopped. Sessions, 2FA secrets, recovery codes, and invites are omitted.".to_owned()
        }
    } else {
        "Restore while Nimbus is stopped. Sessions and pending authentication challenges are omitted; TOTP secrets are retained.".to_owned()
    };
    let manifest = Manifest {
        product: "Nimbus".into(),
        version: VERSION.into(),
        schema_version: Some(schema_version),
        created_at: iso_now(),
        label: Some(label.clone()),
        kind: options.user_id.as_ref().map(|_| "user".into()),
        scope: Some(options.scope.label().into()),
        data_dir: data
            .canonicalize()
            .ok()
            .map(|path| path.to_string_lossy().into_owned()),
        files: file_count,
        bytes,
        users,
        includes,
        warning: Some(warning),
        entries: files
            .iter()
            .map(|file| ManifestEntry {
                path: file.archive.clone(),
                size: file.size,
                sha256: file.sha256.clone(),
            })
            .collect(),
        total_bytes: Some(files.iter().map(|file| file.size).sum()),
        archive: Some(json!({
            "format": match options.format { Format::Gzip => "tar.gz", Format::Zstd => "tar.zst" },
            "encrypted": options.encrypt,
            "compression": match options.format { Format::Gzip => "gzip", Format::Zstd => "zstd" },
            "checksums": "sha256",
        })),
        user: user.clone(),
    };
    let manifest_path = temp.path().join("manifest.json");
    fs::write(&manifest_path, serde_json::to_vec_pretty(&manifest)?)?;
    write_archive(
        output,
        &files,
        &manifest_path,
        options.format,
        options.encrypt,
    )?;
    let size = fs::metadata(output)?.len();
    let name = output
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(BackupResult {
        name,
        path: output.to_owned(),
        size,
        created_at: iso_mtime(output),
        manifest,
    })
}

pub fn create_backup(
    data: &Path,
    db: &Connection,
    options: &CreateOptions,
) -> Result<BackupResult> {
    let _lock = acquire_lock(data)?;
    fs::create_dir_all(data.join("backups"))?;
    let name = archive_name(
        &options.label,
        options.format,
        options.user_id.as_deref(),
        options.encrypt,
    );
    let output = data.join("backups").join(&name);
    let result = create_archive(data, db, &output, options);
    if result.is_err() {
        let _ = fs::remove_file(&output);
    }
    let result = result?;
    db.execute(
        "INSERT INTO settings (key,value,updated_at) VALUES ('last_backup_at',?1,?1)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
        [iso_now()],
    )?;
    Ok(result)
}

fn verify_manifest(path: &Path, manifest: &Manifest, seen: &HashSet<String>) -> Result<()> {
    if manifest.entries.is_empty() {
        // Legacy Node archives do not carry per-file checksums; the SQLite check still applies.
        return Ok(());
    }
    for entry in &manifest.entries {
        ensure!(
            seen.contains(&entry.path),
            "archive is missing {} (listed in manifest.json)",
            entry.path
        );
    }
    let _ = path;
    Ok(())
}

pub fn verify_archive(path: &Path) -> Result<VerifiedArchive> {
    let temp = TempBuilder::new().prefix("nimbus-verify-").tempdir()?;
    let encrypted = path
        .to_string_lossy()
        .to_ascii_lowercase()
        .ends_with(".enc");
    let mut reader = open_archive_reader(path)?;
    let mut archive = tar::Archive::new(&mut reader);
    let mut manifest: Option<Manifest> = None;
    let mut seen = HashSet::new();
    let mut observed: std::collections::HashMap<String, (u64, String)> =
        std::collections::HashMap::new();
    let mut database_path = None;
    let mut buffer = vec![0u8; 256 * 1024];
    for entry in archive.entries()? {
        let mut entry = entry?;
        let kind = entry.header().entry_type();
        ensure!(
            kind.is_file() || kind.is_dir(),
            "backup archive contains disallowed entry type ({kind:?})"
        );
        let rel = entry.path()?.to_path_buf();
        ensure!(
            valid_archive_path(&rel),
            "unsafe path in backup archive: {}",
            rel.display()
        );
        let path = rel.to_string_lossy().into_owned();
        if kind.is_dir() {
            continue;
        }
        ensure!(!path.is_empty(), "archive contains an empty path");
        if path == "manifest.json" {
            ensure!(
                manifest.is_none(),
                "archive contains duplicate manifest.json"
            );
            let mut bytes = Vec::new();
            entry.read_to_end(&mut bytes)?;
            ensure!(
                bytes.len() <= 32 * 1024 * 1024,
                "manifest.json is too large"
            );
            manifest = Some(serde_json::from_slice(&bytes).context("parse manifest.json")?);
            continue;
        }
        ensure!(
            seen.insert(path.clone()),
            "archive contains duplicate entry {path}"
        );
        if path == "nimbus.db" {
            let target = temp.path().join("nimbus.db");
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&target)?;
            let mut hasher = Sha256::new();
            let mut size = 0u64;
            loop {
                let read = entry.read(&mut buffer)?;
                if read == 0 {
                    break;
                }
                size += read as u64;
                hasher.update(&buffer[..read]);
                file.write_all(&buffer[..read])?;
            }
            drop(file);
            let digest = data_encoding::HEXLOWER.encode(&hasher.finalize());
            observed.insert(path.clone(), (size, digest));
            let database = database::open_read_only(&target)?;
            let integrity: String =
                database.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
            ensure!(
                integrity == "ok",
                "SQLite integrity check failed: {integrity}"
            );
            database_path = Some(target);
        } else {
            let mut hasher = Sha256::new();
            let mut size = 0u64;
            loop {
                let read = entry.read(&mut buffer)?;
                if read == 0 {
                    break;
                }
                size += read as u64;
                hasher.update(&buffer[..read]);
            }
            let digest = data_encoding::HEXLOWER.encode(&hasher.finalize());
            observed.insert(path.clone(), (size, digest));
        }
    }
    let manifest = manifest.context("archive has no manifest.json")?;
    ensure!(
        manifest.product.eq_ignore_ascii_case("nimbus") || manifest.product.is_empty(),
        "archive is not a Nimbus backup"
    );
    // Verify every manifest entry against the actual bytes observed, regardless of entry order.
    for expected in &manifest.entries {
        if expected.path == "manifest.json" {
            continue;
        }
        let Some((actual_size, actual_sha)) = observed.get(&expected.path) else {
            anyhow::bail!("missing archive entry {}", expected.path);
        };
        ensure!(
            expected.size == *actual_size && expected.sha256.eq_ignore_ascii_case(actual_sha),
            "checksum mismatch for {}",
            expected.path
        );
    }
    verify_manifest(path, &manifest, &seen)?;
    Ok(VerifiedArchive {
        manifest,
        temp,
        database: database_path,
        encrypted,
    })
}

fn valid_archive_path(path: &Path) -> bool {
    path.components()
        .all(|component| matches!(component, Component::Normal(_)))
        && path
            .components()
            .next()
            .is_some_and(|component| match component {
                Component::Normal(name) => matches!(
                    name.to_string_lossy().as_ref(),
                    "manifest.json"
                        | "nimbus.db"
                        | SECRET_FILE
                        | "uploads"
                        | "thumbnails"
                        | "frames"
                        | "avatars"
                        | "caddy"
                        | "storage"
                ),
                _ => false,
            })
}

fn extract_archive(path: &Path, destination: &Path, include_storage: bool) -> Result<usize> {
    let mut reader = open_archive_reader(path)?;
    let mut archive = tar::Archive::new(&mut reader);
    let mut count = 0usize;
    for entry in archive.entries()? {
        let mut entry = entry?;
        let kind = entry.header().entry_type();
        ensure!(
            kind.is_file() || kind.is_dir(),
            "backup archive contains disallowed entry type ({kind:?})"
        );
        let relative = entry.path()?.to_path_buf();
        ensure!(
            valid_archive_path(&relative),
            "unsafe path in backup archive: {}",
            relative.display()
        );
        let first = relative
            .components()
            .next()
            .map(|component| component.as_os_str().to_string_lossy().into_owned())
            .unwrap_or_default();
        if first == "storage" && !include_storage {
            continue;
        }
        if first == "manifest.json" {
            continue;
        }
        let target = destination.join(&relative);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        entry.unpack(&target)?;
        count += 1;
    }
    Ok(count)
}

fn copy_tree(source: &Path, destination: &Path) -> Result<()> {
    let Ok(metadata) = fs::symlink_metadata(source) else {
        return Ok(());
    };
    if metadata.file_type().is_symlink() {
        return Ok(());
    }
    if metadata.is_file() {
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::copy(source, destination)?;
        fs::set_permissions(
            destination,
            fs::Permissions::from_mode(metadata.permissions().mode() & 0o777),
        )?;
        return Ok(());
    }
    fs::create_dir_all(destination)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        copy_tree(&entry.path(), &destination.join(entry.file_name()))?;
    }
    Ok(())
}

fn table_exists(db: &Connection, table: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [table],
        |row| row.get(0),
    )?)
}

fn attached_table_exists(db: &Connection, table: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM current.sqlite_master WHERE type='table' AND name=?1)",
        [table],
        |row| row.get(0),
    )?)
}

fn has_rows(db: &Connection, table: &str) -> Result<bool> {
    if !table_exists(db, table)? {
        return Ok(false);
    }
    Ok(db.query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM {table})"),
        [],
        |row| row.get(0),
    )?)
}

fn preserve_storage_metadata(staged: &Path, current: &Path) -> Result<()> {
    if !current.is_file() || !staged.is_file() {
        return Ok(());
    }
    let db = Connection::open(staged)?;
    db.execute_batch("PRAGMA foreign_keys=OFF;")?;
    let tables = [
        "storage_dav_props",
        "storage_keys",
        "storage_silo_objects",
        "storage_silo_vaults",
        "storage_silo_batches",
        "storage_entries",
        "storage_acl",
        "storage_vaults",
    ];
    for table in tables {
        if table_exists(&db, table)? {
            db.execute(&format!("DELETE FROM {table}"), [])?;
        }
    }
    db.execute(
        "ATTACH DATABASE ?1 AS current",
        [current.to_string_lossy().as_ref()],
    )?;
    for table in tables.iter().rev() {
        if table_exists(&db, table)? && attached_table_exists(&db, table)? {
            db.execute(
                &format!("INSERT INTO {table} SELECT * FROM current.{table}"),
                [],
            )?;
        }
    }
    db.execute_batch("DETACH DATABASE current;")?;
    db.execute_batch("PRAGMA foreign_keys=ON;")?;
    let integrity: String = db.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
    ensure!(
        integrity == "ok",
        "restored database integrity check failed: {integrity}"
    );
    drop(db);
    Ok(())
}

fn clear_storage_metadata(db: &Connection) -> Result<()> {
    db.execute_batch("PRAGMA foreign_keys=OFF;")?;
    for table in [
        "storage_dav_props",
        "storage_keys",
        "storage_silo_objects",
        "storage_silo_vaults",
        "storage_silo_batches",
        "storage_entries",
        "storage_acl",
        "storage_vaults",
    ] {
        if table_exists(db, table)? {
            db.execute(&format!("DELETE FROM {table}"), [])?;
        }
    }
    db.execute_batch("PRAGMA foreign_keys=ON;")?;
    Ok(())
}

fn rebase_database(db: &Connection, destination: &Path, source: Option<&str>) -> Result<()> {
    let rewrites = [
        ("files", "path", "uploads"),
        ("files", "thumbnail", "thumbnails"),
        ("files", "frame_image", "frames"),
        ("partial_uploads", "path", "partials"),
    ];
    for (table, column, directory) in rewrites {
        if !table_exists(db, table)? {
            continue;
        }
        let mut statement = db.prepare(&format!(
            "SELECT id, {column} FROM {table} WHERE {column} IS NOT NULL"
        ))?;
        let rows = statement
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(statement);
        for (id, stored) in rows {
            let path = Path::new(&stored);
            let rebased = if let Some(source) = source {
                match path.strip_prefix(source) {
                    Ok(relative)
                        if relative
                            .components()
                            .all(|c| matches!(c, Component::Normal(_)))
                            && relative.components().next().is_some() =>
                    {
                        destination.join(relative)
                    }
                    _ => destination
                        .join(directory)
                        .join(path.file_name().unwrap_or_default()),
                }
            } else {
                destination
                    .join(directory)
                    .join(path.file_name().unwrap_or_default())
            };
            db.execute(
                &format!("UPDATE {table} SET {column}=?1 WHERE id=?2"),
                params![rebased.to_string_lossy(), id],
            )?;
        }
    }
    Ok(())
}

fn unique_restore_dir(data: &Path, suffix: &str) -> PathBuf {
    let parent = data.parent().unwrap_or_else(|| Path::new("."));
    let name = data.file_name().unwrap_or_default().to_string_lossy();
    parent.join(format!(".{name}.{suffix}-{}", stamp()))
}

fn safety_snapshot(data: &Path, db: &Connection) -> Result<Option<PathBuf>> {
    if !data.join("nimbus.db").is_file() {
        return Ok(None);
    }
    let output = unique_restore_dir(data, "pre-restore").with_extension("tar.zst");
    let options = CreateOptions {
        label: "pre-restore".into(),
        scope: Scope::Full,
        format: Format::Zstd,
        encrypt: false,
        legacy_strip: false,
        user_id: None,
    };
    create_archive(data, db, &output, &options)?;
    Ok(Some(output))
}

pub struct RestoreOptions {
    pub include_storage: bool,
    pub dry_run: bool,
}

pub struct RestoreResult {
    pub manifest: Manifest,
    pub safety_snapshot: Option<PathBuf>,
    pub restored_files: usize,
    pub moved_original_to: Option<PathBuf>,
    pub include_storage: bool,
}

pub fn restore_archive(
    data: &Path,
    archive_path: &Path,
    options: &RestoreOptions,
) -> Result<RestoreResult> {
    let verified = verify_archive(archive_path)?;
    ensure!(
        verified.manifest.kind.as_deref() != Some("user"),
        "single-account backups require manual recovery and cannot replace a Nimbus instance"
    );
    if options.dry_run {
        let restored_files = verified.manifest.entries.len();
        return Ok(RestoreResult {
            manifest: verified.manifest,
            safety_snapshot: None,
            restored_files,
            moved_original_to: None,
            include_storage: options.include_storage,
        });
    }
    let parent = data.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let staging = unique_restore_dir(data, "restore");
    let _ = fs::remove_dir_all(&staging);
    fs::create_dir_all(&staging)?;
    let result = (|| -> Result<RestoreResult> {
        let restored_files = extract_archive(archive_path, &staging, options.include_storage)?;
        let staged_db_path = staging.join("nimbus.db");
        ensure!(staged_db_path.is_file(), "archive contains no nimbus.db");
        let current_db_path = data.join("nimbus.db");
        let current_storage_rows = current_db_path.is_file() && {
            let current = database::open_read_only(&current_db_path)?;
            has_rows(&current, "storage_vaults")?
        };
        let archive_has_storage = fs::metadata(staging.join("storage")).is_ok()
            || verified
                .manifest
                .entries
                .iter()
                .any(|entry| entry.path.starts_with("storage/"));
        {
            let mut staged = Connection::open(&staged_db_path)?;
            staged.pragma_update(None, "journal_mode", "WAL")?;
            staged.execute_batch(include_str!("../schema.sql"))?;
            database::ensure_upload_schema(&mut staged)?;
            crate::vaults::init(&staged)?;
            staged.pragma_update(None, "foreign_keys", "OFF")?;
            rebase_database(&staged, data, verified.manifest.data_dir.as_deref())?;
            if !options.include_storage || !archive_has_storage {
                if current_storage_rows {
                    preserve_storage_metadata(&staged_db_path, &current_db_path)?;
                    copy_tree(&data.join("storage"), &staging.join("storage"))?;
                } else {
                    clear_storage_metadata(&staged)?;
                }
            }
            staged.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
            drop(staged);
        }
        if !staging.join(SECRET_FILE).is_file() && data.join(SECRET_FILE).is_file() {
            fs::copy(data.join(SECRET_FILE), staging.join(SECRET_FILE))?;
            fs::set_permissions(staging.join(SECRET_FILE), fs::Permissions::from_mode(0o600))?;
        }
        fs::set_permissions(&staged_db_path, fs::Permissions::from_mode(0o600))?;
        for directory in [
            "uploads",
            "thumbnails",
            "frames",
            "avatars",
            "partials",
            "backups",
            "tmp",
            "caddy",
            "logs",
        ] {
            fs::create_dir_all(staging.join(directory))?;
        }
        if data.join("backups").is_dir() {
            copy_tree(&data.join("backups"), &staging.join("backups"))?;
        }
        if data.join("logs").is_dir() {
            copy_tree(&data.join("logs"), &staging.join("logs"))?;
        }
        if data.join("caddy").is_dir() && !staging.join("caddy/Caddyfile").is_file() {
            copy_tree(&data.join("caddy"), &staging.join("caddy"))?;
        }
        let safety = if current_db_path.is_file() {
            let current = crate::server::open(data)?;
            safety_snapshot(data, &current)?
        } else {
            None
        };
        let moved = if data.exists() {
            let target = unique_restore_dir(data, "before-restore");
            fs::rename(data, &target)?;
            Some(target)
        } else {
            None
        };
        if let Err(err) = fs::rename(&staging, data) {
            if let Some(moved) = &moved {
                let _ = fs::rename(moved, data);
            }
            return Err(err.into());
        }
        Ok(RestoreResult {
            manifest: verified.manifest,
            safety_snapshot: safety,
            restored_files,
            moved_original_to: moved,
            include_storage: options.include_storage,
        })
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&staging);
    }
    result
}

fn require_admin(req: &RequestInfo) -> Result<&auth::Identity, HttpError> {
    let identity = auth::require_session(req)?;
    if !identity.admin {
        return Err(error(Status::FORBIDDEN, "administrator access required"));
    }
    Ok(identity)
}

fn retention(db: &Connection) -> i64 {
    number_setting(db, "backups_retention", 7)
        .unwrap_or(7)
        .max(1)
}

fn audit(db: &Connection, req: &RequestInfo, action: &str, target: &str) -> Result<()> {
    db.execute(
        "INSERT INTO audit_log (id,user_id,username,action,target_type,target_id,ip,user_agent,created_at)
         VALUES (?1,?2,(SELECT username FROM users WHERE id=?2),?3,'backup',?4,?5,?6,?7)",
        params![
            crate::security::random_id(12),
            req.user.as_ref().map(|user| &user.id),
            action,
            target,
            req.ip.to_string(),
            req.agent,
            iso_now()
        ],
    )?;
    Ok(())
}

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/admin/backups", get(list_handler).post(create_handler))
        .route("/api/admin/backups/prune", post(prune_handler))
        .route("/api/admin/backups/user/{id}", post(user_handler))
        .route("/api/admin/backups/{name}/download", get(download))
        .route(
            "/api/admin/backups/{name}/verify",
            get(verify_handler).post(verify_handler),
        )
        .route("/api/admin/backups/{name}", delete(delete_handler))
}

async fn list_handler(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
) -> HttpResult {
    require_admin(&req)?;
    app.run(move |app, db| {
        let data = &app.data;
        Ok(json_body(json!({
            "backups": list_backups(data),
            "settings": {
                "enabled": setting(db, "backups_enabled")?.as_deref() != Some("0"),
                "intervalHours": number_setting(db, "backups_interval_hours", 24)?,
                "retention": retention(db),
                "lastBackupAt": setting(db, "last_backup_at")?,
            },
            "running": running(),
        })))
    })
    .await
}

fn backup_json(result: &BackupResult) -> Value {
    json!({
        "name": result.name,
        "size": result.size,
        "createdAt": result.created_at,
        "manifest": result.manifest,
        "path": result.path.to_string_lossy(),
    })
}

async fn create_handler(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    body: Option<axum::Json<Value>>,
) -> HttpResult {
    require_admin(&req)?;
    let label = body
        .as_ref()
        .and_then(|axum::Json(value)| value["label"].as_str())
        .unwrap_or("manual")
        .to_owned();
    let requested_scope = body
        .as_ref()
        .and_then(|axum::Json(value)| value["scope"].as_str());
    let requested_encrypt = body
        .as_ref()
        .and_then(|axum::Json(value)| value["encrypt"].as_bool());
    let options = if requested_scope.is_some() || requested_encrypt.is_some() {
        let scope = Scope::parse(requested_scope.unwrap_or("core"))
            .map_err(|err| error(Status::BAD_REQUEST, err.to_string()))?;
        CreateOptions::cli(label, scope, requested_encrypt.unwrap_or(false))
    } else {
        CreateOptions::legacy(label)
    };
    app.run(move |app, db| {
        let result = create_backup(&app.data, db, &options)
            .map_err(|err| error(Status::INTERNAL_SERVER_ERROR, err.to_string()))?;
        let _ = prune(&app.data, retention(db));
        Ok((
            Status::CREATED,
            axum::Json(json!({"backup": backup_json(&result)})),
        )
            .into_response())
    })
    .await
}

async fn user_handler(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    RoutePath(id): RoutePath<String>,
    body: Option<axum::Json<Value>>,
) -> HttpResult {
    require_admin(&req)?;
    let label = body
        .as_ref()
        .and_then(|axum::Json(value)| value["label"].as_str())
        .unwrap_or("user")
        .to_owned();
    app.run(move |app, db| {
        let username: Option<String> = db
            .query_row("SELECT username FROM users WHERE id=?1", [&id], |row| {
                row.get(0)
            })
            .optional()?;
        let Some(username) = username else {
            return Err(error(Status::NOT_FOUND, "user not found"));
        };
        let options = CreateOptions {
            label: if label == "user" {
                username.clone()
            } else {
                label
            },
            scope: Scope::Core,
            format: Format::Gzip,
            encrypt: false,
            legacy_strip: true,
            user_id: Some(id.clone()),
        };
        let result = create_backup(&app.data, db, &options)
            .map_err(|err| error(Status::INTERNAL_SERVER_ERROR, err.to_string()))?;
        let _ = prune(&app.data, retention(db));
        let mut backup = backup_json(&result);
        backup["user"] = json!({"id":id, "username":username});
        Ok((Status::CREATED, axum::Json(json!({"backup": backup}))).into_response())
    })
    .await
}

async fn download(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    RoutePath(name): RoutePath<String>,
) -> HttpResult {
    require_admin(&req)?;
    let path = backup_path(&app.data, &name)
        .ok_or_else(|| error(Status::NOT_FOUND, "backup not found"))?;
    if !path.is_file() {
        return Err(error(Status::NOT_FOUND, "backup not found"));
    }
    {
        let app = app.clone();
        let req = req.clone();
        let target = name.clone();
        app.run(move |_, db| {
            audit(db, &req, "backup.download", &target)?;
            Ok(())
        })
        .await?;
    }
    file_response(path, name, "application/octet-stream").await
}

async fn verify_handler(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    RoutePath(name): RoutePath<String>,
) -> HttpResult {
    require_admin(&req)?;
    let path = backup_path(&app.data, &name)
        .ok_or_else(|| error(Status::NOT_FOUND, "backup not found"))?;
    if !path.is_file() {
        return Err(error(Status::NOT_FOUND, "backup not found"));
    }
    tokio::task::spawn_blocking(move || verify_archive(&path))
        .await
        .map_err(|err| error(Status::INTERNAL_SERVER_ERROR, err.to_string()))?
        .map(|verified| {
            json_body(json!({
                "valid": true,
                "manifest": verified.manifest,
                "databaseVerified": verified.database.is_some(),
                "encrypted": verified.encrypted,
            }))
        })
        .map_err(|err| error(Status::UNPROCESSABLE_ENTITY, err.to_string()))
}

async fn delete_handler(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
    RoutePath(name): RoutePath<String>,
) -> HttpResult {
    require_admin(&req)?;
    let path = backup_path(&app.data, &name)
        .ok_or_else(|| error(Status::NOT_FOUND, "backup not found"))?;
    if !path.is_file() {
        return Err(error(Status::NOT_FOUND, "backup not found"));
    }
    fs::remove_file(&path)?;
    app.run(move |_, db| {
        audit(db, &req, "backup.delete", &name)?;
        Ok(json_body(json!({"ok": true})))
    })
    .await
}

async fn prune_handler(
    State(app): State<App>,
    Extension(req): Extension<RequestInfo>,
) -> HttpResult {
    require_admin(&req)?;
    app.run(move |app, db| {
        let removed = prune(&app.data, retention(db));
        Ok(json_body(json!({"removed": removed.len()})))
    })
    .await
}

async fn file_response(path: PathBuf, name: String, content_type: &'static str) -> HttpResult {
    use tokio::io::AsyncReadExt;
    let file = tokio::fs::File::open(&path).await?;
    let size = file.metadata().await?.len();
    let stream = async_stream::stream! {
        let mut file = file;
        let mut buffer = vec![0u8; 64 * 1024];
        loop {
            match file.read(&mut buffer).await {
                Ok(0) => break,
                Ok(read) => yield Ok::<Bytes, std::io::Error>(Bytes::copy_from_slice(&buffer[..read])),
                Err(err) => {
                    yield Err(err);
                    break;
                }
            }
        }
    };
    let disposition = format!(
        "attachment; filename=\"{}\"",
        name.replace(['"', '\\'], "_")
    );
    Ok(Response::builder()
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_LENGTH, size)
        .header(
            header::CONTENT_DISPOSITION,
            HeaderValue::from_str(&disposition)?,
        )
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from_stream(stream))?)
}

/// Automatic scheduled backups, spawned once by `serve`.
pub async fn scheduler(app: App) {
    tokio::time::sleep(Duration::from_secs(5 * 60)).await;
    let mut timer = tokio::time::interval(Duration::from_secs(15 * 60));
    loop {
        timer.tick().await;
        let result = app
            .run(|app, db| {
                if crate::server::setup_required(db)? {
                    return Ok(false);
                }
                if setting(db, "backups_enabled")?.as_deref() == Some("0") {
                    return Ok(false);
                }
                let interval = number_setting(db, "backups_interval_hours", 24)?.max(1);
                let last = setting(db, "last_backup_at")?
                    .and_then(|value| crate::server::parse_date(&value))
                    .unwrap_or(0);
                if last > 0 && now_ms() - last < interval * 3_600_000 {
                    return Ok(false);
                }
                let options = CreateOptions::cli("scheduled".into(), Scope::Core, false);
                create_backup(&app.data, db, &options)?;
                prune(&app.data, retention(db));
                Ok(true)
            })
            .await;
        if result.is_err() {
            eprintln!("scheduled backup failed");
        }
    }
}
