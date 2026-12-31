package buckets

import (
	"context"
	"github.com/jackc/pgx/v5"
)

func (s *Service) resize(ctx context.Context, a Actor, b Bucket, n int64) error {
	if n <= 0 {
		return invalid
	}
	if n < b.Quota {
		if e := s.Sync(ctx, a); e != nil {
			return e
		}
	} else if e := s.Check(ctx, false); e != nil {
		return e
	}
	set := func(ctx context.Context, from, to int64) error {
		return pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
			if e := Allocate(ctx, tx, a, b.ID, to); e != nil {
				return e
			}
			tag, e := tx.Exec(ctx, `UPDATE buckets SET quota_bytes=$1,updated_at=now() WHERE id=$2 AND workspace_id=$3 AND state='active' AND quota_bytes=$4 AND generation=$5 AND synced_used_bytes+
(SELECT coalesce(sum(CASE WHEN status='committed' THEN greatest(0,actual_net_bytes) ELSE net_reserved_bytes END),0) FROM upload_reservations WHERE bucket_id=$2 AND status IN ('active','finalizing','reconciling','committed'))<=$1`, to, b.ID, a.WorkspaceID, from, b.Generation)
			if e != nil {
				return e
			}
			if tag.RowsAffected() != 1 {
				return exceeded
			}
			return nil
		})
	}
	if n > b.Quota {
		if e := set(ctx, b.Quota, n); e != nil {
			return e
		}
	}
	if e := s.Admin.Quota(ctx, b.Physical, n); e != nil {
		return offline
	}
	if n < b.Quota {
		return set(ctx, b.Quota, n)
	}
	return nil
}
