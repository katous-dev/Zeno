#!/usr/bin/env bash
set -euo pipefail
umask 077
: "${BACKUP_REMOTE:?}" "${AGE_IDENTITY:?}" "${EXPECTED_FINGERPRINT:?}" "${RESTORE_HOST:?}"
file=${1:?}
[[ $file =~ ^[0-9]{8}T[0-9]{6}Z\.dump\.zst\.age$ ]] || exit 2
export PGHOST="$RESTORE_HOST"
unset PGSERVICE PGHOSTADDR
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
cd "$tmp"
rclone copyto "$BACKUP_REMOTE/$file" "$file"
hash=$(rclone cat "$BACKUP_REMOTE/$file.sha256" | cut -d' ' -f1)
[[ $hash =~ ^[a-f0-9]{64}$ ]] || exit 2
echo "$hash  $file" | sha256sum -c -
export PGDATABASE="zeno_restore_$(date +%s)_$$"
createdb --maintenance-db=postgres "$PGDATABASE"
age -d -i "$AGE_IDENTITY" "$file" | zstd -dq | pg_restore --exit-on-error --single-transaction --no-owner --no-acl -d "$PGDATABASE"
actual=$(psql -XAt -v ON_ERROR_STOP=1 -c "SELECT master_key_fingerprint FROM system_settings WHERE name='master' AND key_version=1")
[[ "$actual" == "$EXPECTED_FINGERPRINT" ]] || { echo 'Fingerprint mismatch, quarantine DB' >&2; exit 1; }
echo "Database $PGDATABASE verified in ${SECONDS}s. Review grants and reconcile storage before use."
