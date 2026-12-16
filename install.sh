#!/usr/bin/env bash
set -Eeuo pipefail
# Newly created files (including .env) are private to root by default.
umask 077

MODE="docker"
INSTALL_DIR="/opt/nimbus"
DATA_DIR="/var/lib/nimbus"
PUBLIC_URL=""
BINARY=""
SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  cat <<'USAGE'
Nimbus installer

Usage:
  sudo ./install.sh [options]

Options:
  --mode docker|systemd   Deployment style (default: docker)
  --dir PATH              Install directory (default: /opt/nimbus)
  --data-dir PATH         Runtime data directory (default: /var/lib/nimbus)
  --binary PATH           Prebuilt Rust `nimbus` binary (systemd mode)
  --url URL               Public origin, e.g. https://share.example.com
  --no-start              Copy/build but do not start the service
  -h, --help              Show this help

Docker mode requires Docker Engine + Compose v2.
Systemd mode installs the self-contained Rust binary and runs it as the
"nimbus" user. No Node.js runtime is required on the host: the frontend is
embedded in the binary and the data directory is the only writable path.
Managed Caddy is configured from the first-run web wizard after install.
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode) MODE="${2:-}"; shift 2 ;;
    --dir) INSTALL_DIR="${2:-}"; shift 2 ;;
    --data-dir) DATA_DIR="${2:-}"; shift 2 ;;
    --binary) BINARY="${2:-}"; shift 2 ;;
    --url) PUBLIC_URL="${2:-}"; shift 2 ;;
    --no-start) NO_START=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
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

if [[ -n "$PUBLIC_URL" ]]; then
  url_pattern='^https?://[][A-Za-z0-9._~:/?#@!$&+,;=%-]+$'
  if [[ ! "$PUBLIC_URL" =~ $url_pattern ]]; then
    echo "--url must start with http:// or https:// and contain only URL-safe characters." >&2
    exit 1
  fi
fi

validate_path() {
  local label="$1" value="$2"
  if [[ -z "$value" || "$value" == "/" ]]; then
    echo "Refusing unsafe $label: $value" >&2
    exit 1
  fi
  if [[ "$value" =~ [[:cntrl:]] || "$value" == *".."* ]]; then
    echo "$label cannot contain control characters or '..'." >&2
    exit 1
  fi
  if [[ -L "$value" ]]; then
    echo "Refusing symlinked $label: $value" >&2
    exit 1
  fi
}

