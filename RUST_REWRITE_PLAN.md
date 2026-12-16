# Nimbus Rust Backend Rewrite, Embedded File Storage & Migration Plan

This document is the execution plan for rewriting the **Nimbus** backend (`server/`, ~9,400 LOC JavaScript) into **Rust**, embedding a clean, secure **File Storage Server** (inspired by `DeadLaurin/silo`), implementing a **production-grade streaming Backup & Restore system**, and migrating **both the live Nimbus instance and the live Silo instance** with **zero data loss** and **100% preservation of all active Nimbus links**.

---

## Baseline and implementation status

- Nimbus parity baseline is commit `43ebad6`. Use the [compatibility matrix](docs/RUST_COMPATIBILITY.md) and its disposable rehearsal alongside the 40 existing Node tests.
- Silo source reference is [commit `658eeaf`](https://github.com/DeadLaurin/silo/tree/658eeaf8a59ba563eff1934a38c86282ca890dfe). Confirm the deployed schema and RustFS version before a production import.
- Rust serves fresh setup, invite registration, migrated password, session, API-token and TOTP accounts, and newly enrolled native passkeys. It serves legacy raw, preview, thumbnail, frame, avatar, short-link, gallery, and drop-page URLs. Nimbus single-file and batch uploads, chunked uploads, folder drops, ShareX responses, media thumbnails, and opt-in encryption are implemented. Full preview styling remains part of file-serving parity.
- The migration CLI relocates an offline Nimbus copy. The Silo CLI inventories metadata, verifies individual encrypted objects, and stages a complete RustFS export with a SQLite snapshot. The `install-silo` command verifies and installs that bundle into local Vaults, with explicit account mapping and authenticated REST reads. Vault management, scoped keys, WebDAV, and the Vault UI remain later work.
- Phase 7 depends on a working packaged deployment from Phase 8.

## 1. Product Priorities & Non-Negotiable Requirements

1. **Nimbus Comes First & Behaves Identically:**
   - The screenshot/file-sharing server, ShareX/Zipline API, sequential chunked uploads, gallery/library, folders, folder drops (`/d/:token`), short links (`/s/:code`), preview pages, reports, quarantine, audit log, IP bans, lockdown mode, and React 19 / Vite 8 / Tailwind v4 frontend (`src/`) remain the primary product with 100% functional parity.
   - **All currently active Nimbus links** (`/u/:name`, `/p/:name`, `/t/:name`, `/fr/:name`, `/f/:id`, `/s/:code`, `/d/:token`) MUST continue working under their exact existing URLs after cutover.
2. **Optional Encryption at Rest for Uploads & Storage:**
   - Streaming 1 MiB-frame AES-256-GCM encryption (`SILOENC2`-compatible framing with HKDF-wrapped per-file keys and authenticated frame AAD) available as an **opt-in option** for both **Nimbus uploads** (per-upload / user default) and **Storage Vaults** (per-vault toggle), transparently decrypted on authorized downloads and HTTP `Range` requests.
3. **Simple, Secure Embedded File Storage ("Vaults"):**
   - Replaces the need for a separate Silo / `rustfs` deployment with an optional built-in **File Storage Server** (disabled by default via `storage_enabled = 0`) designed so external apps, scripts, and OS file managers can connect easily:
     - **Local storage:** Vault metadata lives in SQLite and object bytes live beneath `DATA_DIR/storage/blobs/`. Rust Nimbus uses the filesystem for storage and exposes the REST and WebDAV interfaces below.
   - **Clean REST File-Storage API** (`/api/storage/...`) with one-way SHA-256 hashed scoped keys (`nmb_st_...`), chunked uploads, signed temporary links, `/api/storage/openapi.json`, and `/llms.txt`.
     - **WebDAV** (`/dav/{vault}/...`) authenticated via the same scoped storage keys — works out of the box with `rclone`, Cyberduck, Mountain Duck, Obsidian, KeePass, Joplin, backup tools, macOS Finder, Windows Explorer, and Linux.
     - **Clean File List UI** (`src/pages/StoragePage.tsx`): one unobtrusive **Storage** tab (tucked into the account menu in Declutter mode) with Vault switcher, breadcrumb file browser, upload/download/preview/rename/delete, temporary signed links, and copy-paste connection snippets.
4. **Native WebAuthn Passkeys:**
   - Implemented natively with `webauthn-rs` (registration + passwordless sign-in).
   - Legacy `@simplewebauthn/server` passkey rows from the Node.js instance do **not** need COSE migration: they are safely cleared during cutover so users cleanly re-enroll passkeys on the Rust instance.
5. **Production-Grade Streaming Backup & Restore:**
   - Eliminates the Node implementation's 2× disk-space staging copy in `tmp/` by streaming directly from disk into `.tar.zst` / `.tar.gz`.
   - Includes hot SQLite `VACUUM INTO`, per-file SHA-256 `manifest.json`, selectable scopes (**Core** vs. **Full incl. Storage Vaults**), optional AES-256-GCM archive encryption, `nimbus backup verify`, and atomic `nimbus backup restore` with automatic pre-restore safety snapshots.
6. **Zero-Data-Loss Migration of BOTH Live Instances (Nimbus + Silo):**
   - Full verified backups of both the live **Nimbus** instance and the live **Silo** instance are taken **before** any cutover.
   - Dedicated CLI commands (`nimbus migrate` and `nimbus import-silo`) transfer and SHA-256-verify every file, database row, and secret.

---

## 2. Target Architecture & Crate Stack

### Directory Layout (on feature branch `rust-backend`)

```text
backend/
├── Cargo.toml
└── src/
    ├── main.rs                 # CLI: serve | backup | migrate | import-silo | import-zipline | backfill-thumbnails
    ├── config.rs               # <- server/config.js + NIMBUS_STORAGE_* + NIMBUS_BACKUP_*
    ├── error.rs                # Unified AppError -> HTTP status + {"error": "..."}
    ├── db/
    │   ├── mod.rs              # rusqlite (bundled) + r2d2 pool, WAL, schema & migrations
    │   ├── nimbus.rs           # Users, sessions, files, folders, links, reports, invites, settings
    │   └── storage.rs          # storage_vaults, storage_acl, storage_keys, storage_entries
    ├── security/
    │   ├── mod.rs              # scrypt$, enc:v1: AES-256-GCM, SHA-256, HMAC, constant-time eq
    │   ├── encryption.rs       # Streaming 1 MiB-frame AES-256-GCM (SILOENC1 read + SILOENC2 read/write)
    │   ├── totp.rs             # TOTP + replay protection + recovery codes
    │   └── webauthn.rs         # Native webauthn-rs registration & passwordless login
    ├── middleware/
    │   ├── proxy.rs            # Trusted proxies & loopback Cloudflare-hop normalization
    │   ├── auth.rs             # Session cookies, API tokens, lockdown enforcement
    │   ├── ipban.rs            # IPv4/IPv6/CIDR bans (shared across Nimbus + Storage + WebDAV)
    │   └── audit.rs            # Mutating request audit trail
    ├── media/
    │   ├── images.rs           # Resize, WebP thumbnails, avatars, EXIF/GPS stripping
    │   ├── previews.rs         # ffmpeg/ffprobe & gs subprocesses behind tokio::sync::Semaphore(2)
    │   └── frames.rs           # ShareX-style custom preview borders & CSS
    ├── routes/
    │   ├── mod.rs              # Axum router, rust-embed frontend, SPA fallback, robots/ai/agents.txt
    │   ├── setup.rs            # <- server/setup.js
    │   ├── auth.rs             # <- server/auth.js
    │   ├── profile.rs          # <- server/profile.js
    │   ├── uploads.rs          # <- server/uploads.js (Single, Partial/Chunked, Folder-Drop, ShareX)
    │   ├── files.rs            # /u/, /p/, /t/, /fr/, /f/, preview HTML, password unlock, Range streaming
    │   ├── api.rs              # <- server/api.js (Library, folders, short links, stats, reports)
    │   ├── invites.rs          # <- server/invites.js
    │   ├── admin.rs            # <- server/admin.js
    │   ├── storage_api.rs      # Clean REST File-Storage API + OpenAPI/llms.txt
    │   └── webdav.rs           # WebDAV endpoint (/dav/{vault}/...)
    └── ops/
        ├── logging.rs          # Console + daily JSONL + 1,500-entry ring + live SSE
        ├── backups.rs          # Streaming backup, verify, restore, retention, scheduler
        ├── migrate.rs          # Nimbus live-instance migration + Silo data importer
        ├── caddy.rs            # <- server/caddy.js
        ├── updater.rs          # Checksum-verified GitHub Release binary updater
        └── jobs.rs             # Expiry, session, partial-upload & challenge cleanup
```

### Recommended Crates

| Domain | Crates |
| --- | --- |
| HTTP & Async | `axum` 0.8, `tower`, `tower-http`, `tokio` |
| WebDAV | `dav-server` (or lightweight custom WebDAV handlers on `axum`) |
| Database | `rusqlite` (`bundled`), `r2d2`, `r2d2_sqlite` |
| Crypto & Auth | `scrypt`, `aes-gcm`, `hkdf`, `sha2`, `hmac`, `subtle`, `rand`, `base64`, `totp-rs`, `qrcode`, `webauthn-rs` |
| Images | `image`, `fast_image_resize` |
| Networking / IP | `ipnet`, `reqwest` |
| Backups & Packaging | `tar`, `zstd`, `flate2`, `rust-embed`, `mime_guess`, `clap` |
| Logging | `tracing`, `tracing-subscriber` |

---

## 3. Critical Compatibility Pitfalls (Read Before Coding)

1. **`scrypt` Salt Encoding (`server/security.js`):**
   - Node passes `salt = randomBytes(16).toString('hex')` as a **32-byte UTF-8 ASCII string** to `crypto.scrypt(password, salt, 64)` with default params `N=16384 (log_n=14), r=8, p=1`.
   - In Rust, you MUST pass `salt.as_bytes()` — **never** `hex::decode(salt)` — otherwise every existing user login will fail!
2. **Instance Secret Persistence (`data/.nimbus-secret`):**
   - Existing TOTP secrets use `enc:v1:<iv>:<tag>:<ciphertext>` encrypted with `SHA-256(NIMBUS_SECRET)` (loaded from env or `data/.nimbus-secret`).
   - Preserving `.nimbus-secret` (mode `0600`) during backup & migration is mandatory.
3. **Mixed Timestamp Formats in SQLite (`server/db.js`):**
   - `created_at` / `expires_at` on `files`, `invites`, `short_links`, `reports`, `ip_bans` are ISO-8601 `TEXT`.
   - `expires_at` on `sessions`, `partial_uploads`, `login_challenges`, `webauthn_challenges` are Unix millisecond `INTEGER`s.
4. **Silo Encrypted Object Framing (`SILOENC1` & `SILOENC2`):**
   - Legacy `SILOENC1`: 8-byte magic `"SILOENC1"`, repeated `u32be(len) | 12B IV | 16B tag | ciphertext`.
   - Modern `SILOENC2`: 8-byte magic `"SILOENC2"`, repeated `u32be(len) | 1B flags (0x00/0x01) | 12B IV | 16B tag | ciphertext` with AAD = `magic || u32be(frameIndex) || u8(flags) || u32be(plaintextLen)`.
   - Wrapped keys use base64url segments in `v1.<iv>.<tag>.<data>` or `v2.<salt>.<iv>.<tag>.<data>`. The legacy master key is SHA-256 of UTF-8 `silo-encryption:` followed by the effective Silo secret (`SILO_ENCRYPTION_KEY` or the instance secret). The v2 wrap key applies HKDF-SHA-256 to that digest using its stored 16-byte salt and info `silo-data-key-v2`.
   - V2 emits a final frame even for empty objects or exact frame multiples. V1 needs an independently verified plaintext length or hash because it has no authenticated final marker.
5. **No Path Traversal in Storage:**
   - Storage Vault virtual paths are stored in SQLite (`storage_entries.path`) and mapped to safe UUID blob files (relative to `DATA_DIR`, under `storage/blobs/<ab>/<cd>/<uuid>`). User-supplied paths never touch raw filesystem paths.

---

## 4. Phased Implementation Plan

### Phase 0: Live-Instance Safety Backups & Test Harness
**Goal:** Secure both live instances first and prepare the parity test harness.
1. **Back up BOTH live instances (read-only snapshots before making changes):**
   - **Nimbus:** Full backup of `DATA_DIR` (`nimbus.db`, `.nimbus-secret`, `uploads/`, `thumbnails/`, `frames/`, `avatars/`, `backups/`, `caddy/`, `logs/`) + `.env` + SHA-256 manifest.
   - **Silo:** Full backup of Silo's `data/` (SQLite DB, `.env` incl. `SILO_ENCRYPTION_KEY`) and its `rustfs` `storage-data` directory + SHA-256 manifest.
2. Update `test/api.test.js` to support `NIMBUS_TEST_BIN` so the existing 1,531-line HTTP E2E suite can test both Node.js and Rust.
3. Create branch `rust-backend` and initialize `backend/` (`Cargo.toml`, `AppState`, `AppError`, `GET /api/health`).
- **Exit Criteria:** Both live instances have verified offline backups; `cargo run -- serve` passes health checks; existing Node tests still pass.

---

### Phase 1: Core Foundation (Config, Database, Crypto, Logging, Middleware)
**Goal:** 100% schema, crypto, and middleware compatibility with existing Nimbus data.
1. **Config (`server/config.js`):** All `PORT`, `HOST`, `DATA_DIR`, `PUBLIC_URL`, `NIMBUS_*` env vars, `.nimbus-secret` (`0600`), and all data subdirectories (`uploads`, `thumbnails`, `frames`, `avatars`, `partials`, `tmp`, `backups`, `logs`, `caddy`, `storage`).
2. **Database (`server/db.js`):** All 17 Nimbus tables, indexes, `WAL` / `foreign_keys = ON` / `busy_timeout = 5000`, idempotent `ensure_column` upgrades, `SETTINGS_DEFAULTS`, and `PREFERENCE_DEFAULTS`.
3. **Security (`server/security.js` & `security/encryption.rs`):**
   - Node-compatible `scrypt$`, `enc:v1:` AES-256-GCM, SHA-256, HMAC-SHA256 unlock tokens, constant-time eq, `MAX_PASSWORD_LENGTH = 128`.
   - Streaming 1 MiB-frame AES-256-GCM module (`SILOENC1` decode + `SILOENC2` encode/decode with random-access frame seeking for HTTP `Range`).
4. **Logging & Middleware (`server/logger.js`, `ipbans.js`, `audit.js`, `index.js`):**
   - Console + daily JSONL + 1,500-entry ring buffer + sensitive field redaction + live SSE broadcast.
   - Trusted proxy & loopback Cloudflare-hop normalization, IPv4/IPv6/CIDR ban middleware, audit middleware, global security headers, JSON Content-Type guard, origin checks for cookie-backed mutations, authenticated no-store responses, forced-password-change gating, and browser-session-only admin actions.
- **Exit Criteria:** Unit tests prove Rust verifies Node `scrypt$` hashes and existing API token hashes, decrypts Node `enc:v1:` secrets, accepts plaintext legacy TOTP and both recovery-code hashes, decrypts `SILOENC1`/`SILOENC2` frames, and opens a real Node `nimbus.db`.

---

### Phase 2: Setup, Auth, TOTP 2FA, Native Passkeys, Invites & Profiles
**Goal:** Complete authentication and account lifecycle.
1. **Setup (`server/setup.js`):** First-run owner creation and site name/URL config.
2. **Auth & Sessions (`server/auth.js`, `server/totp.js`):**
   - HTTP-only session cookies (`SameSite=Lax`, dynamic `Secure`) + API tokens (`Authorization: nmb_...` with optional `Bearer`).
   - 15-minute sliding rate limits (login & 2FA), dummy scrypt check against timing leaks, lockdown mode.
   - TOTP QR generation, `totp_last_step` replay protection, 8 one-time recovery codes.
3. **Passkeys (`webauthn-rs`):**
   - Full Passkey registration, listing, deletion, and passwordless login (fail-closed origin check in production).
   - Prove username-less registration and login against the current frontend with a virtual authenticator. Preserve source credentials in the offline copy. Before cutover, confirm password and recovery access and explicitly invalidate legacy passkeys, old sessions, and pending auth challenges on the destination.
4. **Invites & Profiles (`server/invites.js`, `server/profile.js`):**
   - Invite self-registration, 256×256 WebP avatar processing, password change, API token CRUD, server-side user preferences.
- **Exit Criteria:** All setup, auth, 2FA, passkey, invite, and profile tests pass.

---

### Phase 3: Nimbus Upload Engine, Optional Encryption, Media Pipeline & File Serving
**Goal:** 100% identical Nimbus upload & link behavior with streaming I/O and opt-in encryption.
1. **Upload Engine (`server/uploads.js`):**
   - Streaming `axum::extract::Multipart` directly to `data/tmp/`.
   - ShareX / Zipline headers (`x-zipline-*`, `x-zipline-no-json`, `.sxcu` generation).
   - Sequential chunked uploads (`POST /api/upload/partial`, `GET /api/user/files/incomplete`) with rotating single-use tokens and per-upload async mutexes.
   - Quotas, max-upload-size, file limits, extension/MIME blacklist, anonymous uploads, and public folder drops (`/d/:token`).
2. **Optional Encryption at Rest for Nimbus Uploads:**
   - Opt-in per upload (header/form field or user default): encrypts uploaded file on disk using `SILOENC2` 1 MiB frames (`files.encrypted = 1`, `files.wrapped_key`). Transparently decrypted on raw/preview/Range delivery.
3. **Media Pipeline (`server/thumbnails.js`, `server/frames.js`):**
   - Magic-byte MIME sniffing, optional image compression, EXIF/GPS stripping, 900px WebP thumbnails.
   - Video poster frames (`ffprobe`/`ffmpeg`) and PDF page-1 previews (`gs` + margin trim) bounded by `Semaphore::new(2)`.
   - Custom preview borders (CSS + uploaded PNG/WebP border images).
4. **File Serving & Active-Link Parity:**
   - Exact URL preservation for `/u/:name`, `/p/:name`, `/t/:name`, `/fr/:name`, `/f/:id`, `/s/:code`, and `/d/:token`.
   - Raw delivery with HTTP `Range` support (including seekable frame decryption for encrypted files), `ETag`, password protection + HMAC unlock cookies, max-views enforcement, expiry, and quarantine checks.
   - Embedded preview HTML pages (OG tags, PDF viewer, custom borders/themes).
   - Verify extensionless links, exact proxy aliases such as `/raw/:name` where deployed, plus `HEAD`, range, and conditional requests against observed Node behavior. Test interrupted and restarted chunked uploads.
   - Encrypted uploads produce ciphertext for the original and omit generated plaintext thumbnails. Staging uses private temporary files. Abandoned partials expire. Verify cross-frame encrypted reads and account for temporary uploads in restart and restore procedures.
- **Exit Criteria:** All upload, chunked upload, folder-drop, thumbnail, encrypted-upload, and ShareX tests pass.

---

### Phase 4: Library API, Short Links, Reports, Stats & Admin Console
**Goal:** Full Nimbus API parity.
1. **User API (`server/api.js`):** Paginated library (`GET /api/files`) with admin owner filter & cross-user search, post-upload metadata editing, folders & public galleries, short links (`POST /api/shorten`, `GET /s/:code`), reports, 7-day personal stats.
2. **Admin API (`server/admin.js`):** User CRUD, roles, lock/disable, quotas, password/2FA/passkey resets, last-active-admin guard, quarantine queue, report review + target deletion, audit log viewer, IP bans (loopback/self-ban protection), server-wide stats, site settings.
- **Exit Criteria:** All setup, auth, upload, user API, and admin API tests for these phases pass. The full suite is the Phase 5 gate.

---

### Phase 5: Production-Grade Backup & Restore System + Operations
**Goal:** Reliable, low-disk-overhead, verifiable backups & restores + Managed Caddy + Binary Updater.

#### 5A. Backup & Restore Engine (`ops/backups.rs` + `nimbus backup`)
1. **Zero-Copy Streaming Archives:**
   - Stream files directly from disk into `.tar.zst` (Zstandard) or `.tar.gz` — no copying `uploads/` into `tmp/`.
   - Use a maintenance write barrier or pin the snapshot's referenced blobs until streaming completes. Verify every SQLite asset reference in the archive and derive manifest counts from the snapshot.
   - Stage only the hot SQLite `VACUUM INTO` snapshot in `tmp/`, strip ephemeral `sessions`/`login_challenges`/`webauthn_challenges`, run `PRAGMA integrity_check`, and stream into the archive.
2. **Scopes, Checksums & Optional Encryption:**
   - **Core Scope:** `manifest.json`, `nimbus.db`, `uploads/`, `thumbnails/`, `frames/`, `avatars/`, `caddy/Caddyfile`.
   - **Full Scope:** Core + Vault metadata and `storage/` objects. A Core restore must preserve current Vault data and metadata together, or exclude both when restoring into an empty instance.
   - Protect and verify a recovery copy of the effective instance secret, deployment settings, and any separate archive decryption key. Declare where each comes from before marking the backup restorable.
   - Preserve per-user backup creation and the prune API. Keep legacy `.tar.gz` archives downloadable and document how to restore a legacy archive whose snapshot intentionally omits TOTP, recovery codes, and invites.
   - **Per-File SHA-256 `manifest.json`:** Records Nimbus version, schema version, timestamp, scope, file count, total bytes, and SHA-256 digests.
   - **Optional Archive Encryption:** Streaming AES-256-GCM (`.tar.zst.enc`) for safe offsite copies.
3. **Verification & Safe Restore CLI:**
   - `nimbus backup create [--scope core|full] [--encrypt]`
   - `nimbus backup verify <archive>` — verifies archive integrity, SHA-256 checksums, and SQLite `PRAGMA integrity_check` read-only.
   - `nimbus backup restore <archive> [--dry-run] [--include-storage]` — verifies archive first, stages an offline restore on the destination filesystem, creates a safety snapshot outside the restore target, migrates the staged data, and publishes it using a deployment-compatible switch.
4. **Scheduling, Retention & Admin UI:**
   - Automatic scheduled backups, retention by count & max age, concurrency lock, download/verify/delete in **Admin → Backups**.

#### 5B. Managed Caddy, Release Updater & Background Jobs
- **Managed Caddy (`server/caddy.js`):** Checksum-verified download, `Caddyfile` generation, supervision, logs.
- **Binary Release Updater (`server/updater.js`):** GitHub Release checks, pre-update backup, SHA-256-verified binary download, atomic swap, `NIMBUS_UPDATE_RESTART_CMD`.
- **Background Cleanup:** Periodic cleanup of expired files, sessions, partial uploads, auth challenges, and rate-limit maps.
- **Exit Criteria:** The full Node HTTP suite passes against Rust. A representative archive restores into a relocated test deployment, including existing TOTP users and encrypted objects.

---

### Phase 6: Embedded File Storage Server ("Vaults") & File List UI
**Goal:** Simple, secure, universal app-storage module alongside Nimbus.

#### 6A. Data Model (`storage_*` Tables)
- `storage_vaults`: `id`, `name`, `owner_id`, `encrypted` (0/1), `quota_bytes`, `created_at`
- `storage_acl`: `vault_id`, `user_id`, `role` (`viewer` | `editor` | `owner`), `created_at`
- `storage_keys`: `id`, `user_id`, `name`, `key_prefix`, `key_hash` (SHA-256), `vault_ids_json`, `permissions_json` (`read`, `write`, `delete`), `path_prefix`, `expires_at`, `last_used_at`, `revoked_at`, `created_at`
- `storage_entries`: `id`, `vault_id`, `path`, `is_dir`, `size`, `etag`, `content_type`, `blob_rel_path` (relative to `DATA_DIR`, under `storage/blobs/<ab>/<cd>/<uuid>`), `encrypted`, `wrapped_key`, `uploaded_by`, `created_at`, `updated_at`

#### 6B. Access Protocols (All Enforcing ACLs, Quotas, IP Bans, Lockdown & Audit Log)
1. **Clean REST File-Storage API (`/api/storage/...`):**
   - Scoped `nmb_st_...` Bearer / `X-API-Key` auth.
   - Vaults CRUD, directory/file listing (`prefix`, `recursive`), streaming `PUT` upload, chunked upload sessions, `Range` download, `mkdir`, move/rename, delete, short-lived HMAC-signed download URLs, plus `/api/storage/openapi.json` & `/llms.txt`.
2. **WebDAV (`/dav/{vault}/...`):**
   - Standard WebDAV (`PROPFIND`, `GET`, `HEAD`, `PUT`, `DELETE`, `MKCOL`, `MOVE`, `COPY`, `OPTIONS`) via HTTP Basic Auth using scoped `nmb_st_...` keys.
   - Works natively with `rclone`, Cyberduck, Mountain Duck, Obsidian, KeePass, Joplin, backup tools, macOS Finder, Windows Explorer, and Linux.
3. **Optional Per-Vault Encryption at Rest:**
   - Transparent `SILOENC2` 1 MiB-frame AES-256-GCM over both REST and WebDAV.

#### 6C. Unobtrusive UI (`src/pages/StoragePage.tsx`)
- Single **Storage** tab in header (only shown when enabled by Admin; inside account menu in Declutter mode).
- Vault switcher, clean **File List** (breadcrumbs, search, size/type/date, download, preview, rename/move, copy temporary signed link, drag-and-drop upload, new folder, delete), and **App Connections** (create scoped keys + copy-paste snippets for `curl`, `rclone`, Cyberduck, OS mounts).
- **Exit Criteria:** Automated tests pass for REST CRUD/chunked/Range, WebDAV roundtrip (`rclone`/`curl`), key scope & path-prefix isolation, path-traversal rejection, quota enforcement, and encrypted vault roundtrip.

---

### Phase 7: Zero-Data-Loss Migration (Nimbus + Silo) & Cutover
**Goal:** Migrate all live Nimbus and Silo data into the Rust instance, prove every active link works, and cut over safely.
1. **Freeze & Final Backup:** Stop live Node Nimbus (WAL checkpoint `PRAGMA wal_checkpoint(TRUNCATE)`) and live Silo; archive both completely with SHA-256 manifests.
2. **Nimbus Migration (`nimbus migrate --from <offline-data> --to <new-data> [--original-data-dir <path>] [--dry-run]`):**
   - Snapshot SQLite from the offline source, preserve all rows in the first copy, and verify SQLite integrity, foreign keys, and table counts. Copy and SHA-256-check files, then rebase absolute upload, thumbnail, frame, and partial paths. Validate avatar basenames and verify every reference against the copy. Boot the rehearsal with the source unavailable. If in-progress uploads cannot be resumed across cutover, drain them before freezing.
   - Keep the original data tree and deployment configuration for rollback. Supply the original environment when its secret overrides the instance secret file.
   - Apply additive Rust migrations to the destination and document expected row changes for passkey and session invalidation. Verify affected users can sign in and re-enroll.
3. **Silo Import:**
   - Produce a complete local object export and SQLite snapshot from the frozen legacy Silo instance. Reconcile the export inventory by source bucket and literal object key, including objects absent from SQLite. The Rust importer reads the local files and inventory. If the legacy RustFS clone requires S3 listing and GET to produce those files, use a separate export tool against the clone during the migration only. Report stale database rows, unsupported keys and folder-marker collisions, missing wrapped keys, and ownership conflicts before importing.
   - Import into staged Vaults with explicit Nimbus-user mapping. Carry bucket owners, ACLs, uploader, visibility, content types, timestamps, and share metadata through the migration. Move direct S3 clients to Nimbus REST or WebDAV and reissue scoped credentials before retiring the legacy endpoint.
   - Read both encrypted frame formats with the effective Silo master key. Preserve confidentiality and verify the plaintext digest of each imported object. Stage updates and make retries idempotent on source bucket and key. Read secrets from protected environment or files.
4. **Active-Link Verification & Cutover:**
   - Rehearse on disposable copies with the real hostname and proxy configuration reproduced in isolation. Compare response status, headers, body or redirect target and non-happy-path behavior. Run reads against the copies because raw views and short-link clicks alter counters. Use representative password gates, max-view and click limits, expired and quarantined content, gallery and drop links, and previews.
   - Verify existing user passwords, TOTP and recovery factors, API tokens, fresh passkeys, ShareX uploads, backup/restore, and migrated Silo downloads through the Vault API and WebDAV.
   - Complete the packaged deployment rehearsal first. Define an acceptance window with writes frozen and a rollback drill for both applications. Unfreeze only after accepting the release. A rollback after new writes requires a rehearsed replay or cross-version migration of those writes. Keep both verified pre-migration backups outside retention for at least 14 days.

#### Final host layout and switch

| Component | Final path |
| --- | --- |
| Rust source checkout | `/opt/nimbus` |
| Installed Rust executable | `/opt/nimbus/nimbus` |
| Runtime data, including SQLite and Vault blobs | `/var/lib/nimbus` |

- Build and verify the replacement checkout and binary before moving the old Nimbus directory. At cutover, stop the old service, preserve its checkout under a dated sibling path, and place the verified replacement at `/opt/nimbus`. Keep the old service definition, environment, and original data available for rollback.
- Verify that the data filesystem is mounted and the service account can traverse both paths and write to the data directory. Migrate with `--to /var/lib/nimbus` so the final database paths are correct. If the destination already exists, identify its contents and take a verified backup before the freeze. At cutover, preserve the existing directory under a dated sibling path on the same filesystem so migration can publish to the final name. If that directory is the legacy data source, pass its former absolute path as `--original-data-dir /var/lib/nimbus`. Keep the preserved directory for rollback.
- Set the service working directory to `/opt/nimbus`, run `/opt/nimbus/nimbus serve`, and configure `DATA_DIR=/var/lib/nimbus`. Use systemd mount dependencies for `/var/lib/nimbus` and an explicit mount-point check when using a separate data disk. Verify that a missing data mount prevents startup. During rehearsal confirm the service account can read the checkout under the systemd sandbox.
- Validate the original hostname and active links, local Vault reads, and backup and restore at the final paths. The Rust service and Vault API must work after the legacy RustFS endpoint is turned off.

---

### Phase 8: Packaging, Docker, Installer & CI
1. Embed `dist/` via `rust-embed` (keeping Vite HMR proxy for dev).
2. Port `scripts/import-zipline.mjs` and `scripts/backfill-thumbnails.mjs` into `nimbus` CLI subcommands.
3. Update `Dockerfile` to a 3-stage build (Node Vite build → Rust release build → minimal runtime image with optional `ffmpeg`/`ghostscript`) and simplify `install.sh` (no Node.js needed on systemd hosts).
4. Set up GitHub Actions CI (`cargo fmt`, `cargo clippy`, `cargo test`, `test/api.test.js`, Storage/WebDAV tests, multi-arch `linux/amd64` + `linux/arm64` releases).
5. Test the Compose health check without Node, named volume ownership, managed Caddy certificate state, and systemd write paths. Use the final checkout and binary paths above with a tested installer-managed update mechanism compatible with the service sandbox. Rehearse a host startup with the data disk unavailable and a restart after it is mounted.
