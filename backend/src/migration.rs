use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::PermissionsExt,
    path::{Component, Path, PathBuf},
};

use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, Transaction};
use sha2::{Digest, Sha256};

use crate::database::{has_column, open_read_only, verify_integrity};

const DATABASE: &str = "nimbus.db";
const SECRET: &str = ".nimbus-secret";
const SQLITE_FILES: &[&str] = &[
    DATABASE,
    "nimbus.db-wal",
    "nimbus.db-shm",
    "nimbus.db-journal",
];
const TABLES: &[&str] = &[
    "users",
    "sessions",
    "api_tokens",
    "folders",
    "files",
    "partial_uploads",
    "short_links",
    "settings",
    "user_preferences",
    "passkeys",
    "recovery_codes",
    "login_challenges",
    "webauthn_challenges",
    "invites",
    "audit_log",
    "reports",
    "ip_bans",
];
const ASSET_COLUMNS: &[(&str, &str, &str)] = &[
    ("files", "path", "uploads"),
    ("files", "thumbnail", "thumbnails"),
    ("files", "frame_image", "frames"),
    ("partial_uploads", "path", "partials"),
];

pub fn migrate(from: &Path, to: &Path, original: Option<&Path>, dry_run: bool) -> Result<()> {
    let source = from.canonicalize().context("resolve source DATA_DIR")?;
    ensure!(source.is_dir(), "source DATA_DIR must be a directory");
    let destination_name = to
        .file_name()
        .context("destination requires a directory name")?;
    let parent = to
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
        .canonicalize()
        .context("resolve destination parent")?;
    let destination = parent.join(destination_name);
    ensure!(
        !destination.starts_with(&source),
        "destination must be outside source DATA_DIR"
    );
    ensure!(
        destination
            .symlink_metadata()
            .is_err_and(|e| e.kind() == io::ErrorKind::NotFound),
        "destination must be a new directory"
    );
    let original = original.unwrap_or(&source);
    ensure!(
        original.is_absolute()
            && !original
                .components()
                .any(|part| matches!(part, Component::ParentDir)),
        "--original-data-dir must be an absolute path without '..'"
    );

    let db_path = source.join(DATABASE);
    require_regular_file(&db_path)?;
    let source_db = open_read_only(&db_path)?;
    let version = data_version(&source_db)?;
    verify_integrity(&source_db).context("verify source database")?;
    let counts = table_counts(&source_db)?;
    let assets = asset_paths(&source_db, &source, original)?;
    verify_instance_secret(&source_db, &source)?;

    if dry_run {
        ensure!(
            data_version(&source_db)? == version,
            "source database changed during inspection"
        );
        println!(
            "Dry run: verified SQLite, {} tables and {} asset references.",
            counts.len(),
            assets.len()
        );
        return Ok(());
    }

    let stage = tempfile::Builder::new()
        .prefix(".nimbus-migrate-")
        .tempdir_in(&parent)?;
    copy_tree(&source, stage.path(), true)?;
    let snapshot = stage.path().join(DATABASE);
    let mut snapshot_file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&snapshot)?;
    snapshot_file.set_permissions(fs::Permissions::from_mode(0o600))?;
    snapshot_file.flush()?;
    drop(snapshot_file);
    source_db.execute(
        "VACUUM INTO ?1",
        [snapshot.to_str().context("snapshot path must be UTF-8")?],
    )?;

    let mut relocated = Connection::open(&snapshot)?;
    ensure!(
        table_counts(&relocated)? == counts,
        "snapshot table counts differ from source"
    );
    let transaction = relocated.transaction()?;
    for asset in &assets {
        require_regular_file(&stage.path().join(&asset.relative))?;
        asset.rebase(&transaction, &destination)?;
    }
    transaction.commit()?;
    verify_integrity(&relocated).context("verify relocated database")?;
    relocated.close().map_err(|(_, error)| error)?;
    sync_tree(stage.path())?;
    ensure!(
        data_version(&source_db)? == version,
        "source database changed during migration; retry against an offline copy"
    );

    publish(stage.path(), &destination, &parent)?;

    println!(
        "Migrated {} tables and verified {} asset references.",
        counts.len(),
        assets.len()
    );
    Ok(())
}

