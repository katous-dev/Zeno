#!/usr/bin/env bash
# Disposable, network-isolated postgres:16-alpine with age, zstd and rclone only.
set -euo pipefail
[[ $(id -un) == postgres && ! -e /tmp/pg ]]
exec </dev/null
cd /tmp
initdb -D /tmp/pg -A trust >/dev/null
pg_ctl -D /tmp/pg -o "-k /tmp -c listen_addresses=''" -l /tmp/postgres.log start
export PGHOST=/tmp RESTORE_HOST=/tmp PGDATABASE=postgres AGE_IDENTITY=/tmp/id BACKUP_REMOTE=/tmp/cloud BACKUP_STATE=/tmp/state RPO_SECONDS=21600 EXPECTED_FINGERPRINT=fixture
export RCLONE_CONFIG=/dev/null
age-keygen -o "$AGE_IDENTITY" 2>/dev/null
export AGE_RECIPIENT=$(age-keygen -y "$AGE_IDENTITY")
psql -v ON_ERROR_STOP=1 -c "SET zeno.fingerprint='fixture'" -f /db/migrations/00001_base.sql
psql -v ON_ERROR_STOP=1 -c "CREATE TABLE goose_db_version(version_id bigint,is_applied boolean); INSERT INTO goose_db_version VALUES(1,true)"
bash /ops/backup.sh
bash /ops/backup.sh --check
bash /ops/restore.sh "$(cat state)"
db=$(psql -XAt -c "select datname from pg_database where datname like 'zeno_restore_%'")
psql -d "$db" -v ON_ERROR_STOP=1 -f /db/roles.sql
test "$(psql -d "$db" -XAt -c "SELECT has_table_privilege('zeno_gateway','users','SELECT'),has_table_privilege('zeno_api','users','SELECT')")" = 'f|t'
age-keygen -o /tmp/wrong 2>/dev/null
if AGE_IDENTITY=/tmp/wrong bash /ops/restore.sh "$(cat state)"; then exit 1; fi
if EXPECTED_FINGERPRINT=wrong bash /ops/restore.sh "$(cat state)"; then exit 1; fi
touch -d '2000-01-01 00:00:00' state
if bash /ops/backup.sh --check; then exit 1; fi
echo 'SMOKE PASS'
