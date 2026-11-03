#!/usr/bin/env bash
set -euo pipefail

MODE="systemd"
INSTALL_DIR="/opt/nimbus"
PURGE=0
YES=0
SERVICE="nimbus"

usage() {
  cat <<'USAGE'
Nimbus uninstaller

Usage:
  sudo ./uninstall.sh [options]

Options:
  --mode docker|systemd   Deployment style (default: systemd)
  --dir PATH              Install directory (default: /opt/nimbus)
  --purge                 Also delete application data and the install directory
  --yes                   Do not prompt for confirmation
  -h, --help              Show this help

Without --purge, the database, uploads, backups, and logs are preserved.
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode)
      MODE="${2:?missing value for --mode}"
      shift 2
      ;;
    --dir)
      INSTALL_DIR="${2:?missing value for --dir}"
      shift 2
      ;;
    --purge)
      PURGE=1
      shift
      ;;
    --yes|-y)
      YES=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "$EUID" -ne 0 ]]; then
  echo "Run this uninstaller as root." >&2
  exit 1
fi
if [[ "$MODE" != "docker" && "$MODE" != "systemd" ]]; then
  echo "--mode must be docker or systemd." >&2
  exit 2
fi

RESOLVED_DIR="$(readlink -m "$INSTALL_DIR")"
if [[ -L "$INSTALL_DIR" ]]; then
  echo "Refusing symlinked install directory: $INSTALL_DIR" >&2
  exit 1
fi
case "$RESOLVED_DIR" in
  /opt/*|/srv/*|/var/lib/*|/home/*) ;;
  *) echo "Refusing to uninstall outside /opt, /srv, /var/lib, or /home: $RESOLVED_DIR" >&2; exit 1 ;;
esac
if [[ -e "$RESOLVED_DIR" && ! -f "$RESOLVED_DIR/package.json" ]]; then
  echo "Refusing to remove a directory that is not a Nimbus install: $RESOLVED_DIR" >&2
  exit 1
fi
INSTALL_DIR="$RESOLVED_DIR"

if [[ "$YES" -ne 1 ]]; then
  if [[ ! -t 0 ]]; then
    echo "Refusing to prompt without a terminal. Pass --yes to continue." >&2
    exit 1
  fi
  if [[ "$PURGE" -eq 1 ]]; then
    read -r -p "Uninstall Nimbus and permanently delete $INSTALL_DIR? [y/N] " answer
  else
    read -r -p "Uninstall Nimbus and keep its data in $INSTALL_DIR? [y/N] " answer
  fi
  [[ "$answer" == "y" || "$answer" == "Y" ]] || { echo "Cancelled."; exit 0; }
fi

echo "Nimbus uninstaller"
echo "Mode:    $MODE"
echo "Install: $INSTALL_DIR"
echo "Data:    $([[ "$PURGE" -eq 1 ]] && echo 'DELETE' || echo 'KEEP')"

if [[ "$MODE" == "systemd" ]]; then
  if systemctl list-unit-files "$SERVICE.service" >/dev/null 2>&1; then
    systemctl disable --now "$SERVICE" 2>/dev/null || true
  fi
  rm -f "/etc/systemd/system/$SERVICE.service"
  systemctl daemon-reload 2>/dev/null || true
  systemctl reset-failed "$SERVICE" 2>/dev/null || true
  echo "Removed $SERVICE.service."
  if [[ "$PURGE" -eq 1 ]]; then
    rm -rf -- "$INSTALL_DIR"
    if id nimbus >/dev/null 2>&1; then
      userdel nimbus 2>/dev/null || true
    fi
    echo "Deleted $INSTALL_DIR and the nimbus service user."
  else
    echo "Kept $INSTALL_DIR (database, uploads, backups, logs, and .env)."
  fi
else
  if command -v docker >/dev/null 2>&1 && [[ -f "$INSTALL_DIR/compose.yaml" ]]; then
    if [[ "$PURGE" -eq 1 ]]; then
      (cd "$INSTALL_DIR" && docker compose down -v --remove-orphans) || true
      echo "Removed the Compose project and its named volume."
    else
      (cd "$INSTALL_DIR" && docker compose down --remove-orphans) || true
      echo "Stopped the Compose project; the named volume was kept."
    fi
  else
    echo "Docker or the Compose file was not found; skipping container teardown."
  fi
  if [[ "$PURGE" -eq 1 ]]; then
    rm -rf -- "$INSTALL_DIR"
    echo "Deleted $INSTALL_DIR."
  else
    echo "Kept $INSTALL_DIR."
  fi
fi

echo "Done."