pub(crate) fn publish(source: &Path, destination: &Path, parent: &Path) -> Result<()> {
    rustix::fs::renameat_with(
        rustix::fs::CWD,
        source,
        rustix::fs::CWD,
        destination,
        rustix::fs::RenameFlags::NOREPLACE,
    )
    .context("publish verified data directory")?;
    File::open(parent)?
        .sync_all()
        .context("sync destination parent")?;
    Ok(())
}

pub(crate) fn data_version(connection: &Connection) -> Result<i64> {
    Ok(connection.pragma_query_value(None, "data_version", |row| row.get(0))?)
}

fn table_counts(connection: &Connection) -> Result<Vec<i64>> {
    TABLES
        .iter()
        .map(|table| {
            connection
                .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
                .with_context(|| format!("count rows in {table}"))
        })
        .collect()
}

fn verify_instance_secret(connection: &Connection, source: &Path) -> Result<()> {
    let path = source.join(SECRET);
    let stored_secret = match path.symlink_metadata() {
        Ok(metadata) => {
            ensure!(metadata.is_file(), "{SECRET} must be a regular file");
            let secret = fs::read_to_string(path)?;
            ensure!(!secret.trim().is_empty(), "{SECRET} is empty");
            Some(secret)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    let env_secret = std::env::var("NIMBUS_SECRET")
        .ok()
        .filter(|value| !value.is_empty());
    let secret = env_secret.as_deref().or(stored_secret.as_deref().map(str::trim))
        .context("provide the original NIMBUS_SECRET in the environment when the source has no .nimbus-secret")?;

    if has_column(connection, "users", "two_factor_secret")? {
        let mut statement = connection.prepare(
            "SELECT id, two_factor_secret FROM users WHERE two_factor_secret LIKE 'enc:v1:%'",
        )?;
        let mut users = statement.query([])?;
        while let Some(row) = users.next()? {
            let id: String = row.get(0)?;
            let envelope: String = row.get(1)?;
            crate::security::verify_legacy_secret(&envelope, secret)
                .with_context(|| format!("verify the effective instance secret for user {id}"))?;
        }
    }
    Ok(())
}

struct Asset {
    table: &'static str,
    column: &'static str,
    id: String,
    relative: PathBuf,
    absolute_in_database: bool,
}

impl Asset {
    fn rebase(&self, transaction: &Transaction<'_>, destination: &Path) -> Result<()> {
        if self.absolute_in_database {
            let path = destination.join(&self.relative);
            transaction.execute(
                &format!(
                    "UPDATE {} SET {} = ?1 WHERE id = ?2",
                    self.table, self.column
                ),
                [path.to_str().context("asset path must be UTF-8")?, &self.id],
            )?;
        }
        Ok(())
    }
}

fn asset_paths(connection: &Connection, source: &Path, original: &Path) -> Result<Vec<Asset>> {
    let mut assets = Vec::new();
    for &(table, column, directory) in ASSET_COLUMNS {
        if column == "frame_image" && !has_column(connection, table, column)? {
            continue;
        }
        let mut statement = connection.prepare(&format!(
            "SELECT id, {column} FROM {table} WHERE {column} IS NOT NULL"
        ))?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let value: String = row.get(1)?;
            let base = original.join(directory);
            let name = Path::new(&value).strip_prefix(&base).with_context(|| {
                format!("{table}.{column} for {id} is outside {}", base.display())
            })?;
            validate_relative(name)?;
            let relative = Path::new(directory).join(name);
            verify_asset(source, &relative)
                .with_context(|| format!("verify {table}.{column} for {id}"))?;
            assets.push(Asset {
                table,
                column,
                id,
                relative,
                absolute_in_database: true,
            });
        }
    }

    if has_column(connection, "users", "avatar")? {
        let mut statement = connection
            .prepare("SELECT id, avatar FROM users WHERE avatar IS NOT NULL AND avatar <> ''")?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let name: String = row.get(1)?;
            let name = Path::new(&name);
            validate_relative(name)?;
            ensure!(
                name.components().count() == 1,
                "invalid avatar path for {id}"
            );
            let relative = Path::new("avatars").join(name);
            verify_asset(source, &relative).with_context(|| format!("verify avatar for {id}"))?;
            assets.push(Asset {
                table: "users",
                column: "avatar",
                id,
                relative,
                absolute_in_database: false,
            });
        }
    }
    Ok(assets)
}

