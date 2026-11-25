#!/usr/bin/env bash
set -Eeuo pipefail
# Newly created files (including .env) are private to root by default.
umask 077

MODE="docker"
INSTALL_DIR="/opt/nimbus"
PUBLIC_URL=""
SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  cat <<'USAGE'
Nimbus installer

Usage:
  sudo ./install.sh [options]

Options:
  --mode docker|systemd   Deployment style (default: docker)
  --dir PATH              Install directory (default: /opt/nimbus)
  --url URL               Public origin, e.g. https://share.example.com
  --no-start              Copy/build but do not start the service
  -h, --help              Show this help

Docker mode requires Docker Engine + Compose v2.
Systemd mode requires Node.js 22.13+ and runs as the "nimbus" user.
Managed Caddy is configured from the first-run web wizard after install.
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode)
      MODE="${2:-}"
      shift 2
      ;;
    --dir)
      INSTALL_DIR="${2:-}"
      shift 2
      ;;
    --url)
      PUBLIC_URL="${2:-}"
      shift 2
      ;;
    --no-start)
      NO_START=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ "$EUID" -ne 0 ]]; then
  echo "Run this installer as root (sudo ./install.sh)." >&2
  exit 1
fi

if [[ "$MODE" != "docker" && "$MODE" != "systemd" ]]; then
  echo "--mode must be docker or systemd." >&2
  exit 1
fi

# Validate --url before it is ever interpolated into .env or a systemd unit.
if [[ -n "$PUBLIC_URL" ]]; then
  url_pattern='^https?://[][A-Za-z0-9._~:/?#@!$&+,;=%-]+$'
  if [[ ! "$PUBLIC_URL" =~ $url_pattern ]]; then
    echo "--url must start with http:// or https:// and contain only URL-safe characters." >&2
    exit 1
  fi
fi

# Reject control characters in the install directory (newlines/tabs would corrupt
# the generated systemd unit).
if [[ "$INSTALL_DIR" =~ [[:cntrl:]] ]]; then
  echo "Install directory cannot contain control characters." >&2
  exit 1
fi

if [[ -z "$INSTALL_DIR" || "$INSTALL_DIR" == "/" ]]; then
  echo "Refusing unsafe install directory: $INSTALL_DIR" >&2
  exit 1
fi
if [[ "$INSTALL_DIR" == *".."* ]]; then
  echo "Install directory cannot contain '..'" >&2
  exit 1
fi
RESOLVED_DIR="$(readlink -m "$INSTALL_DIR")"
if [[ -L "$INSTALL_DIR" ]]; then
  echo "Refusing symlinked install directory: $INSTALL_DIR" >&2
  exit 1
