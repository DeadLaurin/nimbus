# Security

Nimbus is self-hosted software. Report security issues privately to the
repository owner rather than opening a public issue.

## Deployment baseline

- Complete first-run setup immediately and use a strong owner password. Expose a
  fresh instance only after setup, or restrict it to a trusted network.
- Serve over HTTPS. If you use managed Caddy it handles certificates; otherwise
  terminate TLS at your reverse proxy.
- Secure cookies are enabled automatically when the configured site URL uses
  HTTPS; `NIMBUS_SECURE_COOKIES=true` remains available as an explicit override.
- Keep `NIMBUS_PUBLIC_UPLOADS=false` unless anonymous uploads are intentional.
- Back up `data/` and keep it outside any public web root.
- Web updates execute the fetched commit and npm lifecycle scripts. Enable them
  only for a repository you control, keep automatic updates off unless required,
  and use a read-only GitHub token. Use `NIMBUS_UPDATE_RESTART_CMD` with a process
  manager rather than relying on unsupervised self-restarts.
- The upload file-type blacklist is an administrative guard, not malware scanning.
  It checks extensions and declared MIME types and can be bypassed by content
  disguised under an allowed extension.
- API tokens are powerful account credentials. Administrator actions and security
  enrollment require a browser session, and credential resets revoke tokens, but
  a leaked token can still access the owner's files until revoked.
- Review admin accounts and per-user quotas periodically.

## Sensitive data

`data/` contains the SQLite database, uploaded files, thumbnails, logs, Caddy
state, and backups. Backups intentionally omit login sessions, 2FA secrets, recovery codes, and active
invite codes, but still contain user records, hashed passwords, hashed API tokens,
and all files. Treat them as sensitive. Restored accounts with 2FA must re-enroll.
