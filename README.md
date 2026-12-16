<img src="assets/icon.svg" width="64" height="64" alt="Nimbus">

# Nimbus

A self-hosted screenshot and file-sharing server with a ShareX-compatible API,
sequential chunked uploads, multi-user accounts, reports, passkeys, TOTP 2FA,
managed Caddy, backups, structured logs, and git-backed updates.

Nimbus starts empty by design: **no demo, no seed user, no sample files**. The
first visit is a setup wizard where you create the owner and choose how the
instance is served.

## Features

### Uploading and sharing

- Drag-and-drop, clipboard paste, and a fast upload dialog.
- Images, video, audio, PDFs, archives, and arbitrary files.
- Image thumbnails, video poster frames (about one second in), and PDF
  first-page previews, plus optional client-side compression, optional metadata
  stripping (enabled by default), and original/random stored filenames.
- Expiry, max views, password-protected links, folders, and short links.
- Private-by-default folders with optional public Nimbus gallery links.
- **Public upload folders**: share a `/d/<token>` drop link so anyone can upload
  into one folder, with optional file caps, automatic closing times, and link
  rotation. Administrators can disable the feature or cap size, count, and lifetime.
- Administrator upload blacklist for extensions and MIME patterns.
- ShareX / Zipline-compatible `POST /api/upload`, upload headers, `.sxcu`
  generation, and plain-text (`x-zipline-no-json`) responses.
- Sequential `POST /api/upload/partial` chunking with single-use rotating
  continuation tokens, UI progress, and an admin-configurable 1–64 MB chunk size.
- Per-user upload defaults so every upload does not need to be reconfigured.
- Editable sharing settings after upload: password set/change/remove, expiry, max
  views, folder, and download name.
- Upload defaults for raw/preview links, copy-after-upload, image compression,
  original/random stored filenames, and metadata stripping. Defaults are raw
  links, copy on, random filenames, no compression, and metadata stripping on.
- Raw and embedded preview links for every file, with an admin switch to always
  serve raw files instead.
- **Optional preview customization** (ShareX-style): give a file's preview page a
  border (custom CSS declarations or an uploaded PNG/WebP border image), a page
  style (background and theme variables, with Light/Paper/Midnight/Sunset presets),
  and a description. Off by default and editable per file at any time.
- Nimbus-styled embedded PDF viewer with metadata, open/download actions, and a
  framed full-height reader; public preview headers link back to the home page.
- Automatic clipboard copy after upload, plus a mobile-friendly link dialog.

### Accounts and administration

- First-run owner setup with no built-in credentials.
- Administrator and member roles.
- Account status: active, locked, or disabled, with lock reasons.
- Maximum account count, storage quotas, max upload size, and file-count limits.
- Administrator password resets, forced password changes, and full security-factor
  resets.
- **One-way file visibility**: administrators can see and manage every account's
  files; members only see their own.
- An owner filter in the admin library and a per-user "view files" action.
- Reports for files, short links, or arbitrary URLs, with an admin review queue,
  resolution notes, and target deletion.
- **Admin quarantine** for sketchy uploads: hold a file for later review, hide it
  from its owner and every public link, and release or delete it from a dedicated
  admin queue.
- Invite links for self-registration with use limits, expiry, notes, and revocation.
- Admin-toggleable anonymous uploads with independent file-size, storage, and
  file-count limits.
- A complete audit trail for mutating actions with actor, IP, status, path, and time.
- Upload source IP stored with every file and visible to administrators.
- **Lockdown mode** to block non-admin access, public uploads, registration, and
  public file links instantly.
- Personal statistics line/area graphs (uploads, views, volume), reports, and
  API/client management inside the user profile; a separate admin Statistics tab
  shows the whole server, every account, bandwidth, and most-viewed files.
- Profile pictures with processed square WebP avatars.
- Admin library defaults to the admin's own files, with an all-users switch and
  cross-user search.

### Security

- Scrypt password hashing.
- HTTP-only session cookies, API tokens stored as SHA-256 hashes.
- TOTP two-factor authentication with QR setup and one-time recovery codes.
- Passkey (WebAuthn) registration and passwordless sign-in for all accounts.
- Session invalidation on lock, password reset, or security reset, with API
  token and passkey revocation.
