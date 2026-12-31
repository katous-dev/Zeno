package buckets

import (
	"context"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func Allocate(ctx context.Context, tx pgx.Tx, a Actor, exclude uuid.UUID, n int64) error {
	if n < 1 || n > 9007199254740991 {
		return invalid
	}
	var limit, allocated int64
	var max, count int
	var over bool
	if _, e := tx.Exec(ctx, "SELECT id FROM storage_pools WHERE id=(SELECT pool_id FROM workspaces WHERE id=$1) FOR UPDATE", a.WorkspaceID); e != nil {
		return e
	}
	e := tx.QueryRow(ctx, `SELECT coalesce(w.custom_storage_bytes,p.max_storage_bytes),p.max_buckets,w.is_over_quota FROM workspaces w JOIN plans p ON p.id=w.plan_id WHERE w.id=$1 AND w.status='active' AND w.deleted_at IS NULL FOR UPDATE OF w`, a.WorkspaceID).Scan(&limit, &max, &over)
	if e != nil {
		return e
	}
	e = tx.QueryRow(ctx, `SELECT coalesce(sum(quota_bytes),0),count(*) FROM buckets WHERE workspace_id=$1 AND deleted_at IS NULL AND id<>$2`, a.WorkspaceID, exclude).Scan(&allocated, &count)
	if e != nil {
		return e
	}
	if count >= max {
		return Fault(403, "BUCKET_LIMIT_REACHED", "Maximum bucket limit reached")
	}
	if over || allocated > limit-n {
		return exceeded
	}
	return nil
}
