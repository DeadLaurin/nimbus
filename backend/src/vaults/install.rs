use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    fs::{self, File},
    io::{self, BufRead, BufReader, Seek, Write},
    path::Path,
};

use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;

use super::{blob_path, virtual_path};
use crate::{
    database::{open_read_only, verify_integrity},
    framed,
    migration::data_version,
    security,
    server::{instance_secret, iso_now, open},
    silo::{VerifiedObject, instance_secret as silo_secret},
    silo_encryption,
    upload::Published,
};

const REMAPPED: &str = ".silo-imported";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Mapping {
    source: String,
    #[serde(default)]
    users: BTreeMap<String, String>,
    #[serde(default)]
    bucket_owners: BTreeMap<String, String>,
}

struct Bucket {
    id: String,
    owner: String,
    created: String,
    grants: Vec<(String, String, String)>,
    encrypted: bool,
}

struct Legacy {
    display: Option<String>,
    mime: Option<String>,
    size: i64,
    share: Option<String>,
    share_enabled: bool,
    visibility: String,
    encrypted: bool,
    key: Option<String>,
    views: i64,
    starred: bool,
    uploader: Option<String>,
    created: String,
    updated: String,
}

impl Legacy {
    fn lookup(db: &Connection, bucket: &str, key: &str) -> Result<Option<Self>> {
        Ok(db.query_row("SELECT display_name,content_type,size,share_id,share_enabled,visibility,encrypted,encryption_key,views,starred,uploaded_by,created_at,updated_at
            FROM objects WHERE bucket=?1 AND key=?2",params![bucket,key],|r|Ok(Self {
                display:r.get(0)?,mime:r.get(1)?,size:r.get(2)?,share:r.get(3)?,share_enabled:r.get(4)?,visibility:r.get(5)?,
                encrypted:r.get(6)?,key:r.get(7)?,views:r.get(8)?,starred:r.get(9)?,uploader:r.get(10)?,created:r.get(11)?,updated:r.get(12)?,
            })).optional()?)
    }
}

struct Object {
    input: VerifiedObject,
    path: String,
    is_dir: bool,
    metadata: Option<Legacy>,
    uploader: Option<String>,
}

fn read_manifest(stage: &Path) -> Result<Vec<VerifiedObject>> {
    let path = stage.join("objects.jsonl");
    BufReader::new(File::open(path)?)
        .lines()
        .enumerate()
        .map(|(index, line)| {
            serde_json::from_str(&line?)
                .with_context(|| format!("read staged object on line {}", index + 1))
        })
        .collect()
}

fn fingerprint(stage: &Path, mapping: &[u8]) -> Result<String> {
    let mut sha = Sha256::new();
    sha.update(b"nimbus-silo-import-v1");
    sha.update(Sha256::digest(mapping));
    for name in ["silo.db", "objects.jsonl", "buckets.json"] {
        let path = stage.join(name);
        let mut file_hash = Sha256::new();
        if name != "buckets.json" || path.try_exists()? {
            io::copy(&mut BufReader::new(File::open(path)?), &mut file_hash)?;
        }
        sha.update(file_hash.finalize());
    }
    Ok(format!("{:x}", sha.finalize()))
}

fn check_mapping(db: &Connection, mapping: &Mapping) -> Result<()> {
    ensure!(
        !mapping.source.trim().is_empty()
            && mapping.source.len() <= 120
            && !mapping.source.chars().any(char::is_control),
        "mapping.source must be a nonempty stable migration identifier"
    );
    let ids = mapping
        .users
        .values()
        .chain(mapping.bucket_owners.values())
        .collect::<BTreeSet<_>>();
    for id in ids {
        let present: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM users WHERE id=?1)",
            [id],
            |r| r.get(0),
        )?;
        ensure!(
            present,
            "Nimbus account {id:?} specified in the mapping does not exist"
        );
    }
    Ok(())
}

fn mapped<'a>(mapping: &'a Mapping, source: &str, description: &str) -> Result<&'a str> {
    mapping
        .users
        .get(source)
        .map(String::as_str)
        .with_context(|| {
            format!("missing Nimbus account mapping for Silo user {source:?} ({description})")
        })
}