- Login rate limiting and redacted logs.
- **Admin IP bans** for IPv4, IPv6, and CIDR ranges with optional reasons,
  durations, revocation, and a system-wide block on every route. Audit rows have a
  one-click **Ban** action, your current address cannot be banned, and loopback
  addresses are rejected.
- `robots.txt`, `ai.txt`, and `agents.txt` disallow crawling, scraping, and AI
  training, backed by a global `X-Robots-Tag` and `noindex` metadata.

### Operations

- Separate upload home page and media library with gallery/list views.
- **Declutter mode** per account: a minimal library with advanced controls tucked
  into menus.
- Responsive mobile navigation with a bottom bar and touch-friendly copy actions.
- **Backups**: manual or scheduled snapshots of the database, uploads, and
  thumbnails, with retention and download.
- **Managed Caddy**: checksum-verified Caddy download, generated Caddyfile,
  process supervision, HTTPS certificates, status, and logs.
- **Git-backed updates** from the admin console: check, download, rebuild, back
  up first, and restart. Optional automatic updates.
- **Clean logs**: console, daily JSONL, in-memory ring, and live SSE sinks with a
  filterable admin log viewer.
- **Docker image**, Docker Compose, and a systemd unit.
- **GitHub Actions**: CI runs type-check, tests, production build, and Docker build;
  tag releases attach installer/source archives.
- Code-split admin UI, paginated queries, indexed SQLite, and optimistic-free
  mutations that refresh from the server without destroying filters or drafts.

## Quick start

Requirements: **Rust (stable)** and **Node.js 22.13+** (for building the frontend).

```bash
npm install
npm run build
cargo build --release --manifest-path backend/Cargo.toml
cp .env.example .env
./backend/target/release/nimbus serve
# http://127.0.0.1:3000
```

For frontend development with HMR, run the Rust backend in one terminal and `npm run dev` (port 5173, proxied to port 3000) in another.

No administrator or demo data is created automatically. The setup wizard creates
the owner, stores the site name and canonical URL, and optionally installs
managed Caddy.

## Importing from Zipline

