# Nimbus API

Nimbus exposes a ShareX-friendly HTTP API modelled on Zipline's upload surface,
plus authenticated account, reporting, and administration endpoints.

Base URL in development: `http://localhost:3000`. Production uses your configured
site origin.

## Setup

The first run exposes only setup and health endpoints until an owner exists.

```http
GET /api/setup/status
GET /api/bootstrap
```

Create the owner:

```http
POST /api/setup
Content-Type: application/json

{
  "username": "owner",
  "password": "at-least-8-characters",
  "displayName": "Owner",
  "email": "owner@example.com",
  "siteName": "Nimbus",
  "siteUrl": "https://share.example.com",
  "caddyMode": "none"
}
```

`caddyMode` is `none`, `external`, or `managed`. For `managed`, also send
`caddyDomain` and optional `caddyEmail`. A successful request creates the admin,
sets the session cookie, and returns the owner. Setup can only run when there are
zero users.

## Authentication

Send either:

1. `Authorization: nmb_...` with a token from **API & clients**, or
2. the `nimbus_session` cookie from login.

```http
POST /api/auth/login
Content-Type: application/json

{"username":"owner","password":"..."}
```

If TOTP is enabled, the response is:

```json
{"requires2fa":true,"challengeId":"...","username":"owner","expiresInSeconds":300}
```

Complete it:

```http
POST /api/auth/2fa/verify
Content-Type: application/json

{"challengeId":"...","code":"123456"}
```

Or use a one-time recovery code:

```json
{"challengeId":"...","recoveryCode":"ABCD-EF01-2345-6789"}
```

Other session endpoints:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/auth/me` | Current user + preferences |
| `POST` | `/api/profile/avatar` | Multipart `avatar` image, 5 MB max |
| `DELETE` | `/api/profile/avatar` | Remove profile picture |
| `GET` | `/api/avatars/:userId` | Public processed avatar (cache-busted) |
| `POST` | `/api/auth/logout` | Delete session |
| `POST` | `/api/auth/password` | Change password, requires current password |
| `GET` | `/api/auth/security` | 2FA/passkey status |
| `POST` | `/api/auth/2fa/setup` | Generate secret and QR data URL |
| `POST` | `/api/auth/2fa/enable` | Confirm code, return recovery codes |
| `POST` | `/api/auth/2fa/disable` | Password + current code |
| `GET` | `/api/auth/passkeys` | List passkeys |
| `POST` | `/api/auth/passkeys/options` | Registration options (session required) |
| `POST` | `/api/auth/passkeys/verify` | Verify registration response |
| `DELETE` | `/api/auth/passkeys/:id` | Remove a passkey |
| `POST` | `/api/auth/passkeys/authenticate/options` | Username-less login options |
| `POST` | `/api/auth/passkeys/authenticate/verify` | WebAuthn assertion, creates session |

Locked or disabled accounts cannot authenticate with sessions or API tokens.

## Uploads

```http
POST /api/upload
Authorization: nmb_...
Content-Type: multipart/form-data

