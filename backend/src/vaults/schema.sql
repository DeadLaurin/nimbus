CREATE TABLE IF NOT EXISTS storage_vaults (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  encrypted INTEGER NOT NULL DEFAULT 0 CHECK(encrypted IN (0,1)),
  quota_bytes INTEGER NOT NULL DEFAULT 0 CHECK(quota_bytes >= 0),
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS storage_acl (
  vault_id TEXT NOT NULL REFERENCES storage_vaults(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('viewer', 'editor', 'owner')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (vault_id, user_id)
);
CREATE TABLE IF NOT EXISTS storage_entries (
  id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL REFERENCES storage_vaults(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  is_dir INTEGER NOT NULL DEFAULT 0 CHECK(is_dir IN (0,1)),
  size INTEGER NOT NULL CHECK(size >= 0),
  etag TEXT NOT NULL,
  content_type TEXT NOT NULL,
  blob_rel_path TEXT UNIQUE,
  encrypted INTEGER NOT NULL DEFAULT 0 CHECK(encrypted IN (0,1)),
  wrapped_key TEXT,
  uploaded_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (vault_id, path)
);
CREATE TABLE IF NOT EXISTS storage_silo_batches (
  source TEXT PRIMARY KEY,
  digest TEXT NOT NULL,
  installed_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS storage_silo_vaults (
  source TEXT NOT NULL REFERENCES storage_silo_batches(source) ON DELETE RESTRICT,
  bucket TEXT NOT NULL,
  vault_id TEXT NOT NULL UNIQUE REFERENCES storage_vaults(id) ON DELETE CASCADE,
  PRIMARY KEY (source, bucket)
);
CREATE TABLE IF NOT EXISTS storage_silo_objects (
  source TEXT NOT NULL,
  bucket TEXT NOT NULL,
  source_key TEXT NOT NULL,
  entry_id TEXT NOT NULL UNIQUE REFERENCES storage_entries(id) ON DELETE CASCADE,
  display_name TEXT,
  visibility TEXT,
  share_id TEXT,
  share_enabled INTEGER CHECK(share_enabled IN (0,1)),
  views INTEGER,
  starred INTEGER CHECK(starred IN (0,1)),
  PRIMARY KEY (source, bucket, source_key),
  FOREIGN KEY (source, bucket) REFERENCES storage_silo_vaults(source, bucket) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS storage_keys (
  id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL REFERENCES storage_vaults(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  path_prefix TEXT NOT NULL DEFAULT '',
  can_read INTEGER NOT NULL CHECK(can_read IN (0,1)),
  can_write INTEGER NOT NULL CHECK(can_write IN (0,1)),
  can_delete INTEGER NOT NULL CHECK(can_delete IN (0,1)),
  expires_at INTEGER,
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_storage_keys_vault ON storage_keys (vault_id, user_id);
CREATE TABLE IF NOT EXISTS storage_dav_props (
  entry_id TEXT NOT NULL REFERENCES storage_entries(id) ON DELETE CASCADE,
  namespace TEXT NOT NULL,
  name TEXT NOT NULL,
  xml TEXT NOT NULL,
  PRIMARY KEY (entry_id, namespace, name)
);
CREATE TABLE IF NOT EXISTS storage_upload_sessions (
  id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL REFERENCES storage_vaults(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  size INTEGER NOT NULL CHECK(size >= 0),
  received INTEGER NOT NULL DEFAULT 0 CHECK(received >= 0),
  content_type TEXT NOT NULL,
  actor TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