validate_path "install directory" "$INSTALL_DIR"
validate_path "data directory" "$DATA_DIR"
RESOLVED_DIR="$(readlink -m "$INSTALL_DIR")"
if [[ "$RESOLVED_DIR" != "$SOURCE_DIR" ]]; then
  case "$RESOLVED_DIR" in
    /opt/*|/srv/*|/var/lib/*|/home/*) ;;
    *) echo "Install directory must be a dedicated path under /opt, /srv, /var/lib, or /home." >&2; exit 1 ;;
  esac
fi
INSTALL_DIR="$RESOLVED_DIR"
DATA_DIR="$(readlink -m "$DATA_DIR")"
if [[ "$DATA_DIR" == "$INSTALL_DIR" || "$DATA_DIR" == "$INSTALL_DIR"/* ]]; then
  echo "Data directory must be outside the install directory." >&2
  exit 1
fi

ENV_FILE="$INSTALL_DIR/.env"

# set_env_value FILE KEY VALUE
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

# The unit ships with the final host layout. Rewrite both paths for --dir and
# --data-dir without treating them as sed replacement expressions.
render_systemd_unit() {
  local src="$1" dst="$2"
  awk -v ine="/opt/nimbus" -v idir="$INSTALL_DIR" \
      -v dne="/var/lib/nimbus" -v ddir="$DATA_DIR" '
    function replace_all(line, needle, dir,   out, i, len) {
      len = length(needle)
      if (len == 0) return line
      out = ""
      while ((i = index(line, needle)) > 0) {
        out = out substr(line, 1, i - 1) dir
        line = substr(line, i + len)
      }
      return out line
    }
    /^ProtectHome=/ && (idir ~ /^\/home\// || ddir ~ /^\/home\//) {
      print "ProtectHome=tmpfs"
      if (idir ~ /^\/home\//) print "BindReadOnlyPaths=" idir
      if (ddir ~ /^\/home\//) print "BindPaths=" ddir
      next
    }
    { print replace_all(replace_all($0, ine, idir), dne, ddir) }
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
      --exclude=backend/target \
      --exclude=data \
      --exclude=dist \
      --exclude=.run \
      --exclude='.env*' \
      --exclude='.nimbus-secret' \
      --exclude='*.db*' \
      --exclude='*.sqlite*' \
      --exclude=.npm-cache \
      -cf - . | tar -C "$INSTALL_DIR" -xf -
    install -m 0644 "$SOURCE_DIR/.env.example" "$INSTALL_DIR/.env.example"
  fi
  if [[ ! -f "$ENV_FILE" ]]; then
    cp "$INSTALL_DIR/.env.example" "$ENV_FILE"
  fi
  chmod 600 "$ENV_FILE"
  set_env_value "$ENV_FILE" DATA_DIR "$DATA_DIR"
  if [[ -n "$PUBLIC_URL" ]]; then
    set_env_value "$ENV_FILE" PUBLIC_URL "$PUBLIC_URL"
  fi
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

find_binary() {
  local candidate
  if [[ -n "$BINARY" ]]; then
    [[ -x "$BINARY" ]] || { echo "--binary is not executable: $BINARY" >&2; exit 1; }
    printf '%s\n' "$BINARY"
    return
  fi
  for candidate in "$SOURCE_DIR/nimbus" "$SOURCE_DIR/backend/target/release/nimbus"; do
    if [[ -x "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return
    fi
  done
  if command -v cargo >/dev/null 2>&1 && [[ -f "$SOURCE_DIR/backend/Cargo.toml" ]]; then
    echo "No prebuilt binary found; building the Rust backend..." >&2
    if [[ ! -f "$SOURCE_DIR/dist/index.html" ]] && command -v npm >/dev/null 2>&1 && [[ -f "$SOURCE_DIR/package.json" ]]; then
      (cd "$SOURCE_DIR" && npm ci --no-audit --no-fund && npm run build) >&2
    fi
    if [[ ! -f "$SOURCE_DIR/dist/index.html" ]]; then
      echo "dist/index.html is missing: build the frontend with 'npm ci && npm run build' first." >&2
      exit 1
    fi
    (cd "$SOURCE_DIR" && cargo build --release --locked --manifest-path backend/Cargo.toml) >&2
    printf '%s\n' "$SOURCE_DIR/backend/target/release/nimbus"
    return
  fi
  echo "No nimbus binary found. Pass --binary PATH or place a prebuilt binary next to install.sh." >&2
  exit 1
}

install_systemd() {
  if ! command -v systemctl >/dev/null 2>&1; then
    echo "systemd is required for --mode systemd." >&2
    exit 1
  fi
  local built
  built="$(find_binary)"
  if ! id nimbus >/dev/null 2>&1; then
    useradd --system --home-dir "$DATA_DIR" --shell /usr/sbin/nologin nimbus
  fi
  install -d -m 0700 -o nimbus -g nimbus "$DATA_DIR"
  copy_tree
  install -m 0755 -o root -g root "$built" "$INSTALL_DIR/nimbus"

  # The checkout is immutable at runtime; only the data directory is writable.
  chown -R root:root "$INSTALL_DIR"
  chmod -R a+rX,go-w "$INSTALL_DIR"
  chown root:root "$ENV_FILE"
  chmod 600 "$ENV_FILE"

  render_systemd_unit "$INSTALL_DIR/deploy/nimbus.service" /etc/systemd/system/nimbus.service
  chmod 0644 /etc/systemd/system/nimbus.service
  systemctl daemon-reload
  systemctl enable nimbus
  if [[ "${NO_START:-0}" == "1" ]]; then
    echo "Installed. Start later with: systemctl start nimbus"
    return
  fi
  systemctl restart nimbus
  echo
  echo "Nimbus is running as the nimbus systemd service."
  echo "Binary:  $INSTALL_DIR/nimbus"
  echo "Data:    $DATA_DIR"
  echo "Status:  systemctl status nimbus"
  echo "Logs:    journalctl -u nimbus -f"
  echo "Update:  rerun this installer with a rebuilt binary, then restart the service."
  echo "Complete first-run setup in the browser."
}

echo "Nimbus installer"
echo "Mode: $MODE"
echo "Directory: $INSTALL_DIR"
if [[ "$MODE" == "systemd" ]]; then
  echo "Data: $DATA_DIR"
fi

if [[ "$MODE" == "docker" ]]; then
  install_docker
else
  install_systemd
fi
