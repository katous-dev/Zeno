package buckets

import (
	"context"
	"github.com/jackc/pgx/v5"
	"strings"
)

func (s *Service) erase(ctx context.Context, a Actor, b Bucket, in Input, remove bool) error {
	if !remove && strings.TrimSpace(in.ConfirmName) != b.Physical {
		return invalid
	}
	if remove {
		_, n, e := s.Driver.Scan(ctx, b.Physical)
		if e != nil {
			return offline
		}
		pending, err := s.Driver.HasUploads(ctx, b.Physical)
		if err != nil {
			return offline
		}
		if n > 0 || pending {
			return Fault(409, "BUCKET_NOT_EMPTY", "Bucket is not empty")
		}
		rows, e := s.Pool.Query(ctx, "SELECT access_key_id FROM access_keys WHERE workspace_id=$1 AND bucket_id=$2 AND revoked_at IS NULL", a.WorkspaceID, b.ID)
		if e != nil {
			return e
		}
		keys, e := pgx.CollectRows(rows, pgx.RowTo[string])
		if e != nil {
			return e
		}
		for _, key := range keys {
			if s.Admin.Delete(ctx, key) != nil {
				return offline
			}
		}
		if s.Driver.Remove(ctx, b.Physical) != nil {
			return offline
		}
	} else if s.Driver.Empty(ctx, b.Physical) != nil {
		return offline
	}
	e := pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if _, e := tx.Exec(ctx, "SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", a.WorkspaceID); e != nil {
			return e
		}
		if _, e := tx.Exec(ctx, "UPDATE upload_reservations SET status=CASE WHEN status='committed' THEN 'settled' ELSE 'aborted' END WHERE workspace_id=$1 AND bucket_id=$2 AND status IN ('active','finalizing','reconciling','committed')", a.WorkspaceID, b.ID); e != nil {
			return e
		}
		if e := Retire(ctx, tx, a.WorkspaceID, b.ID, nil); e != nil {
			return e
		}
		if remove {
			for _, q := range []string{"UPDATE access_keys SET status='revoked',revoked_at=now()", "UPDATE media_api_keys SET status='revoked',revoked_at=now()"} {
				if _, e := tx.Exec(ctx, q+" WHERE bucket_id=$1 AND workspace_id=$2 AND revoked_at IS NULL", b.ID, a.WorkspaceID); e != nil {
					return e
				}
			}
			tag, e := tx.Exec(ctx, "UPDATE buckets SET state='deleted',deleted_at=now(),generation=generation+1 WHERE id=$1 AND workspace_id=$2 AND generation=$3 AND state='active'", b.ID, a.WorkspaceID, b.Generation)
			if e != nil {
				return e
			}
			if tag.RowsAffected() != 1 {
				return conflict
			}
		}
		return Recount(ctx, tx, a.WorkspaceID)
	})
	if e != nil {
		return e
	}
	s.Queue.Notify()
	if e = s.Invalidate(ctx, b.Physical); e != nil {
		return offline
	}
	if !remove {
		return s.Sync(ctx, a)
	}
	return nil
}