file: <binary>
```

Up to 20 repeated `file` fields are accepted. Limits are checked against the
authenticated account: storage quota, maximum upload size, and file count.

### Upload headers

| Header | Value |
| --- | --- |
| `x-zipline-deletes-at` | `1h`, `7d`, `30m`, or `date=2026-12-01T00:00:00Z` |
| `x-zipline-max-views` | Integer, `0` unlimited |
| `x-zipline-password` | Password gate for the file |
| `x-zipline-folder` | Owned folder ID |
| `x-zipline-format` | `random`, `date`, `uuid`, `name`, `gfycat` |
| `x-zipline-filename` | Explicit output filename |
| `x-zipline-file-extension` | Override extension |
| `x-zipline-original-name` | Preserve original download name |
| `x-nimbus-strip-metadata` | `false` preserves EXIF/GPS; default strips |
| `x-zipline-domain` | Override returned origin |
| `x-zipline-extensionless` | Return an extensionless URL |
| `x-zipline-no-json` | Newline-separated URLs |
| `x-nimbus-share-mode` | `preview` returns `/p/` links, `raw` returns `/u/` links (plain-text responses) |

### Response

```json
{
  "files": [
    {
      "id": "h4akyzUCzUbb_A",
      "name": "ecc7cfbb7e66.png",
      "originalName": "screenshot.png",
      "ext": "png",
      "mime": "image/png",
      "type": "image/png",
      "size": 45895,
      "width": 1200,
      "height": 760,
      "kind": "image",
      "url": "https://nimbus.example/u/ecc7cfbb7e66.png",
      "path": "/u/ecc7cfbb7e66.png",
      "thumbnailUrl": "https://nimbus.example/t/ecc7cfbb7e66.png",
      "createdAt": "2026-11-03T16:40:48.668Z",
      "expiresAt": null,
      "maxViews": 0,
      "views": 0,
      "protected": false,
      "removedGps": false,
      "ownerId": "usr_...",
      "ownerName": "owner",
      "folderId": null,
      "folderName": null
    }
  ],
  "urls": ["https://nimbus.example/u/ecc7cfbb7e66.png"],
  "expiresAt": null,
  "deletesAt": null,
  "removed_gps": false,
  "partialSuccess": false
}
```

ShareX uses `{json:files[0].url}` and `{json:files[0].thumbnailUrl}`.

With `x-zipline-no-json: true`, the body is one URL per line. The link shape
follows the account's upload default (**Settings → Upload defaults → Link
format**); send `x-nimbus-share-mode: preview` or `raw` to override it per
request. This is the simplest option for Shortcuts, curl, and other clients that
only need one URL back:

```bash
curl -H "Authorization: nmb_..." \
     -H "x-zipline-no-json: true" \
     -H "x-nimbus-share-mode: preview" \
     -F "file=@shot.png" https://nimbus.example/api/upload
