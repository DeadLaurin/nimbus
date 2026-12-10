mod admin;
mod api;
mod auth;
mod cli_tools;
mod database;
mod folders;
mod framed;
mod frontend;
mod invites;
mod media;
mod migration;
mod ops;
mod passkeys;
mod profile;
mod public;
mod security;
mod server;
mod silo;
mod silo_encryption;
mod upload;
mod vaults;

use std::path::PathBuf;

use anyhow::Result;
use clap::{Parser, Subcommand};

#[derive(Parser)]
#[command(version)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum BackupCommand {
    /// Create a streaming, checksummed backup archive.
    Create {
        #[arg(long, env = "DATA_DIR", default_value = "data")]
        data_dir: PathBuf,
        #[arg(long, default_value = "core")]
        scope: String,
        #[arg(long)]
        encrypt: bool,
        #[arg(long, default_value = "manual")]
        label: String,
    },
    /// Verify archive integrity, per-file checksums, and SQLite integrity.
    Verify { archive: PathBuf },
    /// Verify an archive, create a safety snapshot, and restore it atomically.
    Restore {
        archive: PathBuf,
        #[arg(long, env = "DATA_DIR", default_value = "data")]
        data_dir: PathBuf,
        #[arg(long)]
        dry_run: bool,
        #[arg(long)]
        include_storage: bool,
    },
}

