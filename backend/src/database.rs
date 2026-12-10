use std::{path::Path, time::Duration};

use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OpenFlags};

pub fn open_read_only(path: &Path) -> Result<Connection> {
    let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .with_context(|| format!("open database {}", path.display()))?;
    connection.busy_timeout(Duration::from_secs(5))?;
    Ok(connection)
}

pub fn verify_integrity(connection: &Connection) -> Result<()> {
    let integrity: String = connection.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
    ensure!(
        integrity == "ok",
        "SQLite integrity check failed: {integrity}"
    );

    let mut statement = connection.prepare("PRAGMA foreign_key_check")?;
    let mut violations = statement.query([])?;
    if let Some(row) = violations.next()? {
        let table: String = row.get(0)?;
        let row_id: Option<i64> = row.get(1)?;
        anyhow::bail!("SQLite foreign key violation in {table} at row {row_id:?}");
    }
    Ok(())
}

pub fn has_column(connection: &Connection, table: &str, column: &str) -> Result<bool> {
    Ok(connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)",
        [table, column],
        |row| row.get(0),
    )?)
}

pub fn ensure_upload_schema(connection: &mut Connection) -> Result<()> {
    let transaction =
        connection.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    for (column, definition) in [
        ("encrypted", "INTEGER NOT NULL DEFAULT 0"),
        ("wrapped_key", "TEXT"),
    ] {
        if !has_column(&transaction, "files", column)? {
            transaction.execute_batch(&format!(
                "ALTER TABLE files ADD COLUMN {column} {definition}"
            ))?;
        }
    }
    transaction.commit()?;
    Ok(())
}