# → https://nimbus.example/p/shot.png
```

### Limits

- Storage quota is returned as `quotaBytes`; `0` means unlimited.
- Max upload `0` means the server hard ceiling.
- File limit `0` means unlimited.
- Exceeding any limit returns `413` with a readable error.

## Chunked uploads

Send chunks sequentially, waiting for each response. Each request has one
multipart field named `file`.

First chunk:

```http
POST /api/upload/partial
Authorization: nmb_...
Content-Range: bytes 0-4194303/10485760
x-zipline-p-content-length: 10485760
x-zipline-p-content-type: video/mp4
x-zipline-p-filename: clip.mp4
x-zipline-p-lastchunk: false
```

Non-final response:

```json
{
  "files": [],
  "partialSuccess": true,
  "partialToken": "pc_...",
  "received": 4194304,
  "total": 10485760
}
```

Next chunk:

```http
POST /api/upload/partial
Authorization: nmb_...
Content-Range: bytes 4194304-10485759/10485760
x-zipline-p-content-length: 10485760
x-zipline-p-content-type: video/mp4
x-zipline-p-filename: clip.mp4
x-zipline-p-lastchunk: true
x-zipline-p-token: pc_...
```

Rules:

- Use the latest token from every non-final response. Tokens are single-use.
- First chunk starts at `0`; each next chunk starts at the previous `received`.
- Chunk body must match `end - start + 1`.
- Total must stay constant and within the account upload limit.
- Sessions expire after 30 days and are stored server-side; they survive a process restart until expiry or revocation.
- Parallel chunks receive `409`; expired/reused tokens receive `410`.
- `GET /api/user/files/incomplete` lists active sessions.

### Cloudflare and other request-size limits

Cloudflare rejects request bodies over 100 MB on Free/Pro/Business plans (200 MB
on Enterprise) before they reach Nimbus. Chunked uploads sidestep that because
every request is only one chunk: the default 4 MiB, and 64 MiB maximum, both fit
every plan. The web UI switches to this endpoint automatically once a file is
larger than the configured chunk size.

Any other client — a script, an iOS/macOS Shortcut, or ShareX — must also send
chunks. `scripts/nimbus-upload.sh` does this with `curl` only and can be called
from a macOS Shortcut's *Run Shell Script* action:

```bash
NIMBUS_TOKEN=nmb_... ./scripts/nimbus-upload.sh https://upload.example.com video.mov
```

It prints one URL per file. `NIMBUS_CHUNK_SIZE` (bytes, default 4 MiB) and
`NIMBUS_FOLDER` / `NIMBUS_EXPIRES` headers are supported. Read the effective
chunk size from `GET /api/config` (`chunkSize`) so a client follows the admin
setting. A single-request upload cannot be salvaged above Cloudflare's limit:
the request never reaches the origin, so the client has to chunk.

### Preview customization

Each file can carry an optional, per-file "share page" look: a border around the
media, page-level styling, and a description. Everything is off by default and
editable at any time, existing uploads included.

`PATCH /api/files/:id`:

```json
{
  "frame": {
    "mode": "css",
    "css": "border: 4px solid #e9a24b; border-radius: 16px; padding: 10px;",
    "slice": 22,
    "width": 18,
    "pageCss": "--bg:#f2eee5;--fg:#1b1916;background:var(--bg);color:var(--fg);",
    "caption": "Shot on the roof at 6am."
  }
}
```

- `mode`: `none`, `css`, or `image` — the border around the media.
- `css`: CSS **declarations only** (no selectors, braces, `@` rules, or `<`/`>`),
  applied to the preview `<figure>`. Up to 2000 characters.
- `image`: upload artwork first with `POST /api/files/:id/frame` (PNG, WebP, or
  JPEG up to 8 MB). It is stored as WebP with transparency and used via CSS
  `border-image`, so corners keep their shape at any size.
- `slice` (1–50 %) and `width` (1–200 px) control the border-image slicing and
  thickness.
- `pageCss`: CSS declarations applied to `<body>` of the preview page — page
  background, foreground, typography, and the theme variables `--bg`, `--fg`,
  `--muted`, `--card`, `--line`, `--primary`. Up to 1200 characters.
- `caption`: plain-text description (up to 500 characters), HTML-escaped and
  rendered under the media with newlines preserved.

Serialized files include `frame: null` when nothing is customized, otherwise
`{ mode, css, slice, width, imageUrl, pageCss, caption }` where `mode` can be
`null` if only the page style or description is set. Border artwork is served
publicly next to its file at `/fr/:name` so shared preview links render it
without a session.

## Files

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/files` | Members see own; admins see all |
| `GET` | `/f/:id` | Public folder gallery when published |
| `GET` | `/api/files/:id` | Owner or admin only |
| `GET` | `/p/:name` | Embedded preview page (redirects raw when disabled) |
| `PATCH` | `/api/files/:id` | Edit name, password, expiry, max views, folder |
| `POST` | `/api/files/:id/frame` | Upload or replace a border image (multipart `file`) |
| `DELETE` | `/api/files/:id/frame` | Remove the frame and its border image |
| `DELETE` | `/api/files/:id` | Owner or admin only |
| `GET` | `/api/stats` | Personal stats; admins can request `?scope=all` |
| `GET` | `/api/config` | Effective user limits, chunk size, and preferences |
| `GET` | `/api/quota` | Current usage vs quota |

File responses include `url`/`rawUrl` (`/u/:name`), `previewUrl` (`/p/:name`),
and `shareUrl` (preview when enabled, otherwise raw). The admin setting
`preview_pages` can disable embedded pages globally.

`GET /api/files` query: `q`, `kind` (`image|video|audio|file`), `folder`,
`owner` (`all|me|<userId>`, admins only), `sort`
(`newest|oldest|largest|views|name`), `page`, `limit` (max 60).

Edit sharing settings as the owner or an administrator:

