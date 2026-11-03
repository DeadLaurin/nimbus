# Changelog

All notable changes to Nimbus are documented here. Versions follow
[Semantic Versioning](https://semver.org/).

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
