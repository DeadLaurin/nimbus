# Security

Nimbus is self-hosted software. Report security issues privately to the
repository owner rather than opening a public issue.

## Deployment baseline

- Complete first-run setup immediately and use a strong owner password.
- Serve over HTTPS. If you use managed Caddy it handles certificates; otherwise
  terminate TLS at your reverse proxy.
- Set `NIMBUS_SECURE_COOKIES=true` when HTTPS is terminated in front of Nimbus.
- Keep `NIMBUS_PUBLIC_UPLOADS=false` unless anonymous uploads are intentional.
- Back up `data/` and keep it outside any public web root.
- Use `NIMBUS_UPDATE_RESTART_CMD` with a process manager rather than relying on
  unsupervised self-restarts.
- Review admin accounts and per-user quotas periodically.

## Sensitive data

`data/` contains the SQLite database, uploaded files, thumbnails, logs, Caddy
state, and backups. Backups intentionally omit login sessions but contain user
records, hashed passwords, hashed API tokens, and all files. Treat them as
sensitive.