fn read_buckets(
    metadata: &Connection,
    stage: &Path,
    records: &[VerifiedObject],
    mapping: &Mapping,
) -> Result<BTreeMap<String, Bucket>> {
    let mut statement = metadata.prepare("SELECT name,owner_id,created_at FROM buckets")?;
    let rows = statement
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                (r.get::<_, Option<String>>(1)?, r.get::<_, String>(2)?),
            ))
        })?
        .collect::<rusqlite::Result<BTreeMap<_, _>>>()?;
    let mut names: BTreeSet<_> = rows
        .keys()
        .cloned()
        .chain(records.iter().map(|item| item.bucket.clone()))
        .collect();
    if stage.join("buckets.json").try_exists()? {
        let declared: Vec<String> =
            serde_json::from_reader(BufReader::new(File::open(stage.join("buckets.json"))?))?;
        names.extend(declared);
    }
    for name in mapping.bucket_owners.keys() {
        ensure!(
            names.contains(name),
            "bucket-owner mapping refers to an unknown bucket {name:?}"
        );
    }
    let mut access =
        metadata.prepare("SELECT user_id,role,created_at FROM bucket_access WHERE bucket=?1")?;
    let mut buckets = BTreeMap::new();
    for name in names {
        ensure!(
            !name.trim().is_empty() && name.len() <= 255 && !name.chars().any(char::is_control),
            "invalid Silo bucket name"
        );
        let (original, created) = rows
            .get(&name)
            .cloned()
            .unwrap_or_else(|| (None, iso_now()));
        let owner = if let Some(source) = original {
            let owner = mapped(mapping, &source, "bucket owner")?;
            if let Some(selected) = mapping.bucket_owners.get(&name) {
                ensure!(
                    selected == owner,
                    "bucket-owner mapping conflicts with the existing owner of {name:?}"
                );
            }
            owner.to_owned()
        } else {
            mapping.bucket_owners.get(&name).cloned().with_context(|| {
                format!("unowned Silo bucket {name:?} requires an explicit bucket_owners mapping")
            })?
        };
        let mut grants = BTreeMap::<String, (String, String)>::new();
        for row in access.query_map([&name], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })? {
            let (id, role, created) = row?;
            let account = mapped(mapping, &id, "bucket ACL")?;
            ensure!(
                matches!(role.as_str(), "viewer" | "editor" | "owner"),
                "unknown Silo role {role:?} for bucket {name:?}"
            );
            if account != owner {
                if let Some((existing, _)) = grants.get(account) {
                    ensure!(
                        existing == &role,
                        "conflicting Silo roles map to the same Nimbus account in bucket {name:?}"
                    );
                } else {
                    grants.insert(account.to_owned(), (role, created));
                }
            }
        }
        buckets.insert(
            name,
            Bucket {
                id: security::random_id(18),
                owner,
                created,
                grants: grants
                    .into_iter()
                    .map(|(id, (role, created))| (id, role, created))
                    .collect(),
                encrypted: false,
            },
        );
    }
    Ok(buckets)
}

fn marker(item: &VerifiedObject, row: Option<&Legacy>) -> Option<String> {
    if item.plaintext_bytes == 0
        && let Some(prefix) = item.key.strip_suffix('/')
    {
        return Some(prefix.into());
    }
    if let Some(prefix) = item.key.strip_suffix("/.silo-folder")
        && (row.and_then(|m| m.mime.as_deref()) == Some("application/x-silo-folder")
            || item.plaintext_sha256 == security::hash_token("Silo folder marker"))
    {
        return Some(prefix.into());
    }
    None
}