Use `nimbus import-zipline` with a Zipline v4 JSON export and an offline
copy of the files. Back up Nimbus first. See the [migration procedure](docs/OPERATIONS.md#importing-from-zipline)
for dry runs and private handling of temporary passwords.

## Choosing how to serve Nimbus

### Existing reverse proxy

Run Nimbus on port 3000, terminate TLS at Caddy/nginx/Traefik, and set
`PUBLIC_URL` (or the site URL in setup) to the public HTTPS origin.

### Managed Caddy

Select **Managed Caddy** in setup, enter a domain and optional ACME email, and
Nimbus will:

1. Download the pinned Caddy release for this platform.
2. Verify its SHA-512 checksum.
3. Write `data/caddy/Caddyfile`.
4. Start Caddy with automatic HTTPS and reverse-proxy it to Nimbus.
5. Keep process state and logs under `data/`.

Ports 80 and 443 must be available and DNS must point at the server. The provided
systemd unit drops Linux capabilities. Use an external proxy for privileged ports. From
Admin → Server you can install, start, reload, stop, inspect the binary, and read
the Caddy log.

Docker deployments should use an external proxy; the managed updater and Caddy
are host-oriented features.

## Accounts and limits

In **Admin → Users** an administrator can:

- Create accounts with an initial password or generated password.
- Promote/demote administrators (the last active admin is protected).
- Lock, disable, unlock, or delete accounts.
- Set a different storage quota, max upload size, and file count per account.
- Reset passwords and disable all 2FA factors/passkeys.
- Use the per-user file button to filter the library by that owner.

Quotas use `0` for unlimited. A max upload of `0` falls back to the server hard
limit. Limits are enforced for both normal uploads and chunked assemblies.

## Defaults and declutter mode

Every account has upload defaults under **Settings → Defaults**:

- Expiry after upload.
- Maximum views.
- Default folder.

The same page has a **Declutter mode** switch. When enabled:

- The header only shows Library; other sections stay available in the account
  menu.
- The large upload panel is replaced by a compact drop strip.
- Statistics, quick-action pills, advanced filters, and footer detail are hidden.
- Filters remain available behind a single icon.

Preferences are stored server-side and survive reloads and devices.

## Two-factor authentication and passkeys

### TOTP

Settings → Security → **Set up** shows a QR code and secret. Confirm a six-digit
code to enable it. Eight one-time recovery codes are shown exactly once. Login
then asks for a code after the password.

### Passkeys

Settings → Security → **Add passkey** registers a platform or security-key
credential. The login screen shows **Sign in with a passkey** whenever the
instance has registered passkeys. Passkeys require HTTPS or localhost and use the
configured site origin.

Administrators can reset another account's 2FA and passkeys from the user list.
An account can always use a recovery code if the authenticator is unavailable.

## Reports

Members use **Profile → Reports** to paste a file or short-link URL, choose a
reason, and add details. Reports appear in **Admin → Reports** with:

- Reporter, target, reason, and details.
- Status: open, reviewing, resolved, or dismissed.
- A resolution note visible to the reporter.
- A one-click **Delete target** action for files or short links.

Duplicate open reports for the same target are rejected.

## Backups

**Admin → Backups** creates a tarball containing:

```text
manifest.json
nimbus.db
uploads/
thumbnails/
avatars/
```

Server archives can include the instance secret. Use Full scope for Vault files.
Snapshots use SQLite `VACUUM INTO`, then strip login sessions and challenge rows.
Automatic backups are configurable (enabled, interval, retention), and existing
backups can be downloaded or deleted. Restore is intentionally performed while
Nimbus is stopped; see [operations](docs/OPERATIONS.md).

## Updates

Back up the instance and verify the archive first. For systemd, install a
verified release binary and restart the service. When building from source,
run `npm ci`, `npm run build` and
`cargo build --release --locked --manifest-path backend/Cargo.toml` in order.
The Rust binary embeds the frontend. Keep the previous binary for rollback.
For Docker, rebuild and recreate the container with the existing data volume.
Keep legacy web updates disabled. The Rust distribution omits the Node update
runner.

## Logs

- Console output with timestamp, level, scope, and JSON metadata.
- Daily JSONL files in `data/logs/nimbus-YYYY-MM-DD.log`.
- A 1,500-entry memory ring.
- Live SSE stream.
- Admin viewer with level/text filtering, pause/resume, today's download, and an
  in-memory clear.
- Sensitive structured fields are redacted before they reach log sinks. Avoid
  placing secrets in URLs; request paths are retained for audit and debugging.

Caddy output and access logs are kept separately under `data/logs/`.

## Profile

Every account has one profile area with tabs for:

- **Account** — avatar, username, quota, limits, and password.
- **Statistics** — personal files, views, storage, quota, and seven-day history.
- **Reports** — submit and track reports.
- **API** — tokens, ShareX config, cURL, and chunked-upload snippets.
- **Defaults**, **Security**, and **Folders** — upload defaults, 2FA/passkeys, and
  personal organization.

Passwords must be at least **8 characters**. Profile pictures are resized to a
square 256 px WebP and can be removed at any time.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/upload` | Multipart upload (ShareX compatible) |
| `POST` | `/api/upload/partial` | Chunked upload |
| `GET` | `/api/user/files/incomplete` | In-progress chunked uploads |
| `POST` | `/api/shorten` | Short link creation |
| `GET` | `/api/files` | Library, with admin owner filtering |
| `GET` | `/api/stats` | Storage and seven-day history |
| `POST` | `/api/reports` | Report a file/link/URL |
| `GET` | `/api/admin/*` | Users, reports, backups, logs, Caddy, updates |
| `GET` | `/api/health` | Health and setup state |

All uploads accept API tokens with `Authorization: nmb_...` (bearer optional).
Create and revoke tokens in **Profile → API**; the ShareX and cURL snippets live
there too. See [docs/API.md](docs/API.md) for headers, chunking, response shapes,
auth, and admin endpoints.

## Configuration

Copy `.env.example` to `.env`:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Web/API port |
| `PUBLIC_URL` | inferred | Canonical origin; can also be set in setup |
| `DATA_DIR` | `./data` | SQLite, uploads, backups, logs, Caddy |
| `NIMBUS_MAX_UPLOAD_BYTES` | 100 MiB | Server hard upload ceiling |
| `NIMBUS_STORAGE_QUOTA_BYTES` | 10 GiB | Default per-account quota |
| `NIMBUS_DEFAULT_FILE_LIMIT` | `500` | Default per-account file count |
| `NIMBUS_CHUNK_SIZE_BYTES` | 4 MiB | Initial chunk size; admin setting overrides |
| `NIMBUS_MAX_USERS` | `100` | Default account ceiling |
| `NIMBUS_PUBLIC_UPLOADS` | `false` | Allow anonymous uploads |
| `NIMBUS_SECURE_COOKIES` | `false` | Secure cookies behind HTTPS |
| `NIMBUS_TRUSTED_PROXIES` | loopback only | Comma-separated proxy IPs trusted for `X-Forwarded-For`. Cloudflare's published ranges are always trusted, so a Cloudflare → Nginx Proxy Manager chain still resolves the real client. |
| `NIMBUS_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, or `error` |
| `NIMBUS_CADDY_VERSION` | `2.10.2` | Managed Caddy release |
| `NIMBUS_GIT_REMOTE` | `origin` | Update remote |
| `NIMBUS_GIT_BRANCH` | `main` | Update branch |
| `NIMBUS_UPDATE_RESTART_CMD` | empty | Supervisor restart command |
| `NIMBUS_GITHUB_TOKEN` | empty | Private-repo token for update checks/pulls |
| `NIMBUS_SECRET` | generated | Instance secret persisted in `data/` |

Site-level defaults (max users, default quota/upload/file limits, chunk size,
blocked file types, backups, public uploads, and update toggles) are stored in
SQLite and managed from the admin console.

## Docker

Published multi-arch images are built by GitHub Actions:

```bash
docker pull ghcr.io/deadlaurin/nimbus:latest
```

Tags include `latest`, the full version (`1.4.2`), major.minor (`1.4`),
`main`/`edge` for the current main branch, and commit-tagged images.

```bash
docker build -t nimbus .
docker run -d --name nimbus \
  -p 3000:3000 \
  -v nimbus-data:/data \
  ghcr.io/deadlaurin/nimbus:latest
```

Or build locally:

```bash
docker compose up -d --build
```

Docker updates are a rebuild of the source checkout:

```bash
git pull
docker compose up -d --build
```

The in-app git updater is intentionally disabled inside containers. For managed
Caddy and in-app git updates, run Nimbus on the host with systemd.

### Installer

From a checkout, the installer supports Docker (default) and systemd:

```bash
sudo ./install.sh --mode docker --dir /opt/nimbus
sudo ./install.sh --mode systemd --url https://share.example.com
```

Uninstall either deployment while keeping data:

```bash
sudo ./uninstall.sh --mode docker
sudo ./uninstall.sh --mode systemd
```

Add `--purge` to also remove the install directory and, for Docker, the named
volume. `--purge` is irreversible.

Docker mode requires Docker Engine + Compose v2. Systemd mode installs the
single Rust binary (with embedded frontend), a `nimbus` system user, and
`nimbus.service` — no Node.js runtime is required on the host. Managed Caddy
can be selected in the first-run wizard in both modes.

## Development

```bash
npm run dev                                        # Vite frontend with HMR
npm run build                                      # production frontend bundle
npx tsc --noEmit                                   # frontend type check
cargo test --manifest-path backend/Cargo.toml      # Rust unit tests
cargo build --manifest-path backend/Cargo.toml     # Rust backend binary
NIMBUS_TEST_BIN=backend/target/debug/nimbus npm test  # full E2E suite
```

Stack: Rust (Axum, Tokio, SQLite via `rusqlite`, `webauthn-rs`, `rust-embed`),
React 19, Vite 8, Tailwind CSS v4, TypeScript, and Lucide.

## Versioning and history

- `CHANGELOG.md` documents releases and feature changes.
- Tags and GitHub releases preserve release history on `main`.
- GitHub Actions verifies type checks, Rust clippy/tests, E2E tests, security scans, and Docker builds.
- Tagged releases (`v*`) attach release archives.
- GitHub Dependabot security alerts and automated security updates monitor dependencies for vulnerabilities.

## Security

Before exposing Nimbus:

1. Complete setup and use a strong owner password.
2. Serve over HTTPS and set `NIMBUS_SECURE_COOKIES=true` if TLS is terminated
   outside Nimbus.
3. Leave `NIMBUS_PUBLIC_UPLOADS=false` unless intended.
4. Restrict direct access to the application port to the proxy and loopback.
5. Back up `data/` and keep it outside public web roots.
6. Review administrators, quotas, and reports periodically.

See [SECURITY.md](SECURITY.md) and [operations](docs/OPERATIONS.md).

## License

Nimbus is available under the [MIT License](LICENSE). Third-party dependencies retain their respective licenses.
