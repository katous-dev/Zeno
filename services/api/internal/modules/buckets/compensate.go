package buckets

import (
	"context"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"time"
	"zeno.local/api/internal/worker"
)

func (s *Service) compensate(ctx context.Context, a Actor, id uuid.UUID, owned bool) {
	clean, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	_ = pgx.BeginFunc(clean, s.Pool, func(tx pgx.Tx) error {
		state := "unconfirmed"
		if owned {
			state = "cleanup"
		}
		tag, e := tx.Exec(clean, "UPDATE buckets SET state=$1 WHERE id=$2 AND workspace_id=$3 AND state='provisioning' AND generation=1", state, id, a.WorkspaceID)
		if e != nil || tag.RowsAffected() != 1 {
			return e
		}
		return worker.Enqueue(clean, tx, a.WorkspaceID, id, "bucket_cleanup", 1)
	})
	s.Queue.Notify()
}

type Cleanup struct{ S *Service }

func (c Cleanup) name(ctx context.Context, j worker.Job) (string, error) {
	var b, state string
	e := c.S.Pool.QueryRow(ctx, "SELECT rustfs_bucket_name,state FROM buckets WHERE id=$1 AND workspace_id=$2 AND generation=$3 AND deleted_at IS NULL", j.AggregateID, j.WorkspaceID, j.Generation).Scan(&b, &state)
	if e == pgx.ErrNoRows {
		return "", nil
	}
	if e != nil {
		return "", e
	}
	if state == "unconfirmed" {
		return "", worker.Permanent
	}
	if state != "cleanup" {
		return "", nil
	}
	return b, nil
}
func (c Cleanup) Current(ctx context.Context, j worker.Job) (bool, error) {
	b, e := c.name(ctx, j)
	return b != "", e
}
func (c Cleanup) Check(ctx context.Context, j worker.Job) (bool, error) {
	b, e := c.name(ctx, j)
	if e != nil || b == "" {
		return false, e
	}
	absent, e := c.S.Driver.Absent(ctx, b)
	if e != nil || !absent {
		return false, e
	}
	_, e = c.S.Pool.Exec(ctx, "UPDATE buckets SET deleted_at=now(),state='deleted' WHERE id=$1 AND generation=$2 AND state='cleanup'", j.AggregateID, j.Generation)
	return true, e
}
func (c Cleanup) Apply(ctx context.Context, j worker.Job) error {
	b, e := c.name(ctx, j)
	if e != nil || b == "" {
		return e
	}
	return c.S.Driver.Remove(ctx, b)
}