fi
if [[ "$RESOLVED_DIR" != "$SOURCE_DIR" ]]; then
  case "$RESOLVED_DIR" in
    /opt/*|/srv/*|/var/lib/*|/home/*) ;;
    *) echo "Install directory must be a dedicated path under /opt, /srv, /var/lib, or /home." >&2; exit 1 ;;
  esac
fi
INSTALL_DIR="$RESOLVED_DIR"

ENV_FILE="$INSTALL_DIR/.env"

# set_env_value FILE KEY VALUE
# Rewrites KEY=VALUE without sed interpolation, so values containing |, &, \
# or regular-expression characters cannot corrupt the file.
set_env_value() {
  local file="$1" key="$2" value="$3" tmp
  tmp="$(mktemp "${file}.XXXXXX")"
  chmod 600 "$tmp"
  ENV_KEY="$key" ENV_VALUE="$value" awk '
    BEGIN { key = ENVIRON["ENV_KEY"]; value = ENVIRON["ENV_VALUE"]; seen = 0 }
    index($0, key "=") == 1 { print key "=" value; seen = 1; next }
    { print }
    END { if (!seen) print key "=" value }
  ' "$file" > "$tmp"
  mv -f "$tmp" "$file"
  chmod 600 "$file"
}

# render_systemd_unit SRC DST
# Replaces the literal /opt/nimbus prefix with $INSTALL_DIR without treating
# the path as a sed/awk replacement expression.
render_systemd_unit() {
  local src="$1" dst="$2" needle="/opt/nimbus"
  UNIT_NEEDLE="$needle" UNIT_DIR="$INSTALL_DIR" awk '
    BEGIN { needle = ENVIRON["UNIT_NEEDLE"]; dir = ENVIRON["UNIT_DIR"]; len = length(needle) }
    {
      line = $0; out = ""
      while ((i = index(line, needle)) > 0) {
        out = out substr(line, 1, i - 1) dir
        line = substr(line, i + len)
      }
      print out line
    }
  ' "$src" > "$dst"
}

copy_tree() {
  mkdir -p "$INSTALL_DIR"
  if [[ "$(readlink -f "$SOURCE_DIR")" == "$(readlink -f "$INSTALL_DIR")" ]]; then
    echo "Installing in place at $INSTALL_DIR"
  else
    echo "Copying source to $INSTALL_DIR"
    tar -C "$SOURCE_DIR" \
      --exclude=.git \
      --exclude=node_modules \
      --exclude=data \
      --exclude=dist \
      --exclude=.run \
      --exclude=.env \
      --exclude=.npm-cache \
      -cf - . | tar -C "$INSTALL_DIR" -xf -
  fi
  if [[ ! -f "$ENV_FILE" ]]; then
    cp "$INSTALL_DIR/.env.example" "$ENV_FILE"
  fi
  # Secrets live in .env: keep it readable by the service user only.
  chmod 600 "$ENV_FILE"
  if [[ -n "$PUBLIC_URL" ]]; then
    set_env_value "$ENV_FILE" PUBLIC_URL "$PUBLIC_URL"
  fi
}

node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  local version
  version="$(node -p "process.versions.node")"
  local major minor
  major="${version%%.*}"
  minor="$(echo "$version" | cut -d. -f2)"
  [[ "$major" -gt 22 || ( "$major" -eq 22 && "$minor" -ge 13 ) ]]
}

install_docker() {
  if ! command -v docker >/dev/null 2>&1; then
    echo "Docker is required. Install Docker Engine and Compose v2, then rerun." >&2
    exit 1
  fi
  if ! docker compose version >/dev/null 2>&1; then
    echo "Docker Compose v2 is required (docker compose)." >&2
    exit 1
  fi
  copy_tree
  cd "$INSTALL_DIR"
  echo "Building the Nimbus image and starting Docker Compose..."
  if [[ "${NO_START:-0}" == "1" ]]; then
    docker compose build
    echo "Built. Start later with: cd $INSTALL_DIR && docker compose up -d"
    return
  fi
  docker compose up -d --build
  echo
  echo "Nimbus is running at http://localhost:3000 (or your configured URL)."
  echo "Complete first-run setup in the browser."
  echo "Docker updates: pull the source, then run:"
  echo "  cd $INSTALL_DIR && docker compose up -d --build"
}

install_systemd() {
  if ! node_ok; then
    echo "Node.js 22.13+ is required. Install it first: https://nodejs.org/" >&2
    exit 1
  fi
  if ! command -v npm >/dev/null 2>&1; then
    echo "npm is required." >&2
    exit 1
  fi
  if ! command -v systemctl >/dev/null 2>&1; then
    echo "systemd is required for --mode systemd." >&2
    exit 1
  fi
  if ! id nimbus >/dev/null 2>&1; then
    useradd --system --home-dir "$INSTALL_DIR" --shell /usr/sbin/nologin nimbus
  fi
  copy_tree
  chown -R nimbus:nimbus "$INSTALL_DIR"
  cd "$INSTALL_DIR"
  echo "Installing dependencies and building the frontend..."
  if command -v runuser >/dev/null 2>&1; then
    runuser -u nimbus -- env HOME="$INSTALL_DIR" npm ci --no-audit --no-fund
    runuser -u nimbus -- env HOME="$INSTALL_DIR" npm run build
  else
    sudo -u nimbus -H npm ci --no-audit --no-fund
    sudo -u nimbus -H npm run build
  fi

  render_systemd_unit "$INSTALL_DIR/deploy/nimbus.service" /etc/systemd/system/nimbus.service
  systemctl daemon-reload
  systemctl enable nimbus
  if [[ "${NO_START:-0}" == "1" ]]; then
    echo "Installed. Start later with: systemctl start nimbus"
    return
  fi
  systemctl restart nimbus
  echo
  echo "Nimbus is running as the nimbus systemd service."
  echo "Status:  systemctl status nimbus"
  echo "Logs:    journalctl -u nimbus -f"
  echo "Update:  enable web updates in Admin → Site settings"
  echo "Complete first-run setup in the browser."
}

echo "Nimbus installer"
echo "Mode: $MODE"
echo "Directory: $INSTALL_DIR"

if [[ "$MODE" == "docker" ]]; then
  install_docker
else
  install_systemd
fi
