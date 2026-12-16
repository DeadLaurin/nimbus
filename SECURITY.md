# Nimbus security

Report suspected vulnerabilities privately to the repository owner. Include the
affected version, impact and a minimal reproduction with synthetic data. Remove
credentials, cookies, file links, private logs and backups from reports.

## Exposing Nimbus

- Complete setup on a trusted network before opening the site to visitors.
  Enable two-factor authentication on administrator accounts and store recovery
  codes separately.
- Set `PUBLIC_URL` to the canonical HTTPS origin and enable
  `NIMBUS_SECURE_COOKIES=true`. Allow connections to the Rust listener only
  from the reverse proxy and local health checks. Set `NIMBUS_TRUSTED_PROXIES`
  to the actual proxy addresses. Forwarded-header trust controls client IP
  attribution independently of network access.
- Keep anonymous uploads disabled unless intended. Review public folders,
  invitation links, quotas, expiry and file limits. Type filters cannot detect
  malware. Keep external media processors patched.
- Use a separate service account and keep the installation read-only at runtime.
  Limit write access to `DATA_DIR`. Restrict access to the environment file,
  which can contain secrets. Enable web updates only for trusted upstream code.
- Treat API tokens as account credentials. Limit Vault keys to the required
  path, permissions and lifetime. Revoke exposed keys promptly.

## Backups and recovery

Server archives can contain the file-backed instance secret, password hashes,
Vault metadata and encrypted file keys. CLI snapshots retain two-factor
material. Protect archives like the original data. Use a separate
`NIMBUS_BACKUP_KEY` with `backup create --scope full --encrypt`, verify the
archive and rehearse a restore in an isolated directory. Preserve any
environment-supplied `NIMBUS_SECRET` separately. Changing it without rewrapping
encrypted data can cause permanent data loss.

Single-account backups are administrator recovery material and contain private
account data and credential hashes. Older exports may also contain the instance
secret and metadata from other accounts. Restrict access to existing archives
and regenerate scoped copies before transferring them. If an old archive was
disclosed, review the exposure before rotating credentials or encryption keys.

See [operations](docs/OPERATIONS.md) for recovery procedures.
