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
It needs ports 80 and 443 plus DNS that points at the host. The packaged systemd unit drops Linux capabilities. Use a separate reverse
proxy to bind privileged ports.

## Seasonal site effects

Admins can switch experimental full-screen effects on for every page from
**Admin → Site settings**:

- **Snowfall** — falling snow, snow accumulating on the preview frame and a
  snowman clearing the bottom of the page. Adjustable intensity (5–800%).
- **Dune** — twin moons, drifting sand, shifting dunes, a lone Fremen and
  Shai-Hulud crossing the desert. Adjustable sandstorm intensity (5–800%).
- **Fireworks** — launching rockets and festive bursts for New Year's and other
  celebrations.

Each effect is bundled with Nimbus, injected only with a per-response CSP nonce,
and can be enabled independently. Visitors with `prefers-reduced-motion` see a
still scene instead of animation.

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

Keep server archives private. They contain a SQLite snapshot, uploads,
thumbnails, frames and avatars, plus the file-backed instance secret and Caddy
configuration when present. Scheduled backups use Core scope and retain TOTP
material. Full scope adds Vault files. The legacy admin backup format strips
TOTP, recovery codes and invites. All formats omit sessions and pending login
challenges. Store the effective instance secret separately if supplied through
the environment.

For a complete recovery copy, supply a separate `NIMBUS_BACKUP_KEY` through a
protected environment file or a secret manager. Run the following as the
service account with access to the data directory. Use the archive path printed
by the create command.

```bash
nimbus backup create --data-dir /var/lib/nimbus --scope full --encrypt
nimbus backup verify /path/to/archive
nimbus backup restore /path/to/archive --data-dir /var/lib/nimbus --include-storage --dry-run
```

### Restore

Test recovery in an isolated directory first. Stop Nimbus before restoring to
the active data directory. Preserve the existing environment, encryption keys
and a separate recovery copy. The restore process needs permission to create
a sibling directory and rename the data directory. Use a Full archive for
`--include-storage`. Confirm ownership and paths before restarting.

```bash
nimbus backup restore /path/to/archive --data-dir /var/lib/nimbus --include-storage
```

## Updates

Back up the instance and verify the archive first. For systemd, install a
verified release binary and restart the service. When building from source,
run `npm ci`, `npm run build` and
`cargo build --release --locked --manifest-path backend/Cargo.toml` in order.
The Rust binary embeds the frontend. Keep the previous binary for rollback.
For Docker, rebuild and recreate the container with the existing data volume.
Keep legacy web updates disabled. The Rust distribution omits the Node update
runner.

### systemd

```bash
sudo ./install.sh --mode systemd --binary ./nimbus --dir /opt/nimbus --data-dir /var/lib/nimbus
```

The service reads the optional root-only `/opt/nimbus/.env`. Keep the
installation read-only for the service user. Install verified releases through
the host administrator. Allow incoming traffic on the application port only
from loopback and the actual reverse proxy. Restrict setup to trusted clients.

## Logs

Nimbus writes structured JSONL to `data/logs/nimbus-YYYY-MM-DD.log` and mirrors
entries to the console and a 1,500-entry memory ring. Admin → Logs can filter,
pause, download, and stream entries over SSE.

Caddy output is in `data/logs/caddy.log` and Caddy access logs are
`data/logs/caddy-access.log`.

## Importing from Zipline

Back up the instance and stop Nimbus. Copy the original files into the
uploads directory. Run these commands as the service account.

```bash
nimbus import-zipline /path/to/export.json --data-dir /var/lib/nimbus --dry-run
nimbus import-zipline /path/to/export.json --data-dir /var/lib/nimbus
nimbus backfill-thumbnails --data-dir /var/lib/nimbus
```

The importer prints the path to a private report containing temporary
passwords. Distribute credentials securely, then remove the report. Imported
users must change their passwords on first login.

## Media thumbnails

The Rust backend generates image thumbnails. Videos and PDFs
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
nimbus backfill-thumbnails --data-dir /var/lib/nimbus --dry-run
nimbus backfill-thumbnails --data-dir /var/lib/nimbus
```

Options: `--limit N`, `--force` (regenerate existing previews), and
`--kind video|pdf`. Run this maintenance command while Nimbus is stopped.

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

Admin → Backups → **Back up a single user** creates an administrator-only
archive for manual account recovery. It retains that user's files, credentials
in hashed or public-key form, preferences, folders and short links. It omits
Vault data, settings, audit logs, 2FA secrets, invites and the instance secret.
Encrypted uploads still need the original instance secret. Treat older
single-account exports as sensitive server backups. The restore command
rejects single-account archives to protect the other accounts.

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
container listens on port 3000 and stores all mutable data in `/data`.

```bash
docker compose up -d --build
```

Docker updates are a source rebuild: pull the checkout or release archive on the
host, then rerun `docker compose up -d --build`. The in-app git updater is
disabled in containers by design.

## Installer

`install.sh` supports both deployment styles:

```bash
sudo ./install.sh --mode docker --dir /opt/nimbus
sudo ./install.sh --mode systemd --dir /opt/nimbus --url https://share.example.com
```

The systemd installer creates the `nimbus` service user, installs the Rust binary
and the systemd unit, and starts the service. The Docker installer copies the build context
and runs Compose.