fn reconcile(
    db: &Connection,
    records: Vec<VerifiedObject>,
    mapping: &Mapping,
    buckets: &mut BTreeMap<String, Bucket>,
) -> Result<Vec<Object>> {
    let mut objects = Vec::new();
    let mut seen = HashSet::new();
    let mut parent_paths = HashSet::new();
    for item in records {
        ensure!(
            seen.insert((item.bucket.clone(), item.key.clone())),
            "duplicate staged Silo object"
        );
        let bucket = buckets
            .get_mut(&item.bucket)
            .context("staged object has no corresponding bucket")?;
        let row = Legacy::lookup(db, &item.bucket, &item.key)?;
        ensure!(
            row.is_some() == item.tracked,
            "tracking flag conflicts with metadata for {:?}/{:?}",
            item.bucket,
            item.key
        );
        if let Some(row) = &row {
            ensure!(
                row.encrypted == item.encrypted,
                "encryption flag conflicts with Silo metadata"
            );
            ensure!(
                (row.size == 0 && !item.encrypted)
                    || u64::try_from(row.size)? == item.plaintext_bytes,
                "staged size conflicts with Silo metadata"
            );
        } else {
            ensure!(
                !item.encrypted,
                "an encrypted Silo object is missing metadata"
            );
        }
        let uploader = row
            .as_ref()
            .and_then(|row| row.uploader.as_deref())
            .map(|id| mapped(mapping, id, "object uploader").map(str::to_owned))
            .transpose()?;
        let marker =
            marker(&item, row.as_ref()).filter(|path| virtual_path(path) && path != REMAPPED);
        let is_dir = marker.is_some();
        let path = marker.unwrap_or_else(|| item.key.clone());
        if virtual_path(&path) && path != REMAPPED {
            for (index, _) in path.match_indices('/') {
                parent_paths.insert((item.bucket.clone(), path[..index].to_owned()));
            }
        }
        bucket.encrypted |= item.encrypted;
        objects.push(Object {
            input: item,
            path,
            is_dir,
            metadata: row,
            uploader,
        });
    }
    let rows: usize = db
        .query_row("SELECT count(*) FROM objects", [], |r| r.get::<_, i64>(0))
        .and_then(|n| {
            usize::try_from(n).map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))
        })?;
    ensure!(
        rows == objects.iter().filter(|o| o.input.tracked).count(),
        "staged inventory is missing tracked Silo objects"
    );
    objects.sort_by(|a, b| (&a.input.bucket, &a.input.key).cmp(&(&b.input.bucket, &b.input.key)));
    let mut used = HashSet::new();
    for item in &mut objects {
        let requested = (item.input.bucket.clone(), item.path.clone());
        if item.path == REMAPPED
            || !virtual_path(&item.path)
            || (!item.is_dir && parent_paths.contains(&requested))
            || !used.insert(requested)
        {
            item.path = format!("{REMAPPED}/{}", security::hash_token(&item.input.key));
            item.is_dir = false;
        }
    }
    Ok(objects)
}

struct HashWriter<W> {
    target: W,
    sha: Sha256,
}

impl<W: Write> Write for HashWriter<W> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let written = self.target.write(bytes)?;
        self.sha.update(&bytes[..written]);
        Ok(written)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.target.flush()
    }
}

fn transfer<W: Write>(
    stage: &Path,
    item: &Object,
    target: W,
    old_secret: Option<&str>,
    new_secret: Option<&str>,
) -> Result<Option<String>> {
    let blob = Path::new(&item.input.blob);
    ensure!(
        blob.parent() == Some(Path::new("objects"))
            && blob.components().count() == 2
            && matches!(blob.file_name(),Some(name) if name.to_str().is_some_and(|s|s.len()==16 && s.bytes().all(|b|b.is_ascii_hexdigit()))),
        "invalid staged blob identifier"
    );
    let path = stage.join(blob);
    ensure!(
        path.canonicalize()? == path && path.is_file(),
        "staged blob path is not a regular local file"
    );
    let mut input = BufReader::new(File::open(path)?);
    let mut raw = Sha256::new();
    let raw_bytes = io::copy(&mut input, &mut raw)?;
    ensure!(
        raw_bytes == item.input.stored_bytes
            && format!("{:x}", raw.finalize()) == item.input.stored_sha256,
        "staged blob does not match stored size or SHA-256"
    );
    input.seek(io::SeekFrom::Start(0))?;
    let (digest, wrapped) = if item.input.encrypted {
        let old_key = item
            .metadata
            .as_ref()
            .and_then(|row| row.key.as_deref())
            .context("encrypted Silo object has no wrapped key")?;
        let old = old_secret.context("Silo encryption secret is required")?;
        if let Some(secret) = new_secret {
            let (writer, wrapped) = framed::Writer::new(target, secret)?;
            let mut output = HashWriter {
                target: writer,
                sha: Sha256::new(),
            };
            silo_encryption::decrypt(input, &mut output, old_key, old, item.input.plaintext_bytes)?;
            output.target.finish()?;
            (output.sha.finalize(), Some(wrapped))
        } else {
            let mut hash = Sha256::new();
            silo_encryption::decrypt(input, &mut hash, old_key, old, item.input.plaintext_bytes)?;
            (hash.finalize(), None)
        }
    } else {
        let mut output = HashWriter {
            target,
            sha: Sha256::new(),
        };
        let size = io::copy(&mut input, &mut output)?;
        ensure!(
            size == item.input.plaintext_bytes,
            "stored and plaintext sizes differ for unencrypted object"
        );
        (output.sha.finalize(), None)
    };
    ensure!(
        format!("{digest:x}") == item.input.plaintext_sha256,
        "Silo plaintext SHA-256 did not match the manifest"
    );
    Ok(wrapped)
}

