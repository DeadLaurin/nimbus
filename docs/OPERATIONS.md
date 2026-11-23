# Nimbus operations

## First run

Nimbus intentionally starts empty. There is no demo, seed user, or sample data.

1. Start Nimbus.
2. Open the web UI.
3. Create the owner account.
4. Choose **Existing proxy** or **Managed Caddy**.
5. Set the canonical site URL. Passkeys and returned links depend on it.

Managed Caddy downloads a checksum-verified Caddy binary into
`data/caddy/caddy`, writes `data/caddy/Caddyfile`, and supervises the process.
It needs ports 80 and 443 plus DNS that points at the host. On systemd, the
provided unit grants `CAP_NET_BIND_SERVICE` so a non-root service can bind those
ports.

## Accounts and limits

The admin console supports:

- Roles: administrator or member.
- Status: active, locked, or disabled.
- Lock reasons, password resets, forced password changes, and security resets.
- Storage quota, max upload size, and file-count limit.
- Maximum number of accounts (site setting).
- Per-user default upload settings: expiry, max views, folder.

Limits are enforced by the API before files are accepted and again before
chunked uploads are assembled. Quota values of `0` mean unlimited. A max upload
value of `0` falls back to the server hard limit.

## Reports

Any signed-in member can report a file by URL or ID, a short link, or an
arbitrary URL. Duplicate open reports for the same target are rejected. Admins
can mark reports open, reviewing, resolved, or dismissed, add a note visible to
the reporter, and delete a reported file or short link.

## Backups

Admin → Backups can create a compressed snapshot containing:

```
manifest.json
nimbus.db
uploads/
thumbnails/
frames/
avatars/
```

The database snapshot is produced with SQLite `VACUUM INTO` and then stripped of
sessions and pending challenge rows. API tokens are already hashed.

Backups are stored in `data/backups`. Automatic backups are enabled by default,
run at the configured interval, and retain the configured number of snapshots.

### Restore

Restore is manual by design:

```bash
sudo systemctl stop nimbus
cd /opt/nimbus
cp -a data data.before-restore
rm -rf data
mkdir data
tar -xzf /path/to/nimbus-....tar.gz -C data
# Keep instance secrets and the runtime directory structure.
cp data.before-restore/.nimbus-secret data/.nimbus-secret
mkdir -p data/backups data/logs data/caddy data/partials data/tmp
sudo systemctl start nimbus
```

The instance secret is not included in backups. If it is lost, existing unlock
cookies and some encrypted state become invalid; sessions are already omitted.

## Updates

The update feature is intended for git checkouts, not containers. Enable it in
Admin → Site settings, then use Admin → Server.

Requirements:

- Nimbus runs from a git checkout.
- The working tree is clean.
- The service user can `git fetch`, run `npm ci`, and write `dist/`.
- Git has credentials for the private repository. Prefer `NIMBUS_GITHUB_TOKEN`
  (contents read-only is sufficient) so no token is written to `.git/config`.
- A process manager restarts Nimbus after exit.

Recommended `NIMBUS_UPDATE_RESTART_CMD`:

```bash
NIMBUS_UPDATE_RESTART_CMD="sudo systemctl restart nimbus"
```

Without it, the updater sends SIGTERM to the old process, waits for it to exit,
and starts a detached replacement. A supervisor may start the replacement first;
the updater detects a healthy server and does not double-start it.

An automatic mode checks every six hours and installs when the tree is clean and
the branch is behind. A backup is created before every update. In containers the
API refuses web updates; rebuild the image instead.

### systemd

```bash
sudo useradd --system --home /opt/nimbus --shell /usr/sbin/nologin nimbus
sudo chown -R nimbus:nimbus /opt/nimbus
sudo cp deploy/nimbus.service /etc/systemd/system/nimbus.service
sudo systemctl daemon-reload
sudo systemctl enable --now nimbus
```

`/opt/nimbus/.env` is optional; it is loaded automatically by
`scripts/start.mjs`.

## Logs

Nimbus writes structured JSONL to `data/logs/nimbus-YYYY-MM-DD.log` and mirrors
entries to the console and a 1,500-entry memory ring. Admin → Logs can filter,
pause, download, and stream entries over SSE.

Caddy output is in `data/logs/caddy.log` and Caddy access logs are
`data/logs/caddy-access.log`.

## Importing from Zipline

Use `scripts/import-zipline.mjs` for a Zipline v4 export. Stop Nimbus, copy the
Zipline uploads into `data/uploads/`, and run the script with the export JSON:

```bash
node scripts/import-zipline.mjs /path/to/export.json --dry-run
node scripts/import-zipline.mjs /path/to/export.json
```

The utility uses the checkout's `DATA_DIR`, preserves existing admin ownership,
creates migrated users with temporary passwords and forced password changes, and
regenerates thumbnails. Take a backup first and test with `--dry-run`.

Imported accounts first see a blocking password-change screen; their files are
loaded as soon as the temporary password is replaced. The generated passwords are
written to `/tmp/nimbus-import-report.json`, so copy them somewhere safe before
the next import run overwrites that file. Administrators can also reset a password
from **Admin → Users**.