```http
PATCH /api/files/abc123
Content-Type: application/json

{
  "originalName": "renamed.png",
  "password": "new-password",
  "maxViews": 25,
  "deletesAt": "7d",
  "folderId": null
}
```

Send `"password": ""` to remove password protection, `"expiresAt": null` to
remove expiry, or `"maxViews": 0` for unlimited. Upload IP and public-upload
source are returned only to administrators.

Upload headers also accept `x-zipline-format: name|random` for stored filename
mode and `x-nimbus-strip-metadata: false` to preserve EXIF/GPS metadata. Metadata
is stripped by default.

## Folders

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/folders` | List owned folders with counts and visibility |
| `POST` | `/api/folders` | Create a private folder `{name,color}` |
| `PATCH` | `/api/folders/:id` | Update `{isPublic, publicUpload, uploadMaxFiles, uploadClosesAt, rotateUploadToken}` |
| `DELETE` | `/api/folders/:id` | Delete folder; files move to Unfiled |
| `GET` | `/f/:id` | Public folder gallery when published |
| `GET` | `/api/public/folders/:token` | Public drop-link details and remaining limits |
| `POST` | `/api/public/folders/:token/upload` | Upload one or more files (`file`) without an account |
| `GET` | `/d/:token` | Browser UI for a public upload folder |

Public folders expose only non-expired file metadata and preview links. They
return `404` when private, `503` during lockdown, and respect the global
`preview_pages` setting.

### Public upload folders

A folder is a drop folder only when `publicUpload` is enabled; the API then returns
`uploadUrl` (`/d/<token>`) and `uploadOpen`. The link can be disabled at any time,
rotated with `rotateUploadToken: true`, capped with `uploadMaxFiles` (0 =
unlimited), and scheduled to close with `uploadClosesAt` (ISO date or `null`).
Uploads count toward the folder owner's quota and file limit and appear in their
library.

Administrators control the feature with the site settings
`folder_public_uploads` (boolean master switch),
`folder_public_upload_max_bytes` (0 = the member's per-file limit),
`folder_public_upload_max_files` (0 = unlimited per folder), and
`folder_public_upload_max_days` (0 = unlimited link lifetime). Lockdown mode
disables folder drops along with public uploads.

## Reports

```http
POST /api/reports
Content-Type: application/json

{
  "url": "https://nimbus.example/u/abc.png",
  "reason": "privacy",
  "details": "Why this should be reviewed"
}
```

Reasons: `abuse`, `copyright`, `malware`, `privacy`, `spam`, `other`.

You can pass `fileId` or `shortCode` instead of `url`. Duplicate open reports for
the same target return `409`. `GET /api/reports` returns your own reports with
status and the admin's resolution note.

## Short links

```http
POST /api/shorten
Authorization: nmb_...
Content-Type: application/json

{"url":"https://example.com/a/long/path"}
```

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/short-links` | Create with `url`, optional `title`, `code`, `expiresAt`, `maxClicks` |
| `GET` | `/api/short-links` | List links (admin can list all) |
| `PATCH` | `/api/short-links/:id` | Edit or lock/unlock/enable/disable |
| `DELETE` | `/api/short-links/:id` | Delete a link |

Returns `{link:{...},url,shortUrl,code}`. Links support `title`, custom `code`,
`expiresAt`, `maxClicks`, `active`, and `locked`. Locked links reject edits until
unlocked; disabled, expired, or click-limited links return `410`. `GET /s/:code`
redirects and increments clicks. `GET /api/short-links` returns own links for
members and all links for admins.

`GET /api/status` is public and returns uptime, version, database latency, storage
capacity, active user/file counts, Caddy mode, and last backup time without
secrets.

## Administration

All `/api/admin/*` routes require an administrator browser session. API tokens are
rejected for administrator actions.

