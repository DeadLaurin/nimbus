# Nimbus Rust compatibility baseline

Reference checkout `43ebad6`. Re-run the Node fixtures when the reference changes.
Port each endpoint's methods, status codes, response shapes, and access rules.
Use a fresh Node and Rust data directory for each suite, plus a relocated Node
fixture for the migration and credential checks.

| Contract | Reference | Acceptance checks |
| --- | --- | --- |
| Public files and pages | `server/uploads.js`, `server/index.js`, `src/App.tsx` | `/u/:name`, `/p/:name`, `/t/:name`, `/fr/:name`, `/f/:id`, `/d/:token`, `/s/:code`, `POST /u/:name/unlock`, and `/api/avatars/:id`. Cover filenames with and without extensions, redirects, password gates, view/click limits, expiry, quarantine, and lockdown. Check archive copies for byte equality and observe headers and counters on disposable databases. |
| Bootstrap and account lifecycle | `server/api.js`, `server/setup.js`, `server/auth.js`, `server/invites.js`, `server/profile.js` | Preserve setup, bootstrap, status/config, session/API token precedence, profile/preferences, invites, password-reset gating, legacy password and TOTP records, and both recovery-code formats. Test new passkey registration and username-less authentication in a browser. |
| Uploads and media | `server/uploads.js`, `server/thumbnails.js`, `server/frames.js`, `docs/API.md` | Preserve ShareX configuration, Zipline headers and incomplete upload responses, chunk-token rotation/retry behavior, limits, public drops, safe disposition, ETag/conditional/range semantics, and image/video/PDF preview output. |
| Library and moderation | `server/api.js`, `server/admin.js`, `server/audit.js`, `server/ipbans.js` | Preserve user-owned and admin lists, folders, short links, quota/stats, reports, bans and audit behavior. Keep the session-only admin contract, media validation, trusted-proxy rules, cache controls, and security headers from the baseline. |
| Operations and deployment | `server/backups.js`, `server/caddy.js`, `server/logger.js`, `server/updater.js`, `compose.yaml`, `deploy/nimbus.service` | Preserve server/user backup and download APIs, prune and retention, logs/SSE, external versus managed Caddy, updater job/status responses, and health. Verify an isolated restore and an upgrade from each packaged deployment. |

## Build and verification

Build with `cargo build --manifest-path backend/Cargo.toml --locked`. The
native passkey library requires OpenSSL development headers and libraries.
Install `pkg-config` or set Cargo's `OPENSSL_INCLUDE_DIR` and
`OPENSSL_LIB_DIR` to the appropriate local paths.

The Rust service supports enrollment and username-less sign-in for new
discoverable credentials. The offline migration retains legacy passkey rows
for rollback. Their holders can sign in using a password and configured second
factor, then enroll a Rust credential. Serve passkey requests on the
configured HTTPS DNS origin, or on `localhost` for development.

Set `NIMBUS_CHROMIUM_BIN` to a Chromium executable when running the fixture
checks to cover enrollment, logout, username-less sign-in, and challenge
replay with a virtual authenticator.

## Disposable rehearsal

1. Stop the fixture Node instance and copy its data. Record its original
   absolute data path and make the original inaccessible.
2. Run `cargo run --manifest-path backend/Cargo.toml -- migrate --from /path/to/offline-copy --to /path/to/new-data --original-data-dir /original/data --dry-run`.
   Repeat without `--dry-run` to build the copy. The destination must be absent.
   If Node used an environment secret, supply the same secret to the rehearsal
   processes from their environment. Preserve the deployment configuration separately.
3. Verify that every referenced asset resolves into the migrated tree. Start the
   Rust service with `cargo run --manifest-path backend/Cargo.toml -- serve --data-dir /path/to/new-data`.
   Exercise sign-in, API tokens, and the public links on this copy. Preserve the
   original hostname in the isolated proxy rehearsal. The Rust service treats
   authenticated asset responses as private and retains the underlying bytes
   of expired or exhausted links for the future cleanup job.