After an import, run `node scripts/backfill-thumbnails.mjs` to create poster
frames for videos and first-page previews for PDFs.

## Media thumbnails

Image thumbnails are generated with the bundled `sharp` library. Videos and PDFs
need two optional host tools:

- `ffmpeg` / `ffprobe` — captures a poster frame about one second into a video
  (falling back to the first frame when the clip is shorter).
- `ghostscript` (`gs`) — renders page one of a PDF, trims the page margins, and
  stores it as WebP.

The published Docker image bundles both. On a systemd install add them yourself:

```bash
sudo apt install ffmpeg ghostscript
```

Without them uploads still work; those files fall back to a type icon. Existing
files can be backfilled at any time:

```bash
node scripts/backfill-thumbnails.mjs --dry-run
node scripts/backfill-thumbnails.mjs
```

Options: `--limit N`, `--force` (regenerate existing previews), and
`--kind video|pdf`. The script uses the checkout's `DATA_DIR` and can run while
the service is up.

## Uninstall

Both deployment modes have an uninstaller. It preserves the database, uploads,
backups, logs, and `.env` by default:

```bash
sudo ./uninstall.sh --mode systemd
sudo ./uninstall.sh --mode docker
```

`--purge` removes the install directory and, in Docker mode, the named volume.
It is irreversible. `--yes` is required for non-interactive use.

## Per-user backups

Admin → Backups → **Back up a single user** creates a scoped archive containing
only that account's database rows, uploads, thumbnails, and avatar. The full
backup button still captures the whole server. Both use the same retention and
manual-restore process.

## Lockdown

Admin → Site settings → **Access, invites & public uploads** contains a lockdown
switch. Saving it blocks non-admin sessions and API tokens, non-admin login,
invites, public uploads, public file links, and short links. The administrator
can sign in normally to review the audit trail, logs, backups, and accounts, then
disable lockdown the same way. The setting is persisted in SQLite.

## Preview pages

Each file can optionally customize its own preview page from **Edit → Preview
page**: a description, page styling (background, text, theme variables), and a
border built from CSS declarations or an uploaded border image. Frames are off by
default, changes apply immediately, and existing uploads can be updated at any
time. Custom CSS is restricted to declaration lists and the page CSP still blocks
external resources, so a preview can be restyled but not turned into a different
site.

Cloudflare's **Email Address Obfuscation** rewrites address-like text such as
`shot@2x.png` into `[email protected]`. Nimbus preview and folder pages opt out of
it (`<!--email_off-->`) and encode `@` in rendered names and descriptions, so no
zone setting change is needed. If a custom host or another proxy rewrites text,
that layer needs the same exemption.

The admin setting **Use embedded file preview pages** is enabled by default. When
disabled, `/p/:name` redirects to `/u/:name`, file cards and post-upload copy use
the raw URL, and the file detail dialog continues to expose whichever links are
available. Raw file access always remains at `/u/:name`.

## Reverse proxies and client IPs

Nimbus stores the client address on every upload and audit row and uses it for
IP bans and rate limits. Behind a proxy, `X-Forwarded-For` is only trusted from
addresses listed in `NIMBUS_TRUSTED_PROXIES` (plus loopback and Cloudflare's
published ranges, which are built in).

```dotenv
# Nginx Proxy Manager, for example
NIMBUS_TRUSTED_PROXIES=192.0.2.10
```

Both the proxy and the Cloudflare edge must be trusted for the real client to be
resolved. If uploads show the proxy's own address (`::ffff:192.0.2.10`), the
proxy entry is missing or in the wrong format — IPv4 and IPv4-mapped IPv6 forms
both match. When Cloudflare is in front of the proxy, a request chain such as
`client, cloudflare-edge` resolves to `client`.

Verify with:

```bash
curl -s https://api.ipify.org                          # your public address
curl -sI https://share.example.com/api/health          # then check the log line
journalctl -u nimbus -n 5 | grep '"ip"'
```

## Docker

The image is intentionally update-agnostic: rebuild from the source checkout with
`docker compose up -d --build`. Managed Caddy is best run on a host with its own
systemd service; when Nimbus is in Docker, terminate TLS in another proxy. The
container listens on port 3000 and stores all mutable data in `/app/data`.

```bash
docker compose up -d --build
```

Docker updates are a source rebuild: pull the checkout or release archive on the
host, then rerun `docker compose up -d --build`. The in-app git updater is
disabled in containers by design. Use systemd on the host if you want in-app
updates and managed Caddy.

## Installer

`install.sh` supports both deployment styles:

```bash
sudo ./install.sh --mode docker --dir /opt/nimbus
sudo ./install.sh --mode systemd --dir /opt/nimbus --url https://share.example.com
```

The systemd installer creates the `nimbus` service user, copies the checkout
(including `.git` for web updates), runs `npm ci` and the production build,
installs the unit, and starts it. The Docker installer copies the build context
and runs Compose.