fn validate_relative(path: &Path) -> Result<()> {
    ensure!(
        !path.as_os_str().is_empty()
            && path
                .components()
                .all(|component| matches!(component, Component::Normal(_))),
        "invalid relative asset path: {}",
        path.display()
    );
    Ok(())
}

fn verify_asset(source: &Path, relative: &Path) -> Result<()> {
    let path = source.join(relative);
    require_regular_file(&path)?;
    ensure!(
        path.canonicalize()? == path,
        "asset path contains a symbolic link: {}",
        path.display()
    );
    Ok(())
}

fn require_regular_file(path: &Path) -> Result<()> {
    let metadata = path
        .symlink_metadata()
        .with_context(|| format!("stat {}", path.display()))?;
    ensure!(
        metadata.is_file(),
        "expected a regular file at {}",
        path.display()
    );
    Ok(())
}

fn copy_tree(source: &Path, destination: &Path, is_root: bool) -> Result<()> {
    for entry in source.read_dir()? {
        let entry = entry?;
        let name = entry.file_name();
        if is_root && SQLITE_FILES.iter().any(|file| name == *file) {
            continue;
        }
        let from = entry.path();
        let to = destination.join(&name);
        let kind = entry.file_type()?;
        if kind.is_dir() {
            fs::create_dir(&to)?;
            copy_tree(&from, &to, false)?;
            fs::set_permissions(&to, entry.metadata()?.permissions())?;
        } else {
            ensure!(
                kind.is_file(),
                "cannot migrate special file {}",
                from.display()
            );
            copy_and_verify(&from, &to)?;
            let permissions = if is_root && name == SECRET {
                fs::Permissions::from_mode(0o600)
            } else {
                entry.metadata()?.permissions()
            };
            let metadata = entry.metadata()?;
            File::open(&to)?.set_times(fs::FileTimes::new().set_modified(metadata.modified()?))?;
            fs::set_permissions(&to, permissions)?;
        }
    }
    Ok(())
}

pub(crate) fn copy_and_verify(source: &Path, destination: &Path) -> Result<[u8; 32]> {
    let expected = {
        let mut input = File::open(source)?;
        let mut output = File::create_new(destination)?;
        let mut hash = Sha256::new();
        let mut buffer = vec![0; 128 * 1024];
        loop {
            let count = input.read(&mut buffer)?;
            if count == 0 {
                break;
            }
            hash.update(&buffer[..count]);
            output.write_all(&buffer[..count])?;
        }
        hash.finalize()
    };

    let mut actual = Sha256::new();
    io::copy(&mut File::open(destination)?, &mut actual)?;
    ensure!(
        actual.finalize() == expected,
        "SHA-256 mismatch for {}",
        source.display()
    );
    Ok(expected.into())
}

pub(crate) fn sync_tree(path: &Path) -> Result<()> {
    for entry in path.read_dir()? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            sync_tree(&entry.path())?;
        } else {
            File::open(entry.path())?.sync_all()?;
        }
    }
    File::open(path)?.sync_all()?;
    Ok(())
}