fn insert_vault(tx: &Transaction<'_>, source: &str, name: &str, bucket: &Bucket) -> Result<()> {
    tx.execute("INSERT INTO storage_vaults (id,name,owner_id,encrypted,created_at) VALUES (?1,?2,?3,?4,?5)",
        params![bucket.id,name,bucket.owner,bucket.encrypted,bucket.created]).with_context(||format!("create Vault for Silo bucket {name:?}"))?;
    tx.execute(
        "INSERT INTO storage_silo_vaults (source,bucket,vault_id) VALUES (?1,?2,?3)",
        params![source, name, bucket.id],
    )?;
    for (account, role, created) in &bucket.grants {
        tx.execute(
            "INSERT INTO storage_acl (vault_id,user_id,role,created_at) VALUES (?1,?2,?3,?4)",
            params![bucket.id, account, role, created],
        )?;
    }
    Ok(())
}

struct Installation<'a> {
    data: &'a Path,
    stage: &'a Path,
    temp: &'a Path,
    source: &'a str,
    old_secret: Option<&'a str>,
    new_secret: &'a str,
}

impl Installation<'_> {
    fn object(
        &self,
        tx: &Transaction<'_>,
        item: &Object,
        bucket: &Bucket,
        published: &mut Published,
    ) -> Result<()> {
        let id = security::random_id(18);
        let mut staged = NamedTempFile::new_in(self.temp)?;
        let key = transfer(
            self.stage,
            item,
            staged.as_file_mut(),
            self.old_secret,
            Some(self.new_secret),
        )
        .with_context(|| {
            format!(
                "install Silo object {:?}/{:?}",
                item.input.bucket, item.input.key
            )
        })?;
        let blob = blob_path(self.data, &id);
        let parent = blob.parent().unwrap();
        fs::create_dir_all(parent)?;
        ensure!(
            parent.canonicalize()? == parent,
            "Vault blob directory contains a symbolic link"
        );
        published.add(&staged, &blob)?;
        let relative = blob
            .strip_prefix(self.data)?
            .to_str()
            .context("Vault blob path is not UTF-8")?;
        let created = item
            .metadata
            .as_ref()
            .map_or(bucket.created.as_str(), |row| row.created.as_str());
        let updated = item
            .metadata
            .as_ref()
            .map_or(created, |row| row.updated.as_str());
        let media = item
            .metadata
            .as_ref()
            .and_then(|row| row.mime.as_deref())
            .unwrap_or("application/octet-stream");
        let bytes = i64::try_from(item.input.plaintext_bytes)?;
        // Preserve the wire size even for directory markers, whose original bytes are retained in the blob.
        tx.execute("INSERT INTO storage_entries (id,vault_id,path,is_dir,size,etag,content_type,blob_rel_path,encrypted,wrapped_key,uploaded_by,created_at,updated_at)
            VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            params![id,bucket.id,item.path,item.is_dir,bytes,item.input.plaintext_sha256,media,relative,key.is_some(),key,item.uploader,created,updated])?;
        let row = item.metadata.as_ref();
        tx.execute("INSERT INTO storage_silo_objects (source,bucket,source_key,entry_id,display_name,visibility,share_id,share_enabled,views,starred)
            VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
            params![self.source,item.input.bucket,item.input.key,id,row.and_then(|v|v.display.as_deref()),
                row.map(|v|v.visibility.as_str()),row.and_then(|v|v.share.as_deref()),row.map(|v|v.share_enabled),row.map(|v|v.views),row.map(|v|v.starred)])?;
        Ok(())
    }
}

fn existing_install(db: &Connection, name: &str, digest: &str) -> Result<bool> {
    let table=db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_silo_batches')",[],|r|r.get::<_,bool>(0))?;
    if !table {
        return Ok(false);
    }
    let previous: Option<String> = db
        .query_row(
            "SELECT digest FROM storage_silo_batches WHERE source=?1",
            [name],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(previous) = previous {
        ensure!(
            previous == digest,
            "this Silo source already has a different installed bundle; use a separate migration review"
        );
        return Ok(true);
    }
    Ok(false)
}

fn check_vault_names(db: &Connection, buckets: &BTreeMap<String, Bucket>) -> Result<()> {
    let table = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_vaults')",
        [],
        |r| r.get::<_, bool>(0),
    )?;
    if table {
        let mut exists = db.prepare("SELECT EXISTS(SELECT 1 FROM storage_vaults WHERE name=?1)")?;
        for name in buckets.keys() {
            ensure!(
                !exists.query_row([name], |r| r.get::<_, bool>(0))?,
                "Nimbus already contains a Vault named {name:?}"
            );
        }
    }
    Ok(())
}