### Users

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/admin/overview` | Totals, recent accounts, recent files |
| `GET` | `/api/admin/stats?range=7d|30d|90d|365d|all` | Server-wide totals, charts, per-user totals, bandwidth, top files |
| `GET` | `/api/admin/users` | List/search/filter by role/status |
| `POST` | `/api/admin/users` | Create account |
| `GET` | `/api/admin/users/:id` | Account + recent files |
| `PATCH` | `/api/admin/users/:id` | Role, status, limits, forced password change |
| `POST` | `/api/admin/users/:id/password` | Reset password, returns generated password if omitted |
| `POST` | `/api/admin/users/:id/security/reset` | Disable 2FA, remove passkeys, revoke sessions and API tokens |
| `DELETE` | `/api/admin/users/:id` | Delete account; body `{"confirmUsername":"alice"}` |

The last active administrator cannot be demoted, locked, disabled, or deleted.
Admins cannot lock/delete themselves.

Create example:

```json
{
  "username":"alice",
  "email":"alice@example.com",
  "password":"optional-min-8",
  "role":"user",
  "quotaBytes":1073741824,
  "maxUploadBytes":104857600,
  "fileLimit":500
}
```

### Invites, audit, and public access

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/admin/invites` | List invite links |
| `POST` | `/api/admin/invites` | Create `{maxUses,expiresInHours,note}` |
| `DELETE` | `/api/admin/invites/:id` | Revoke an invite |
| `GET` | `/api/invites/:code` | Public invite validation |
| `POST` | `/api/invites/:code/register` | Self-register and create a session |
| `GET` | `/api/admin/audit` | Filterable mutating-action audit trail |

Public uploads are controlled in site settings (`public_uploads`) with separate
`public_max_upload_bytes`, `public_quota_bytes`, and `public_file_limit` limits.
`lockdown` blocks non-admin authentication, public registration/upload, and
public file/short-link delivery. `invites_enabled` toggles self-registration.

### Folders

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/folders` | List owned folders with counts and visibility |
| `POST` | `/api/folders` | Create a private folder `{name,color}` |
| `PATCH` | `/api/folders/:id` | Update `{isPublic, publicUpload, uploadMaxFiles, uploadClosesAt, rotateUploadToken}` |
| `DELETE` | `/api/folders/:id` | Delete folder; files move to Unfiled |
| `GET` | `/f/:id` | Public folder gallery when published |
| `GET` | `/api/public/folders/:token` | Public drop-link details and remaining limits |
| `POST` | `/api/public/folders/:token/upload` | Upload one or more files (`file`) without an account |
| `GET` | `/d/:token` | Browser UI for a public upload folder |

Public folders expose only non-expired file metadata and preview links. They
return `404` when private, `503` during lockdown, and respect the global
`preview_pages` setting.

## Reports

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/admin/reports?status=open` | Review queue |
| `PATCH` | `/api/admin/reports/:id` | `{status,resolutionNote}` |
| `POST` | `/api/admin/reports/:id/delete-target` | Delete reported file/link |

## IP bans

All `/api/admin/ip-bans` routes require an administrator browser session.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/admin/ip-bans` | List active and expired bans (`includeRevoked=1` also shows revoked) |
| `POST` | `/api/admin/ip-bans` | Ban an address; body `{target, reason?, expiresInHours?}` or `{expiresAt}` |
| `DELETE` | `/api/admin/ip-bans/:id` | Revoke a ban |

`target` accepts IPv4, IPv6, or CIDR notation (for example `203.0.113.9` or
`198.51.100.0/24`). `expiresInHours: 0` means permanent. Loopback addresses and
the address that submits the ban are rejected. Bans apply to every request,
including administrator sessions, API routes, and public file links.

## Quarantine

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/admin/quarantine` | Held files with owner, reason, and dates; supports `q` |
| `POST` | `/api/admin/files/:id/quarantine` | Hold a file; body `{reason}` (optional, max 500 chars) |
| `DELETE` | `/api/admin/files/:id/quarantine` | Release a held file |

Quarantined files disappear from the owner's library, `GET /api/files/:id`, raw
(`/u/...`) and thumbnail (`/t/...`) links, preview pages (`/p/...`), and public
folder galleries. Administrators can still inspect and download them, and can
filter the admin library with `GET /api/files?quarantine=only` (or `hide`).

