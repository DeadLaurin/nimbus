use std::{
    fs::{self, File},
    io::{self, BufReader},
    path::Path,
};

use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::database::{open_read_only, verify_integrity};

pub fn inspect(path: &Path) -> Result<()> {
    let connection = open_read_only(path)?;
    verify_integrity(&connection).context("verify Silo database")?;
    let (objects, plaintext_bytes, encrypted, missing_wrapped_keys): (i64, i64, i64, i64) =
        connection
            .query_row(
                "SELECT count(*), coalesce(sum(size), 0),
                    count(*) FILTER (WHERE encrypted = 1),
                    count(*) FILTER (WHERE encrypted = 1 AND coalesce(encryption_key, '') = '')
             FROM objects",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .context("read object inventory from the Silo metadata schema")?;
    println!(
        "{}",
        serde_json::to_string_pretty(&json!({
            "buckets": count(&connection, "buckets")?,
            "objects": objects,
            "objectBytes": plaintext_bytes,
            "encryptedObjects": encrypted,
            "missingWrappedKeys": missing_wrapped_keys,
            "users": count(&connection, "users")?,
            "bucketAccessGrants": count(&connection, "bucket_access")?,
            "apiTokens": count(&connection, "api_tokens")?,
            "enabledShareIds": connection.query_row(
                "SELECT count(*) FROM objects WHERE share_id IS NOT NULL AND share_enabled = 1",
                [],
                |row| row.get::<_, i64>(0),
            )?,
        }))?
    );
    Ok(())
}

fn count(connection: &Connection, table: &str) -> Result<i64> {
    connection
        .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .with_context(|| format!("count {table} in the Silo metadata schema"))
}

pub fn verify_object(path: &Path, bucket: &str, key: &str, object_file: &Path) -> Result<()> {
    let connection = open_read_only(path)?;
    let (size, encrypted, wrapped_key): (i64, bool, Option<String>) = connection
        .query_row(
            "SELECT size, encrypted, encryption_key FROM objects WHERE bucket = ?1 AND key = ?2",
            [bucket, key],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .context("find the tracked Silo object")?;
    let size = u64::try_from(size).context("invalid Silo object size in metadata")?;
    let mut file = BufReader::new(File::open(object_file).context("open raw Silo object")?);
    let mut hash = Sha256::new();
    if encrypted {
        let wrapped_key = wrapped_key.context("Silo object is missing its wrapped key")?;
        crate::silo_encryption::decrypt(
            &mut file,
            &mut hash,
            &wrapped_key,
            &instance_secret(path)?,
            size,
        )?;
    } else {
        let copied = io::copy(&mut file, &mut hash)?;
        ensure!(copied == size, "Silo object size differs from metadata");
    }
    println!(
        "{}",
        json!({ "size": size, "sha256": format!("{:x}", hash.finalize()) })
    );
    Ok(())
}

pub(crate) fn instance_secret(database: &Path) -> Result<String> {
    for name in ["SILO_ENCRYPTION_KEY", "SILO_SECRET"] {
        if let Some(value) = std::env::var(name).ok().filter(|value| !value.is_empty()) {
            return Ok(value);
        }
    }
    let path = database.with_file_name(".silo-secret");
    let secret = fs::read_to_string(path).context(
        "provide the original Silo secret in the environment or beside the offline database",
    )?;
    let secret = secret.trim();
    ensure!(!secret.is_empty(), "Silo secret is empty");
    Ok(secret.to_owned())
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ExportedObject {
    bucket: String,
    key: String,
    file: std::path::PathBuf,
    size: u64,
    sha256: String,
    #[serde(default)]
    plaintext_sha256: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(untagged)]
enum Inventory {
    Objects(Vec<ExportedObject>),
    Export {
        buckets: Vec<String>,
        objects: Vec<ExportedObject>,
    },
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VerifiedObject {
    pub bucket: String,
    pub key: String,
    pub blob: String,
    pub stored_bytes: u64,
    pub stored_sha256: String,
    pub plaintext_bytes: u64,
    pub plaintext_sha256: String,
    pub tracked: bool,
    pub encrypted: bool,
}

pub fn import(database: &Path, inventory: &Path, destination: &Path, dry_run: bool) -> Result<()> {
    use crate::migration::{copy_and_verify, data_version, publish, sync_tree};
    use std::{collections::HashSet, io::BufWriter, os::unix::fs::OpenOptionsExt, path::Component};

    let inventory = inventory
        .canonicalize()
        .context("resolve RustFS inventory")?;
    let export = inventory.parent().context("resolve export directory")?;
    let directory = destination
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
        .canonicalize()
        .context("resolve staging parent")?;
    let destination = directory.join(
        destination
            .file_name()
            .context("destination requires a name")?,
    );
    ensure!(
        !destination.starts_with(export),
        "destination must be outside the export directory"
    );
    ensure!(
        destination
            .symlink_metadata()
            .is_err_and(|e| e.kind() == io::ErrorKind::NotFound),
        "destination must be a new directory"
    );

    let source = open_read_only(database)?;
    let source_version = data_version(&source)?;
    verify_integrity(&source).context("verify Silo database")?;
    let mut missing = {
        let mut statement = source.prepare("SELECT bucket,key FROM objects")?;
        statement
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .collect::<rusqlite::Result<HashSet<_>>>()?
    };
    let inventory: Inventory = serde_json::from_reader(BufReader::new(File::open(&inventory)?))
        .context("read exported RustFS inventory")?;
    let (buckets, inventory) = match inventory {
        Inventory::Objects(objects) => (Vec::new(), objects),
        Inventory::Export { buckets, objects } => (buckets, objects),
    };
    let mut declared = std::collections::BTreeSet::new();
    for bucket in buckets {
        ensure!(
            !bucket.trim().is_empty()
                && bucket.len() <= 255
                && !bucket.chars().any(char::is_control),
            "invalid bucket name in inventory"
        );
        ensure!(declared.insert(bucket), "duplicate bucket in inventory");
    }
    declared.extend(inventory.iter().map(|object| object.bucket.clone()));
    let stage = if dry_run {
        None
    } else {
        Some(
            tempfile::Builder::new()
                .prefix(".silo-import-")
                .tempdir_in(&directory)?,
        )
    };
    let mut manifest = if let Some(stage) = &stage {
        fs::create_dir(stage.path().join("objects"))?;
        serde_json::to_writer(
            File::create_new(stage.path().join("buckets.json"))?,
            &declared,
        )?;
        Some(BufWriter::new(File::create_new(
            stage.path().join("objects.jsonl"),
        )?))
    } else {
        None
    };
    let mut seen = HashSet::new();
    let mut encrypted_count = 0;
    let mut untracked_count = 0;
    let mut secret = None;

    for (index, object) in inventory.into_iter().enumerate() {
        let result =
            (|| -> Result<VerifiedObject> {
                ensure!(
                    !object.bucket.is_empty() && !object.key.is_empty(),
                    "empty bucket or key"
                );
                ensure!(
                    seen.insert((object.bucket.clone(), object.key.clone())),
                    "duplicate object in export"
                );
                ensure!(
                    object
                        .file
                        .components()
                        .all(|c| matches!(c, Component::Normal(_))),
                    "object file must be relative to the export"
                );
                let path = export
                    .join(&object.file)
                    .canonicalize()
                    .context("resolve exported object file")?;
                ensure!(
                    path.starts_with(export),
                    "object file is outside the export directory"
                );
                let stat = path.metadata()?;
                ensure!(
                    stat.is_file() && stat.len() == object.size,
                    "exported object size does not match inventory"
                );
                let blob = format!("objects/{index:016x}");
                let stored_hash = if let Some(stage) = &stage {
                    copy_and_verify(&path, &stage.path().join(&blob))?
                } else {
                    let mut hash = Sha256::new();
                    io::copy(&mut BufReader::new(File::open(&path)?), &mut hash)?;
                    hash.finalize().into()
                };
                let stored_sha256 = data_encoding::HEXLOWER.encode(&stored_hash);
                ensure!(
                    stored_sha256.eq_ignore_ascii_case(&object.sha256),
                    "raw SHA-256 does not match inventory"
                );

                let metadata: Option<(i64,bool,Option<String>)> = source.query_row(
                "SELECT size,encrypted,encryption_key FROM objects WHERE bucket=?1 AND key=?2",
                [&object.bucket,&object.key], |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))
            ).optional()?;
                let tracked = metadata.is_some();
                let (plaintext_bytes, plaintext_sha256, encrypted) = match metadata {
                    Some((size, true, wrapped)) => {
                        let size = u64::try_from(size).context("invalid Silo plaintext size")?;
                        let key = wrapped
                            .filter(|key| !key.is_empty())
                            .context("encrypted object has no wrapped key")?;
                        if secret.is_none() {
                            secret = Some(instance_secret(database)?);
                        }
                        let input = stage
                            .as_ref()
                            .map(|stage| stage.path().join(&blob))
                            .unwrap_or(path);
                        let mut hash = Sha256::new();
                        crate::silo_encryption::decrypt(
                            BufReader::new(File::open(input)?),
                            &mut hash,
                            &key,
                            secret.as_deref().unwrap(),
                            size,
                        )?;
                        let digest = format!("{:x}", hash.finalize());
                        encrypted_count += 1;
                        (size, digest, true)
                    }
                    Some((size, false, _)) => {
                        // Silo also creates placeholder metadata with a size of zero for
                        // objects originally written through the raw S3 interface.
                        ensure!(
                            size == 0 || u64::try_from(size)? == object.size,
                            "stored length differs from Silo metadata"
                        );
                        (object.size, stored_sha256.clone(), false)
                    }
                    None => {
                        untracked_count += 1;
                        (object.size, stored_sha256.clone(), false)
                    }
                };
                if let Some(expected) = object.plaintext_sha256.as_deref() {
                    ensure!(
                        plaintext_sha256.eq_ignore_ascii_case(expected),
                        "plaintext SHA-256 does not match inventory"
                    );
                }
                missing.remove(&(object.bucket.clone(), object.key.clone()));
                Ok(VerifiedObject {
                    bucket: object.bucket.clone(),
                    key: object.key.clone(),
                    blob,
                    stored_bytes: object.size,
                    stored_sha256,
                    plaintext_bytes,
                    plaintext_sha256,
                    tracked,
                    encrypted,
                })
            })()
            .with_context(|| format!("verify Silo object {:?}/{:?}", object.bucket, object.key))?;
        if let Some(manifest) = manifest.as_mut() {
            use std::io::Write;
            serde_json::to_writer(&mut *manifest, &result)?;
            manifest.write_all(b"\n")?;
        }
    }

    if !missing.is_empty() {
        let mut examples: Vec<_> = missing.iter().collect();
        examples.sort_unstable();
        examples.truncate(5);
        anyhow::bail!(
            "{} tracked Silo objects are absent from the RustFS inventory (examples: {examples:?})",
            missing.len()
        );
    }
    if let Some(stage) = stage {
        use std::io::Write;
        manifest.take().unwrap().flush()?;
        let snapshot = stage.path().join("silo.db");
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&snapshot)?;
        source.execute(
            "VACUUM INTO ?1",
            [snapshot.to_str().context("snapshot path must be UTF-8")?],
        )?;
        verify_integrity(&open_read_only(&snapshot)?)?;
        sync_tree(stage.path())?;
        ensure!(
            data_version(&source)? == source_version,
            "Silo database changed during import; retry from a frozen export"
        );
        publish(stage.path(), &destination, &directory)?;
    } else {
        ensure!(
            data_version(&source)? == source_version,
            "Silo database changed during verification; retry from a frozen export"
        );
    }
    println!(
        "{}",
        json!({
            "staged":!dry_run,"objects":seen.len(),"encryptedObjects":encrypted_count,"s3OnlyObjects":untracked_count
        })
    );
    Ok(())
}
