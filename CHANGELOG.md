# Changelog

All notable changes to Nimbus are documented here. Versions follow
[Semantic Versioning](https://semver.org/).

## [2.0.0] - 2026-12-24

### Added

- **Experimental site effects**, enabled from Admin → Site settings for every page
  and public share page:
  - **Snowfall** with adjustable intensity, preview-frame accumulation, and a
    snowman clearing the bottom of the page.
  - **Dune** with adjustable sandstorm intensity, twin moons, shifting dunes, a
    Fremen silhouette, and Shai-Hulud crossing the desert.
  - **Fireworks** with launching rockets and multiple burst styles for New
    Year's and other celebrations.
  - Every effect respects `prefers-reduced-motion` with a still scene, and the
    bundled scripts are authorised with per-response CSP nonces.
- **Nimbus 2.0 visual system**: evergreen-black surfaces, cranberry red accent,
  warm cream text, brass and evergreen support tones, matte panels, and a
  quieter icon language.
- **Desktop navigation rail** with contextual upload action and condensed
  account menu; mobile keeps a compact top bar and bottom tab bar.
- **Redesigned sign-in**: a single centered sign-in window on a dark field,
  replacing the marketing split layout.
- **Redesigned setup and upload home**: one form sheet for first-run setup,
  matte upload tray, and a compact quick-access ledger.
- `DESIGN.md` documenting colour tokens, typography, spacing, components, and
  usage guardrails.

### Changed

- Public preview pages, folder pages, access-denied pages, favicons, and browser
  theme colours now share the Nimbus 2.0 design tokens and palette.
- Buttons are solid cranberry red with dark ink text, and focus rings, badges,
  inputs, and borders use the same neutral ramp.
- Headlines and short labels use sentence case and lighter weights; tracked
  uppercase micro-labels were removed.
- `README.md` rewritten with current screenshots, architecture overview,
  deployment paths, and documentation links.
- Version bumped to `2.0.0`.

## [1.8.0] - 2026-11-25

### Added

- `x-nimbus-share-mode: preview|raw` upload header. Plain-text
  (`x-zipline-no-json`) responses now follow the account's link preference by
  default and can be forced to `/p/` or `/u/` links per request, so Shortcuts and
  other simple clients can copy the preview URL without parsing JSON.

### Changed

- `x-zipline-no-json` answers now respect the **Link format** upload default
  (raw stays the default when the preference is untouched).

## [1.7.3] - 2026-11-21

### Fixed

- **Preview links reflect edits immediately.** When a file has a customized
  preview, its `previewUrl` now carries a short `?f=...` token derived from the
  border/page/description settings. Editing the design produces a new URL, so it
  bypasses any stale proxy or CDN cache entry automatically. Files without
  customization keep their plain `/p/:name` link.

## [1.7.2] - 2026-11-21

### Fixed

- **Preview edits now show up immediately** behind Cloudflare. Zones with a
  "Cache Everything" rule ignore origin `Cache-Control`, so preview and folder
  pages could be served from the edge for minutes after a frame, description, or
  page-style change. Those pages now send `Cloudflare-CDN-Cache-Control` /
  `CDN-Cache-Control: no-store`, which the edge honours.

## [1.7.1] - 2026-11-21

### Fixed

- **Cloudflare email obfuscation** no longer mangles preview pages: a file named
  `CleanShot ...@2x.png` (or a description containing `@`) used to render as
  `[email protected]` because Cloudflare rewrites address-like text and its
  decoder script is blocked by the preview page CSP. Public preview and folder
  pages now opt out with `<!--email_off-->` **and** encode `@` in rendered text, so
  the original characters survive regardless of zone settings.
- Preview customization (border, page style, description) now updates in the
  editor itself via a live preview panel, instead of only being visible after
  saving and reopening the preview.

### Changed

- The file editor is no longer one cramped column. It is a two-column dialog with
  separated **File**, **Access & sharing**, and **Preview page** sections, a
  reset action, and a sticky **Live preview** pane that mirrors the border, page
  styling, and description as you type (invalid CSS is flagged and not applied).

## [1.7.0] - 2026-11-15

### Added

- **Customizable preview pages**, not just borders. Alongside the frame, a file can
  now set a **description** (plain text, shown under the media) and **page
  styling** with CSS declarations applied to the preview page body — background,
  text colour, and the `--bg`/`--fg`/`--muted`/`--card`/`--line` theme variables.
- Built-in page presets (**Light**, **Paper**, **Midnight**, **Sunset**) next to
  the existing border presets, so a preview can change mood without writing CSS.
- Page styling and descriptions are also exposed through the API (`pageCss`,
  `caption` inside the `frame` payload) and included in the serialized file.

### Changed

- The preview page renders the description below images, video, audio, documents,
  and PDFs; PDF pages keep their embedded viewer and gain the same page styling.

## [1.6.0] - 2026-11-15

### Added

- **Optional preview frames**, ShareX-style, for any file with a visual preview.
  A file can use a short block of custom CSS declarations (border, radius,
  padding, background, shadow, and so on) or an uploaded PNG/WebP border image
  that is applied with CSS `border-image`, so corners keep their shape at any
  size. Frames render on the public preview page and in the file details dialog,
  are off by default, and can be changed or removed for existing uploads.
- `POST /api/files/:id/frame` and `DELETE /api/files/:id/frame` for border
  artwork, plus an acceptance-vs-replace flow in the file editor with presets
  (Thin, Card, Polaroid, Glow).
- Border artwork is included in full and per-user backups.

### Security

- Custom frame CSS is validated as declarations only: selectors, braces,
  at-rules, `<`/`>`, `expression()`, and `javascript:` values are rejected, the
  preview page CSP still blocks external images, and in-app rendering uses a
  scoped, contained wrapper.

## [1.5.1] - 2026-11-15

### Fixed

- **Client IPs behind a proxy chain** now resolve to the real visitor. Trusted-proxy
  matching accepts IPv4-mapped IPv6 socket addresses (the previous `::ffff:` form
  never matched, so uploads recorded the Nginx Proxy Manager address), and
  Cloudflare's published edge ranges are trusted so a
  `client → Cloudflare → proxy` chain stops at the client. Uploaded IPs, audit
  rows, rate limits, and IP bans all use the corrected address. Spoofed
  `X-Forwarded-For` values from untrusted hops are still ignored.

### Added

- `scripts/nimbus-upload.sh`, a curl-only chunked uploader for clients that need
  to work through Cloudflare's 100 MB request limit — usable from a macOS
  Shortcut's *Run Shell Script* action, ShareX scripts, or cron.
- API and operations docs covering Cloudflare request limits, chunked uploads,
  and reverse-proxy trust (`NIMBUS_TRUSTED_PROXIES`).

## [1.5.0] - 2026-11-15

### Added

- **Video poster frames**: uploads now capture a frame about one second into the
  clip and show it in the gallery, list view, file details (as the video poster),
  public folder galleries, and link previews (`og:image`).
- **PDF first-page previews**: the first page is rendered, margins trimmed, and
  cached as a WebP thumbnail so PDFs no longer appear as a generic document icon
  in the library.
- `scripts/backfill-thumbnails.mjs` generates previews for files uploaded or
  imported before this release, with `--dry-run`, `--limit`, `--force`, and
  `--kind video|pdf` options.

### Changed

- The container image bundles `ffmpeg` and `ghostscript`; systemd installs can add
  them from the distribution. Missing tools degrade to the existing icon
  fallback instead of failing an upload.

## [1.4.2] - 2026-11-04

### Changed

- GitHub Actions now create a GitHub release automatically whenever the
  `package.json` version changes on `main`, and every release publishes Docker
  images to GHCR (`:latest`, version, and major.minor tags). Pushes to `main`
  also publish `:main`, `:edge`, and commit-tagged images for continuous builds.

## [1.4.1] - 2026-11-04

### Added

- A **Ban** button on each audit-trail row with an IP address, so an offending
  address can be banned directly from the audit tab. Loopback rows stay hidden
  from the action, and the IP bans tab remains available for manual management.

## [1.4.0] - 2026-11-04

### Changed

- IP bans are now **system-wide**: they apply to every request, including
  administrator sessions, not just non-admin traffic. The address submitting a
  ban and loopback addresses are rejected so the owner cannot accidentally lock
  themselves out from the current request.

### Added

- `robots.txt`, `ai.txt`, and `agents.txt` now disallow crawling, scraping, and AI
  training. Every response also carries `X-Robots-Tag: noindex, nofollow,
  noarchive, nosnippet`, and the app plus server-rendered pages include
  `noindex` metadata.

## [1.3.0] - 2026-11-04

### Added

- **IP bans** in the admin console: ban IPv4 addresses, IPv6 addresses, and CIDR
  ranges with an optional reason and duration (permanent, hour, day, week, or
  month), review active/expired bans, and revoke them. The overview shows the
  active ban count, and blocked requests are recorded in the security log.

### Security

- Banned addresses are blocked on every route, including API and public file
  links. Loopback addresses cannot be banned, and authenticated administrators
  bypass the ban list so a mistaken ban cannot lock the owner out.

## [1.2.1] - 2026-11-04

### Added

- A Nimbus-styled embedded PDF viewer on public preview pages (`/p/...`) with a
  PDF badge, file metadata, open/download actions, and a full-height framed
  viewer. The file-detail modal in the app now uses the same framed PDF layout.

### Fixed

- The Nimbus logo and site name in public preview, folder-gallery, and
  password-gate headers now link back to the instance home page.

## [1.2.0] - 2026-11-04

### Added

- **Public upload folders**: members can turn any folder into a drop folder with a
  shareable capability link (`/d/<token>`). Anyone with the link can upload files
  without an account; uploads are stored under the folder owner and count against
  their quota. Each link can have a file limit and an automatic closing time, and
  can be rotated or revoked at any moment.
- Administrators can disable folder drops globally, cap the per-file size, cap the
  number of files per folder, and cap how long an upload link may stay open. A
  public folder gallery now shows an upload button while its drop link is open.

### Security

- Drop uploads go through the same blocked-type checks, metadata stripping,
  quarantine rules, and owner quota limits as regular uploads. Folder tokens are
  random, revocable, and never expose the folder owner's session.

## [1.1.0] - 2026-11-04

### Added

- **File quarantine**: administrators can flag a sketchy upload for review from its
  details panel. Quarantined files are hidden from their owner, public file and
  preview links, folder galleries, and ordinary library queries until an
  administrator releases or deletes them. A new admin **Quarantine** tab lists the
  held files with the review reason, owner, and release/delete actions, and the
  overview shows the current quarantine count.

### Fixed

- Accounts with a pending password change (for example, users created by the
  Zipline import script or reset by an administrator) saw an empty library because
  every API request was rejected with HTTP 428. The SPA now shows a dedicated,
  blocking password-change screen and loads the account's files as soon as the new
  password is saved.

## [1.0.2] - 2026-11-04

### Fixed

- Real client IPs behind a reverse proxy on another host: the trusted proxy list
  was hardcoded to loopback, so uploads, audit entries, and rate limits recorded
  the proxy address instead of the visitor. Additional proxies (nginx, Caddy,
  Nginx Proxy Manager, ...) are now listed in `NIMBUS_TRUSTED_PROXIES`.

## [1.0.1] - 2026-11-03

### Removed

- Removed the persistent “Everything lives in your data directory” banner from
  profile settings to reduce visual clutter.

## [1.0.0] - 2026-11-03

### Added

- Admin statistics range selector: 7 days, 30 days, 90 days, one year, or all
  time, with adaptive buckets so long ranges stay readable.
- Clickable most-viewed files on the admin Statistics tab open the file's gallery
  context and detail statistics.
- Full short-link management: custom codes, titles, expiry, click limits, active
  state, locking, editing, unlocking, and deletion.
- Public Nimbus status page at `/#/status` with live API/database/storage/proxy
  health, uptime, versions, capacity, backup age, and 15-second refresh.
- Zipline migration documentation and a portable checkout-relative importer.
- Mobile polish: 16px form controls to prevent iOS focus zoom, no horizontal
  drift, touch-action cleanup, reduced-motion support, and safer bottom navigation
  spacing.

### Changed

- Footer status link now opens the in-app health page instead of raw JSON.
- Statistics charts remain line/area graphs and now support long-range buckets.
- Public status endpoint exposes no account, file, or credential data.

### Security

- `sharp` 0.35.5 with clean production/full dependency audits.
- Hardened auth, 2FA limits, session-only security enrollment, token/passkey
  revocation, forced-password enforcement, Caddy/git validation, update env
  isolation, backup secret redaction, upload cleanup/quota accounting, cache/view
  limits, image decode limits, private permissions, CSP/HSTS, and audited downloads.

## [0.6.0] - 2026-11-03

### Added

- Folder privacy controls: folders are private by default and can be published
  as a public Nimbus gallery at `/f/:id`, then unpublished at any time.
- Admin-configurable upload blacklist for extensions and MIME types (for example
  `exe, bat, application/x-msdownload` or `image/*`). Existing files are not
  affected; blocked uploads receive `415`.
- Line/area trend graphs for personal and server statistics instead of bar charts.

### Changed

- Folder settings now show publication state, a public switch, and a copyable
  public folder link.
- Admin settings expose the blocked file types next to the chunk-size control.
- Public folder pages use the same Nimbus logo, Geist typography, and theme tokens
  as preview pages.

### Security

- Upgraded `sharp` to 0.35.5, removing the production dependency advisories; both
  production and full `npm audit` are clean.
- Added per-user 2FA verification throttling and removed the pre-2FA login-counter
  reset.
- Account-security enrollment and token management now require a browser session;
  administrator routes reject API tokens; password/admin resets revoke tokens and
  passkeys.
- Enforced `must_change_password` server-side (case-insensitive API paths).
- Validated Caddy hostnames/emails and stripped application secrets from Caddy's
  environment.
- Validated update remote/branch names, rejected git option injection, and kept
  GitHub credentials out of npm/build subprocess environments.
- Added upload temp-file cleanup, partial-upload quota accounting, image decode
  limits, thumbnail max-view enforcement, and conservative cache headers.
- Transactional first-run setup and invite registration respects `max_users`.
- JSON-only authentication/setup/invite mutations and loopback-only trusted proxy
  handling reduce CSRF and spoofing risk.
- Backup archives omit 2FA secrets/recovery codes/invites; backup and log downloads
  are audited.
- Public folder pages reject non-public folders, expired files, and lockdown mode.
- Upload blacklist checks run for direct, chunked, extension-override, and renamed
  files, including MIME patterns and case-insensitive extensions. The blacklist is
  an administrative guard, not content malware scanning.
- Installers refuse unsafe system paths; the process umask is private by default.

## [0.5.1] - 2026-11-03

### Added

- Admin site setting for the recommended upload chunk size (1–64 MB). It is
  exposed through `/api/bootstrap` and `/api/config`, so browser uploads and API
  clients pick it up immediately. `NIMBUS_CHUNK_SIZE_BYTES` remains the initial
  default for fresh installs and can still seed the setting from the environment.

## [0.5.0] - 2026-11-03

### Added

- Upload defaults now cover the share-link mode (raw or preview), automatic
  copy-after-upload, image compression, stored filename mode, and metadata
  stripping. Raw links, copy enabled, random filenames, no compression, and
  metadata stripping are the defaults.
- Per-user statistics are shown as charts for uploads, views, and volume.
- Server-wide admin statistics include users, files, all-time views, storage,
  logged bandwidth served, seven-day activity charts, per-account totals, and
  most-viewed files.
- Per-user backups alongside full-server backups. User snapshots include their
  database rows, uploads, thumbnails, and avatar.
- Admin library defaults to the administrator's own files, with an explicit
  **All users** switch and owner search/filter.

### Changed

- Preview pages now use Nimbus's actual brand mark, Geist fonts, amber/dark color
  tokens, glass surfaces, and matching buttons.
- `shareUrl` follows the account's raw/preview preference; raw remains the
  default and preview links stay available in file details.
- Statistics series now include daily views and admin bandwidth data.

### Fixed

- Protected-file pages use the same Geist typography and CSP font loading as
  previews.

## [0.4.1] - 2026-11-03

### Fixed

- Profile pictures are now included in backup archives and removed when an
  account is deleted.
- Admin account lists show uploaded profile pictures.
- Documentation now covers avatars, preview pages, compression, metadata controls,
  eight-character passwords, and the complete 0.3.1–0.4.1 subversion sequence.

### Changed

- Version history records 0.4.1 as the final pre-1.0 maintenance release.

## [0.4.0] - 2026-11-03

### Changed

- Consolidated all feature branches back into `main`; only `main` remains as a
  long-lived branch.
- Updated README, API reference, operations guide, changelog, and version history
  for the 0.3.1–0.4.0 subversion sequence.
- Added `docs/VERSIONS.md` to make the path to 1.0 auditable.

### Fixed

- Profile and upload pages now use a consistent eight-character password policy.
- File links consistently expose raw and preview destinations in cards, upload
  results, short links, and the detail dialog.

## [0.3.3] - 2026-11-03

### Added

- Embedded preview pages at `/p/:name` with responsive image/video/audio/document
  presentation, Open Graph metadata, raw-file access, and download controls.
- Upload responses now expose `rawUrl`, `previewUrl`, and `shareUrl`. File details
  offer separate copy actions for the raw and preview links.
- Admin setting **Use embedded file preview pages**. Turning it off makes share
  links and the preview route serve the raw file directly.

### Changed

- Post-upload clipboard copy, file cards, and short-link creation use the preview
  share URL when embedded previews are enabled, with raw access still available.
- Profile navigation now routes API/ShareX actions to the API tab in profile
  settings instead of a standalone navigation item.

## [0.3.2] - 2026-11-03

### Added

- Upload-time filename choice: keep the original filename or generate a random
  one. The API also accepts `x-zipline-format=name`.
- Client-side image compression with balanced and small WebP profiles, showing
  the before/after size in the upload queue.
- Image metadata stripping is now an explicit upload option, controlled with
  `x-nimbus-strip-metadata`; it remains enabled by default and removes EXIF/GPS.

### Changed

- Upload dialog now separates sharing options from storage/image options.
- Original download names remain preserved even when the stored name is random.

## [0.3.1] - 2026-11-03

### Added

- Profile pictures with square WebP processing, upload/remove controls in account
  settings, and avatar rendering in the header.
- Reports, personal statistics, and API/client management now live inside the
  user's profile settings instead of the primary navigation.

### Changed

- Password policy lowered from ten to eight characters across setup, invite
  registration, admin resets, forced changes, and client validation.
- Removed Reports and API from the main navigation; they remain available as
  profile tabs.
- Usage statistics were removed from the account overview and expanded into a
  dedicated Statistics tab with seven-day upload history.

## [0.3.0] - 2026-11-03

### Added

- Editable sharing settings for uploaded files: change or remove passwords, expiry,
  max views, folder, and download/display name.
- Invite links for self-registration, with expiry, max uses, notes, public invite
  validation, revocation, and automatic session creation after signup.
- Admin-controlled public uploads with independent max-upload, storage-quota, and
  file-count limits; uploads are owned by the administrator and tagged as public.
- Full audit trail for mutating actions with actor, IP, status, path, user agent,
  metadata, and timestamp, filterable from the admin console.
- Upload source IP and user agent stored on every file; IP/source metadata is only
  returned to administrators.
- **Lockdown mode**: blocks non-admin sessions and API tokens, non-admin sign-in,
  public uploads, invite registration, and public file/short-link delivery while
  preserving administrator access.
- Automatic clipboard copy of the first share link after upload, plus an upload
  success dialog with per-file copy and open buttons for mobile.
- Personal account usage statistics (files, views, stored bytes, uploads today,
  quota) in Settings; global statistics remain admin-only.
- Separate upload home page and library page with gallery/list views, advanced
  filters, and responsive mobile bottom navigation.
- `uninstall.sh` for both Docker and systemd deployments, with data-preserving
  default behavior and explicit `--purge`.

### Fixed

- Typing in modal inputs no longer loses focus or jumps to the close/remove button
  after every keystroke.
- Non-image uploads no longer trigger noisy image-inspection warnings.
- Web updates now build the production frontend and reconcile successful jobs
  across systemd restarts without leaving stale “in progress” state.

### Changed

- The navigation now exposes a dedicated Upload/Home destination and keeps the
  library focused on browsing files.
- Installer copies for systemd preserve `.git` so web updates stay available.
- Release archives now include the dual-mode uninstaller.

## [0.2.0] - 2026-11-03

### Added

- First-run setup wizard with no demo or seed data. The owner account, site name,
  public URL, and serving mode are created explicitly.
- Multi-user account management: administrator/member roles, account status
  (`active`, `locked`, `disabled`), lock reasons, maximum users, password resets,
  forced password changes, and security-factor resets.
- Per-account storage quotas, maximum upload sizes, and file-count limits with
  enforcement for regular and chunked uploads.
- Administrator-wide file visibility with an owner filter, while members can only
  see their own files and metadata. Admins can open and manage protected files
  owned by anyone.
- Report workflow for files, short links, and arbitrary URLs, including member
  report history, administrator review notes, resolution status, and target
  deletion.
- Per-user upload defaults (expiry, max views, folder) and a **Declutter mode**
  that hides advanced navigation, statistics, filters, and secondary actions.
- TOTP two-factor authentication with QR setup, one-time recovery codes, and
  management from account settings.
- Passkey (WebAuthn) registration and passwordless sign-in for every account.
- Managed Caddy setup: a verified, self-contained Caddy binary download, generated
  Caddyfile, process supervision, automatic boot check, status, and logs.
- Git-backed web updates with update checks, safe working-tree guards, a
  pre-update backup, build logs, restart-command or self-restart support,
  optional automatic updates, and private-repository credentials via
  `NIMBUS_GITHUB_TOKEN`.
- Backup creation, download, deletion, retention, and scheduled rotation of the
  SQLite database, uploads, and thumbnails. Sessions are stripped from snapshots.
- Structured logging with console, daily JSONL file, in-memory ring, and live SSE
  sinks; an admin log viewer with level/text filters, downloads, and redaction.
- GitHub Actions CI (type-check, 17 API tests, production build, Docker build)
  and tag-driven releases with installer/source archives.
- Docker Compose, an interactive Docker/systemd installer, systemd unit,
  Dependabot configuration, API reference, and operations documentation.

### Changed

- Removed the automatic administrator seed and demo-mode login flow.
- Authentication now checks active account status for sessions and API tokens.
- The API returns file ownership, and short links can be listed globally for
  administrators.
- The frontend is code-split for the admin console and retains existing filters
  and drafts during refreshes and mutations.
- Passwords now require at least 10 characters when created or changed.

### Fixed

- Backup and log downloads now work from hidden data paths.
- Extensionless file URLs resolve to stored files.
- Per-user limits are checked before and after chunked assembly.
- Expected signed-out session probes no longer flood warning logs.

## [0.1.0] - 2026-11-03

### Added

- Initial Nimbus prototype: dark glass dashboard, drag-and-drop and clipboard
  uploads, image thumbnails, duration/limits/password options, sequential
  chunked uploads, ShareX-compatible upload API, short links, folders, API keys,
  and local SQLite storage.
