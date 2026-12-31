package media

import (
	"context"
	"github.com/jackc/pgx/v5"
	"strings"
	"zeno.local/api/internal/modules/buckets"
	"zeno.local/api/internal/worker"
)

type Cleanup struct{ S *Service }

func (c Cleanup) Current(ctx context.Context, j worker.Job) (bool, error) {
	var found bool
	e := c.S.B.Pool.QueryRow(ctx, "SELECT EXISTS(SELECT FROM media_assets WHERE id=$1 AND workspace_id=$2 AND (deleted_at IS NOT NULL OR superseded_at IS NOT NULL))", j.AggregateID, j.WorkspaceID).Scan(&found)
	return found && j.Generation == 1, e
}
func (c Cleanup) Check(ctx context.Context, j worker.Job) (bool, error) {
	var done bool
	e := c.S.B.Pool.QueryRow(ctx, "SELECT EXISTS(SELECT FROM audit_logs WHERE action='derived_cleanup' AND resource_id=$1)", j.AggregateID.String()).Scan(&done)
	return done, e
}
func (c Cleanup) Apply(ctx context.Context, j worker.Job) error {
	var bucket, prefix string
	e := c.S.B.Pool.QueryRow(ctx, "SELECT derived_bucket,derived_prefix FROM media_assets WHERE id=$1 AND workspace_id=$2 AND (deleted_at IS NOT NULL OR superseded_at IS NOT NULL)", j.AggregateID, j.WorkspaceID).Scan(&bucket, &prefix)
	if e != nil {
		return e
	}
	if bucket != c.S.Derived || !strings.HasSuffix(prefix, "/"+j.AggregateID.String()+"/") {
		return worker.Permanent
	}
	for {
		page, e := c.S.Root.List(ctx, bucket, prefix, "", 1000, true)
		if e != nil {
			return e
		}
		if len(page.Objects) == 0 {
			break
		}
		keys := []string{}
		for _, v := range page.Objects {
			if !strings.HasPrefix(v.Key, prefix) {
				return worker.Permanent
			}
			keys = append(keys, v.Key)
		}
		if e = c.S.Root.DeleteKeys(ctx, bucket, keys); e != nil {
			return e
		}
	}
	return pgx.BeginFunc(ctx, c.S.B.Pool, func(tx pgx.Tx) error {
		if _, e := tx.Exec(ctx, "SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", j.WorkspaceID); e != nil {
			return e
		}
		if _, e := tx.Exec(ctx, "UPDATE media_assets SET derived_bytes=0 WHERE id=$1", j.AggregateID); e != nil {
			return e
		}
		if _, e := tx.Exec(ctx, "INSERT INTO audit_logs(id,workspace_id,action,resource_type,resource_id) VALUES($1,$2,'derived_cleanup','asset',$3) ON CONFLICT(id) DO NOTHING", j.ID, j.WorkspaceID, j.AggregateID.String()); e != nil {
			return e
		}
		return buckets.Recount(ctx, tx, j.WorkspaceID.Bytes)
	})
}
