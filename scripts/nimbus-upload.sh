#!/usr/bin/env bash
# Chunked upload to Nimbus that works through Cloudflare.
#
# Cloudflare rejects request bodies larger than 100 MB (Free/Pro/Business), so a
# single-shot upload of a big file fails before it reaches Nimbus. This script
# uses the same /api/upload/partial endpoint the web UI uses, sending small
# chunks sequentially with the rotating partial token.
#
# Usage:
#   NIMBUS_TOKEN=nmb_... ./scripts/nimbus-upload.sh https://upload.example.com file1 [file2 ...]
#
# Environment:
#   NIMBUS_TOKEN       API token (required)
#   NIMBUS_CHUNK_SIZE  chunk size in bytes (default 4 MiB, max 64 MiB)
#   NIMBUS_FOLDER      optional folder id for the uploads
#   NIMBUS_EXPIRES     optional expiry, e.g. 7d or 1h
#
# Prints one URL per uploaded file. Exits non-zero on the first failure.
set -euo pipefail

BASE="${1:-}"
shift || true
if [[ -z "$BASE" || $# -eq 0 ]]; then
  echo "usage: NIMBUS_TOKEN=nmb_... $0 https://host file [file ...]" >&2
  exit 2
fi
if [[ -z "${NIMBUS_TOKEN:-}" ]]; then
  echo "NIMBUS_TOKEN is not set" >&2
  exit 2
fi
if [[ "$NIMBUS_TOKEN" == *$'\n'* || "$NIMBUS_TOKEN" == *$'\r'* ]]; then
  echo "NIMBUS_TOKEN contains invalid control characters" >&2
  exit 2
fi

BASE="${BASE%/}"
CHUNK="${NIMBUS_CHUNK_SIZE:-4194304}"
if (( CHUNK < 1 || CHUNK > 67108864 )); then
  echo "NIMBUS_CHUNK_SIZE must be between 1 and 67108864 bytes" >&2
  exit 2
fi
command -v curl >/dev/null || { echo "curl is required" >&2; exit 2; }
command -v dd >/dev/null || { echo "dd is required" >&2; exit 2; }

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/nimbus-upload.XXXXXX")"
trap 'rm -rf "$WORK_DIR"' EXIT

# Keep the bearer token out of argv (visible in /proc/<pid>/cmdline) by passing
# it through a private curl config file inside the 0700 work directory.
CURL_CFG="$WORK_DIR/curl.cfg"
(
  umask 077
  : > "$CURL_CFG"
)
chmod 600 "$CURL_CFG"
escaped_token="${NIMBUS_TOKEN//\\/\\\\}"
escaped_token="${escaped_token//\"/\\\"}"
printf 'header = "Authorization: %s"\n' "$escaped_token" > "$CURL_CFG"
unset escaped_token

json_field() {
  # Minimal JSON string extraction without a jq dependency.
  printf '%s' "$1" | tr -d '\n' | sed -n "s/.*\"$2\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p" | head -n1
}

mime_for() {
  case "${1##*.}" in
    png) echo image/png ;;
    jpg|jpeg) echo image/jpeg ;;
    gif) echo image/gif ;;
    webp) echo image/webp ;;
    mp4) echo video/mp4 ;;
    webm) echo video/webm ;;
    mov) echo video/quicktime ;;
    mp3) echo audio/mpeg ;;
    pdf) echo application/pdf ;;
    txt|md|log) echo text/plain ;;
    json) echo application/json ;;
    zip) echo application/zip ;;
    *) echo application/octet-stream ;;
  esac
}

upload_file() {
  local file="$1"
  local name size offset=0 part=0 token="" last=false start end response status body
  name="$(basename "$file")"
  size="$(wc -c < "$file" | tr -d ' ')"
  if [[ "$size" -eq 0 ]]; then
    echo "skip empty file: $name" >&2
    return 0
  fi
  local mime; mime="$(mime_for "$name")"

  while (( offset < size )); do
    end=$(( offset + CHUNK - 1 ))
    (( end >= size )) && end=$(( size - 1 ))
    last=false
    (( end + 1 == size )) && last=true
    local chunk_file="$WORK_DIR/$part.bin"
    # bs=$CHUNK with skip=$part reads exactly one chunk (the last one is short).
    dd if="$file" of="$chunk_file" bs="$CHUNK" skip="$part" count=1 2>/dev/null
    part=$(( part + 1 ))

    local headers=(
      -K "$CURL_CFG"
      -H "Content-Range: bytes $offset-$end/$size"
      -H "x-zipline-p-content-length: $size"
      -H "x-zipline-p-content-type: $mime"
      -H "x-zipline-p-filename: $name"
      -H "x-zipline-p-lastchunk: $last"
    )
    [[ -n "$token" ]] && headers+=(-H "x-zipline-p-token: $token")
    [[ -n "${NIMBUS_FOLDER:-}" ]] && headers+=(-H "x-zipline-folder: $NIMBUS_FOLDER")
    [[ -n "${NIMBUS_EXPIRES:-}" ]] && headers+=(-H "x-zipline-deletes-at: $NIMBUS_EXPIRES")

    response="$(curl -sS -X POST "${headers[@]}" -F "file=@$chunk_file" -w $'\n%{http_code}' "$BASE/api/upload/partial")" || {
      echo "network error on $name chunk $part" >&2
      return 1
    }
    status="${response##*$'\n'}"
    body="${response%$'\n'*}"
    rm -f "$chunk_file"
    if [[ "$status" != "200" ]]; then
      echo "upload failed for $name (chunk $part, HTTP $status): $body" >&2
      return 1
    fi

    if [[ "$last" == true ]]; then
      local url
      url="$(json_field "$body" url)"
      if [[ -z "$url" ]]; then
        url="$(json_field "$body" shareUrl)"
      fi
      printf '%s\n' "${url:-$body}"
      return 0
    else
      token="$(json_field "$body" partialToken)"
      if [[ -z "$token" ]]; then
        echo "no partial token in response for $name chunk $part: $body" >&2
        return 1
      fi
      offset=$(( end + 1 ))
    fi
  done
}

for file in "$@"; do
  [[ -f "$file" ]] || { echo "not a file: $file" >&2; exit 1; }
  upload_file "$file"
done