4. Inventory a frozen Silo SQLite copy with
   `cargo run --manifest-path backend/Cargo.toml -- inspect-silo --silo-db /path/to/silo.db`.
   This reports metadata only. Reconcile it with the local export inventory,
   including objects absent from SQLite. Use
   `nimbus verify-silo-object --silo-db /path/to/silo.db --bucket BUCKET --key KEY --object-file /path/to/raw-object`
   to verify the recorded plaintext size and compute its SHA-256. For encrypted
   objects the command uses `SILO_ENCRYPTION_KEY`, `SILO_SECRET`, or the offline `.silo-secret` in
   that order. Compare the digest against an independently exported plaintext
   digest when available.

Run the fixture checks with
`NIMBUS_TEST_BIN=backend/target/debug/nimbus node --test test/rust-*.test.js`.

The initial copy preserves sessions and passkeys in the database so it can also
be tested with the reference Node application. Credential invalidation and
format conversion belong to the separate, final cutover migration.

## Stage a frozen Silo export

Capture the Silo SQLite database and a complete local object export from the
same frozen instance. Include objects written directly to RustFS and
directory-marker keys. Keep the original bucket and key strings verbatim and
save raw object bytes under local filenames independent of those keys. If the
old RustFS store needs S3 listing and GET to produce this export, use a separate
export tool against the legacy clone. The Rust importer reads only the resulting
local files, and production Vaults store bytes on disk and serve REST and WebDAV.

Write a JSON array beside the exported files. Each entry contains `bucket`,
`key`, `file` (relative to the inventory file), `size` (raw byte count), and
`sha256` (raw digest). Include `plaintext_sha256` when an independently
computed plaintext digest is available. Preserve the effective Silo encryption
secret separately.

Run `nimbus import-silo --silo-db /offline/silo.db --inventory /export/inventory.json --to /staging/silo --dry-run`.
Repeat without `--dry-run` to publish a new staging directory. The command
rejects missing tracked objects, duplicate bucket/key pairs, and byte or digest
mismatches. It retains encrypted objects as ciphertext, keeps the full
SQLite snapshot, and records verified object digests in `objects.jsonl`.
The staging directory is independent of the Nimbus data directory. To retain
empty buckets present only in RustFS, use the inventory object form
`{"buckets":["bucket1","bucket2"],"objects":[...]}`.

## Install a staged Silo bundle

Use a stopped Nimbus rehearsal copy with the target accounts already created.
Create a protected mapping file containing a stable source identifier and
explicit account mappings. For example:

```json
{
  "source": "silo-production",
  "users": {
    "silo-owner-id": "nimbus-owner-id",
    "silo-reader-id": "nimbus-reader-id"
  },
  "bucket_owners": {
    "unowned-bucket": "nimbus-owner-id"
  }
}
```

The installer requires a mapping for each bucket owner, ACL grantee, and
recorded uploader. Assign owners to buckets without a recorded owner through
`bucket_owners`. Supply the old Silo secret in the environment during
verification and installation. The existing Nimbus instance secret protects
the new wrapped keys.

```bash
nimbus install-silo --from /staging/silo --data-dir /rehearsal/nimbus --mapping /staging/account-map.json --dry-run
nimbus install-silo --from /staging/silo --data-dir /rehearsal/nimbus --mapping /staging/account-map.json --enable-storage
```

Installation retains original bucket and key names, ownership, ACLs, timestamps,
and share metadata. Paths that cannot be represented safely in the Vault
hierarchy are visible under `.silo-imported/` with their original keys recorded.
Encrypted objects are re-encrypted while streaming to local blobs. Repeating
installation with the same bundle and mapping leaves the installed objects
in place. Existing Vault names are reserved, so a collision stops installation.

With a Nimbus browser session, use `GET /api/storage/vaults` to see accessible
Vaults, `GET /api/storage/vaults/{vault}/entries` to list their contents, and
`GET /api/storage/vaults/{vault}/entries/{entry}/content` to download or request
a byte range. The installer preserves Silo share metadata for the later share
migration. Old Silo credentials and public share URLs are not activated by
installation.

## Nimbus upload encryption

Use `x-nimbus-encrypt: true` on Nimbus uploads to encrypt the completed file at
rest. The browser also offers a per-upload choice and an account default.
Encrypting an upload skips the generated thumbnail to avoid a plaintext
derivative. Unfinished chunked uploads remain in the private partials directory
until completion or expiry. The HTTP responses expose plaintext length and
support byte ranges after access checks.

For the final host layout and mount requirements, see
[Final host layout and switch](../RUST_REWRITE_PLAN.md#final-host-layout-and-switch).