### Site settings

`GET /api/admin/settings` and `PATCH /api/admin/settings` manage site name, site
URL, max users, default account limits, public uploads and their limits, public
folder drop limits (`folder_public_uploads`, `folder_public_upload_max_bytes`,
`folder_public_upload_max_files`, `folder_public_upload_max_days`), invites,
preview pages, lockdown mode, `chunk_size_bytes` (1–64 MiB),
`blocked_file_types` (extensions and MIME patterns), backups, and update toggles.
Experimental seasonal effects are controlled with `snowfall` +
`snowfall_intensity` (5–800%), `dune` + `dune_intensity` (5–800%), and
`fireworks` (boolean). They are off by default, apply to the dashboard and
public preview/folder pages, and honour `prefers-reduced-motion` with a still
scene. Secrets are not returned.

Per-user upload preferences include `default_link_mode` (`raw|preview`),
`copy_after_upload`, `compress_images` (`off|balanced|small`), `filename_mode`
(`random|original`), and `strip_metadata`.

### Backups

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/admin/backups` | List + settings |
| `POST` | `/api/admin/backups` | Create full-server snapshot |
| `POST` | `/api/admin/backups/user/:id` | Create a single-user snapshot |
| `GET` | `/api/admin/backups/:name/download` | Download tarball |
| `DELETE` | `/api/admin/backups/:name` | Delete snapshot |
| `POST` | `/api/admin/backups/prune` | Apply retention now |

Snapshots contain `manifest.json`, `nimbus.db`, `uploads/`, `thumbnails/`, and
`avatars/`. User snapshots contain only that account's rows and assets. Sessions
and pending auth challenges are removed.

### Managed Caddy

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/admin/caddy` | Binary/process/config status |
| `POST` | `/api/admin/caddy/install` | Download and verify binary |
| `POST` | `/api/admin/caddy/configure` | `{domain,email,enabled}` |
| `POST` | `/api/admin/caddy/start` | Start/reload managed Caddy |
| `POST` | `/api/admin/caddy/stop` | Stop and disable |
| `GET` | `/api/admin/caddy/logs?lines=200` | Process log tail |

Downloads are pinned to `NIMBUS_CADDY_VERSION` and checked against the release
SHA-512 checksums file. This verifies transport integrity, not a separate release
signature.

### Updates

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/admin/update` | Current commit/branch/job |
| `POST` | `/api/admin/update/check` | `git fetch` and compare |
| `POST` | `/api/admin/update/apply` | Backup, pull, install, build, restart |
| `GET` | `/api/admin/update/job` | Job state and recent build log |

Web updates require a clean git checkout, an enabled setting, and non-container
deployment. `NIMBUS_UPDATE_RESTART_CMD` is recommended.

### Logs

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/admin/logs` | Recent in-memory entries (`level`, `q`, `limit`) |
| `GET` | `/api/admin/logs/stream` | SSE live tail |
| `GET` | `/api/admin/logs/download?date=YYYY-MM-DD` | Download JSONL |
| `DELETE` | `/api/admin/logs/memory` | Clear only the memory ring |

## File delivery

- `GET /u/:name` — raw original file; counts a view, enforces expiry/password/max views.
- `GET /p/:name` — responsive embedded preview page; redirects to raw when previews are disabled.
- `GET /t/:name` — WebP image thumbnail.
- `POST /u/:name/unlock` — password form for protected files.
- Owners and administrators bypass the password gate while signed in.
- Expired or exhausted files return `410`.
- Safe media types are served inline; other types download as attachments.

## Errors

JSON errors use:

```json
{"error":"readable message"}
```

Common statuses: `400` invalid input, `401` auth, `403` admin required, `404` not
found, `409` conflict/duplicate, `410` expired token/file, `413` quota/limit,
`423` locked account, `429` rate limited.
