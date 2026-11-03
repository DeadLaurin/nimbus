#!/usr/bin/env bash
set -Eeuo pipefail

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
  --auto-update           Docker: include the Watchtower auto-update profile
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
    --auto-update)
      AUTO_UPDATE=1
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

if [[ -z "$INSTALL_DIR" || "$INSTALL_DIR" == "/" ]]; then
  echo "Refusing unsafe install directory: $INSTALL_DIR" >&2
  exit 1
fi
if [[ "$INSTALL_DIR" == *".."* ]]; then
  echo "Install directory cannot contain '..'" >&2
  exit 1
fi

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
  if [[ ! -f "$INSTALL_DIR/.env" ]]; then
    cp "$INSTALL_DIR/.env.example" "$INSTALL_DIR/.env"
  fi
  if [[ -n "$PUBLIC_URL" ]]; then
    if grep -q '^PUBLIC_URL=' "$INSTALL_DIR/.env"; then
      sed -i "s|^PUBLIC_URL=.*|PUBLIC_URL=${PUBLIC_URL}|" "$INSTALL_DIR/.env"
    else
      printf '\nPUBLIC_URL=%s\n' "$PUBLIC_URL" >> "$INSTALL_DIR/.env"
    fi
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
  if [[ "${AUTO_UPDATE:-0}" == "1" ]]; then
    docker compose --profile auto-update up -d --build
  else
    docker compose up -d --build
  fi
  echo
  echo "Nimbus is running at http://localhost:3000 (or your configured URL)."
  echo "Complete first-run setup in the browser."
  if [[ "${AUTO_UPDATE:-0}" == "1" ]]; then
    echo "Watchtower is watching the nimbus container for new GHCR image releases."
    echo "For a private GHCR package, log in first: docker login ghcr.io"
  else
    echo "Docker updates: docker compose pull && docker compose up -d"
    echo "Optional automatic updates: docker compose --profile auto-update up -d"
  fi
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

  sed \
    -e "s|WorkingDirectory=/opt/nimbus|WorkingDirectory=${INSTALL_DIR}|" \
    -e "s|EnvironmentFile=-/opt/nimbus/.env|EnvironmentFile=-${INSTALL_DIR}/.env|" \
    "$INSTALL_DIR/deploy/nimbus.service" > /etc/systemd/system/nimbus.service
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
