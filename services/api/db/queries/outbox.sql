-- name: Enqueue :exec
INSERT INTO outbox_jobs(id,workspace_id,aggregate_id,generation,topic,dedupe_key,payload)
VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(dedupe_key) DO NOTHING;

-- name: Claim :one
WITH candidate AS (
 SELECT id FROM outbox_jobs
 WHERE topic=ANY(sqlc.arg(topics)::text[]) AND
 ((status IN ('pending','retry') AND run_at<=now()) OR (status='running' AND lease_until<=now()))
 ORDER BY run_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
)
UPDATE outbox_jobs j SET status='running',attempts=attempts+1,
 lease_owner=sqlc.arg(worker)::text,lease_until=now()+interval '60 seconds'
FROM candidate c WHERE j.id=c.id RETURNING j.*;

-- name: Renew :execrows
UPDATE outbox_jobs SET lease_until=now()+interval '60 seconds'
WHERE id=$1 AND lease_owner=$2 AND attempts=$3 AND generation=$4 AND status='running' AND lease_until>now();

-- name: Finish :execrows
UPDATE outbox_jobs SET status=sqlc.arg(state)::text,lease_owner=NULL,lease_until=NULL,
 last_error=sqlc.narg(reason),run_at=now()+sqlc.arg(delay_seconds)::int*interval '1 second',
 finished_at=CASE WHEN sqlc.arg(state)::text='retry' THEN NULL ELSE now() END
WHERE id=sqlc.arg(id) AND lease_owner=sqlc.arg(owner) AND attempts=sqlc.arg(attempt)
 AND generation=sqlc.arg(generation) AND status='running' AND lease_until>now();