pub fn run(
    from: &Path,
    data: &Path,
    mapping_path: &Path,
    dry_run: bool,
    enable: bool,
) -> Result<()> {
    let stage = from.canonicalize().context("resolve staged Silo export")?;
    let data = data
        .canonicalize()
        .context("resolve Nimbus data directory")?;
    ensure!(
        !stage.starts_with(&data) && !data.starts_with(&stage),
        "staged export and Nimbus DATA_DIR must be separate"
    );
    let mapping_bytes = fs::read(mapping_path)?;
    let mapping: Mapping =
        serde_json::from_slice(&mapping_bytes).context("read explicit Silo account mapping")?;
    let source_path = stage.join("silo.db");
    let source = open_read_only(&source_path)?;
    verify_integrity(&source).context("verify staged Silo database")?;
    let source_version = data_version(&source)?;
    let digest = fingerprint(&stage, &mapping_bytes)?;
    let records = read_manifest(&stage)?;
    let mut buckets = read_buckets(&source, &stage, &records, &mapping)?;
    let objects = reconcile(&source, records, &mapping, &mut buckets)?;
    let old_secret = objects
        .iter()
        .any(|o| o.input.encrypted)
        .then(|| silo_secret(&source_path))
        .transpose()?;
    let db = open_read_only(&data.join("nimbus.db"))?;
    check_mapping(&db, &mapping)?;
    if !existing_install(&db, &mapping.source, &digest)? {
        check_vault_names(&db, &buckets)?;
    }
    drop(db);
    if dry_run {
        for item in &objects {
            transfer(&stage, item, io::sink(), old_secret.as_deref(), None).with_context(|| {
                format!(
                    "verify Silo object {:?}/{:?}",
                    item.input.bucket, item.input.key
                )
            })?;
        }
        ensure!(
            data_version(&source)? == source_version
                && fingerprint(&stage, &mapping_bytes)? == digest,
            "staged export changed during verification"
        );
        println!(
            "{}",
            serde_json::json!({"installed":false,"vaults":buckets.len(),"objects":objects.len()})
        );
        return Ok(());
    }

    let new_secret = instance_secret(&data, false)?;
    let mut db = open(&data)?;
    super::init(&db)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    check_mapping(&tx, &mapping)?;
    if existing_install(&tx, &mapping.source, &digest)? {
        if enable {
            enable_storage(&tx)?;
        }
        tx.commit()?;
        println!(
            "{}",
            serde_json::json!({"installed":false,"alreadyInstalled":true})
        );
        return Ok(());
    }
    tx.execute(
        "INSERT INTO storage_silo_batches (source,digest,installed_at) VALUES (?1,?2,?3)",
        params![mapping.source, digest, iso_now()],
    )?;
    for (name, bucket) in &buckets {
        insert_vault(&tx, &mapping.source, name, bucket)?;
    }
    let root = data.join("storage");
    fs::create_dir_all(&root)?;
    ensure!(
        root.canonicalize()? == root,
        "Vault storage directory contains a symbolic link"
    );
    let staging = tempfile::Builder::new()
        .prefix(".silo-install-")
        .tempdir_in(&root)?;
    let installation = Installation {
        data: &data,
        stage: &stage,
        temp: staging.path(),
        source: &mapping.source,
        old_secret: old_secret.as_deref(),
        new_secret: &new_secret,
    };
    let mut published = Published::new();
    for item in &objects {
        installation.object(&tx, item, &buckets[&item.input.bucket], &mut published)?;
    }
    ensure!(
        data_version(&source)? == source_version && fingerprint(&stage, &mapping_bytes)? == digest,
        "staged export changed during installation"
    );
    if enable {
        enable_storage(&tx)?;
    }
    // Sync generated shard directories as well as the directories containing the new objects.
    published.sync()?;
    for parent in fs::read_dir(root.join("blobs"))
        .into_iter()
        .flatten()
        .flatten()
    {
        if parent.file_type()?.is_dir() {
            File::open(parent.path())?.sync_all()?;
        }
    }
    if root.join("blobs").exists() {
        File::open(root.join("blobs"))?.sync_all()?;
    }
    File::open(&root)?.sync_all()?;
    File::open(&data)?.sync_all()?;
    tx.commit()?;
    published.keep();
    println!(
        "{}",
        serde_json::json!({"installed":true,"vaults":buckets.len(),"objects":objects.len(),
        "remapped":objects.iter().filter(|o|o.path.starts_with(&format!("{REMAPPED}/"))).count()})
    );
    Ok(())
}

fn enable_storage(db: &Connection) -> Result<()> {
    db.execute(
        "INSERT INTO settings (key,value,updated_at) VALUES ('storage_enabled','1',?1)
        ON CONFLICT(key) DO UPDATE SET value='1',updated_at=excluded.updated_at",
        [iso_now()],
    )?;
    Ok(())
}