#[derive(Subcommand)]
enum Command {
    /// Create, verify, or restore a streaming backup archive.
    Backup {
        #[command(subcommand)]
        command: BackupCommand,
    },
    /// Start the development Rust service against a Nimbus database.
    Serve {
        #[arg(long, env = "DATA_DIR", default_value = "data")]
        data_dir: PathBuf,
        #[arg(long, env = "HOST", default_value = "127.0.0.1")]
        host: String,
        #[arg(long, env = "PORT", default_value_t = 3000)]
        port: u16,
    },
    /// Verify or relocate a stopped Nimbus instance or an offline copy.
    Migrate {
        #[arg(long)]
        from: PathBuf,
        #[arg(long)]
        to: PathBuf,
        /// Original DATA_DIR when the source is itself a copy at a different path.
        #[arg(long)]
        original_data_dir: Option<PathBuf>,
        #[arg(long)]
        dry_run: bool,
    },
    /// Inventory an offline Silo SQLite database before planning the object transfer.
    InspectSilo {
        #[arg(long)]
        silo_db: PathBuf,
    },
    /// Stage a verified Silo export for later installation into Nimbus Vaults.
    ImportSilo {
        #[arg(long)]
        silo_db: PathBuf,
        /// Local JSON inventory from a frozen Silo export.
        #[arg(long)]
        inventory: PathBuf,
        #[arg(long)]
        to: PathBuf,
        #[arg(long)]
        dry_run: bool,
    },
    /// Install a verified offline Silo bundle into local Nimbus Vaults.
    InstallSilo {
        #[arg(long)]
        from: PathBuf,
        #[arg(long, env = "DATA_DIR")]
        data_dir: PathBuf,
        #[arg(long)]
        mapping: PathBuf,
        #[arg(long)]
        dry_run: bool,
        /// Enable authenticated Vault access after a successful installation.
        #[arg(long)]
        enable_storage: bool,
    },
    /// Import an API-exported plaintext Silo backup directory into local Nimbus Vaults.
    ImportSiloBackup {
        #[arg(long)]
        from: PathBuf,
        #[arg(long, env = "DATA_DIR")]
        data_dir: PathBuf,
        /// Nimbus user ID or username who will own the imported Vaults.
        #[arg(long)]
        owner: String,
        #[arg(long)]
        dry_run: bool,
        /// Enable Vault storage after a successful import.
        #[arg(long)]
        enable_storage: bool,
    },
    /// Verify a tracked Silo object from a local raw object file.
    VerifySiloObject {
        #[arg(long)]
        silo_db: PathBuf,
        #[arg(long)]
        bucket: String,
        #[arg(long)]
        key: String,
        #[arg(long)]
        object_file: PathBuf,
    },
    /// Import a Zipline v4 JSON export into a stopped Nimbus instance.
    ImportZipline {
        /// Zipline export JSON (the `data` envelope is accepted).
        export: PathBuf,
        #[arg(long, env = "DATA_DIR", default_value = "data")]
        data_dir: PathBuf,
        #[arg(long)]
        dry_run: bool,
    },
    /// Generate missing video poster frames and PDF first-page previews.
    BackfillThumbnails {
        #[arg(long, env = "DATA_DIR", default_value = "data")]
        data_dir: PathBuf,
        #[arg(long)]
        dry_run: bool,
        /// Stop after this many files.
        #[arg(long)]
        limit: Option<usize>,
        /// Regenerate thumbnails that already exist.
        #[arg(long)]
        force: bool,
        /// Restrict to `video` or `pdf`.
        #[arg(long, value_name = "KIND")]
        kind: Option<String>,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    match Cli::parse().command {
        Command::Serve {
            data_dir,
            host,
            port,
        } => server::serve(data_dir, host, port).await,
        Command::Migrate {
            from,
            to,
            original_data_dir,
            dry_run,
        } => migration::migrate(&from, &to, original_data_dir.as_deref(), dry_run),
        Command::InspectSilo { silo_db } => silo::inspect(&silo_db),
        Command::ImportSilo {
            silo_db,
            inventory,
            to,
            dry_run,
        } => silo::import(&silo_db, &inventory, &to, dry_run),
        Command::InstallSilo {
            from,
            data_dir,
            mapping,
            dry_run,
            enable_storage,
        } => vaults::install::run(&from, &data_dir, &mapping, dry_run, enable_storage),
        Command::ImportSiloBackup {
            from,
            data_dir,
            owner,
            dry_run,
            enable_storage,
        } => vaults::install::import_backup(&from, &data_dir, &owner, dry_run, enable_storage),
        Command::VerifySiloObject {
            silo_db,
            bucket,
            key,
            object_file,
        } => silo::verify_object(&silo_db, &bucket, &key, &object_file),
        Command::ImportZipline {
            export,
            data_dir,
            dry_run,
        } => cli_tools::import_zipline(&export, &data_dir, dry_run),
        Command::BackfillThumbnails {
            data_dir,
            dry_run,
            limit,
            force,
            kind,
        } => cli_tools::backfill_thumbnails(cli_tools::Backfill {
            data_dir: &data_dir,
            dry_run,
            limit: limit.unwrap_or(0),
            force,
            kind: kind.as_deref(),
        }),
        Command::Backup { command } => match command {
            BackupCommand::Create {
                data_dir,
                scope,
                encrypt,
                label,
            } => {
                let scope = ops::backups::Scope::parse(&scope)?;
                let db = server::open(&data_dir)?;
                let options = ops::backups::CreateOptions::cli(label, scope, encrypt);
                let backup = ops::backups::create_backup(&data_dir, &db, &options)?;
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "name": backup.name,
                        "path": backup.path.to_string_lossy(),
                        "size": backup.size,
                        "createdAt": backup.created_at,
                        "manifest": backup.manifest,
                    }))?
                );
                Ok(())
            }
            BackupCommand::Verify { archive } => {
                let verified = ops::backups::verify_archive(&archive)?;
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "valid": true,
                        "encrypted": verified.encrypted,
                        "manifest": verified.manifest,
                    }))?
                );
                Ok(())
            }
            BackupCommand::Restore {
                archive,
                data_dir,
                dry_run,
                include_storage,
            } => {
                let result = ops::backups::restore_archive(
                    &data_dir,
                    &archive,
                    &ops::backups::RestoreOptions {
                        include_storage,
                        dry_run,
                    },
                )?;
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "restored": !dry_run,
                        "dryRun": dry_run,
                        "includeStorage": result.include_storage,
                        "restoredFiles": result.restored_files,
                        "safetySnapshot": result.safety_snapshot.map(|path| path.to_string_lossy().into_owned()),
                        "movedOriginalTo": result.moved_original_to.map(|path| path.to_string_lossy().into_owned()),
                        "manifest": result.manifest,
                    }))?
                );
                Ok(())
            }
        },
    }
}
