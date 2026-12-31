#!/usr/bin/env bash
set -euo pipefail
umask 077
: "${BACKUP_REMOTE:?}" "${AGE_RECIPIENT:?}" "${PGDATABASE:?}" "${BACKUP_STATE:?}" "${RPO_SECONDS:?}"
now=$(date +%s)
if [[ ! -f "$BACKUP_STATE" ]] || (( now - $(stat -c %Y "$BACKUP_STATE") > RPO_SECONDS )); then
  echo "WARNING backup missing or overdue" >&2
fi
if [[ ${1:-} == --check ]]; then
  [[ -f "$BACKUP_STATE" ]] && (( now - $(stat -c %Y "$BACKUP_STATE") <= RPO_SECONDS )) || exit 1
  exit
fi
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
cd "$tmp"
file=$(date -u +%Y%m%dT%H%M%SZ).dump.zst.age
pg_dump -Fc -Z0 --no-owner --no-acl | zstd -q | age -r "$AGE_RECIPIENT" -o "$file"
sha256sum "$file" > "$file.sha256"
rclone copyto --immutable "$file" "$BACKUP_REMOTE/$file"
rclone cat "$BACKUP_REMOTE/$file" | sha256sum | cmp - <(cut -d' ' -f1 "$file.sha256" | sed 's/$/  -/')
rclone copyto --immutable "$file.sha256" "$BACKUP_REMOTE/$file.sha256"
printf '%s\n' "$file" > "$BACKUP_STATE.new"
mv "$BACKUP_STATE.new" "$BACKUP_STATE"
