package buckets

import (
	"context"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"zeno.local/api/internal/worker"
)

func Retire(ctx context.Context, tx pgx.Tx, workspace, bucket uuid.UUID, key *string) error {
	rows, e := tx.Query(ctx, `UPDATE media_assets SET deleted_at=now() WHERE workspace_id=$1 AND bucket_id=$2 AND deleted_at IS NULL AND ($3::text IS NULL OR object_key=$3) RETURNING id`, workspace, bucket, key)
	if e != nil {
		return e
	}
	ids, e := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if e != nil {
		return e
	}
	for _, id := range ids {
		if _, e = tx.Exec(ctx, "UPDATE media_jobs SET status='cancelled',finished_at=now() WHERE asset_id=$1 AND status IN ('pending','processing')", id); e != nil {
			return e
		}
		if e = worker.Enqueue(ctx, tx, workspace, id, "derived_cleanup", 1); e != nil {
			return e
		}
	}
	return nil
}
