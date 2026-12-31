package accesskeys

import (
	"context"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"time"
	"zeno.local/api/internal/modules/buckets"
	"zeno.local/api/internal/worker"
)

func (s *Service) Revoke(ctx context.Context, w, id uuid.UUID) error {
	var access, status string
	e := pgx.BeginFunc(ctx, s.B.Pool, func(tx pgx.Tx) error {
		e := tx.QueryRow(ctx, "SELECT access_key_id,status FROM access_keys WHERE id=$1 AND workspace_id=$2 FOR UPDATE", id, w).Scan(&access, &status)
		if e == pgx.ErrNoRows {
			return buckets.Fault(404, "NOT_FOUND", "Access key not found")
		}
		if e != nil {
			return e
		}
		if status == "revoked" || status == "expired" {
			return nil
		}
		if _, e = tx.Exec(ctx, "UPDATE access_keys SET status='revoking' WHERE id=$1", id); e != nil {
			return e
		}
		if e = audit(ctx, tx, w, id, "access_key_revoke_requested"); e != nil {
			return e
		}
		return worker.Enqueue(ctx, tx, w, id, "key_revoke", 1)
	})
	if e != nil || status == "revoked" || status == "expired" {
		return e
	}
	defer s.B.Queue.Notify()
	return s.remove(ctx, w, id, access)
}
func (s *Service) remove(ctx context.Context, w, id uuid.UUID, access string) error {
	if e := s.B.Admin.Delete(ctx, access); e != nil {
		return pending
	}
	return pgx.BeginFunc(ctx, s.B.Pool, func(tx pgx.Tx) error {
		tag, e := tx.Exec(ctx, `UPDATE access_keys SET status=CASE WHEN expires_at<=now() THEN 'expired' ELSE 'revoked' END,revoked_at=now() WHERE id=$1 AND workspace_id=$2 AND status='revoking'`, id, w)
		if e != nil || tag.RowsAffected() == 0 {
			return e
		}
		return audit(ctx, tx, w, id, "access_key_revoked")
	})
}
func (s *Service) Current(ctx context.Context, j worker.Job) (bool, error) {
	var found bool
	e := s.B.Pool.QueryRow(ctx, "SELECT EXISTS(SELECT FROM access_keys WHERE id=$1 AND workspace_id=$2 AND status IN ('revoking','revoked','expired'))", j.AggregateID, j.WorkspaceID).Scan(&found)
	return found && j.Generation == 1, e
}
func (s *Service) Check(ctx context.Context, j worker.Job) (bool, error) {
	var done bool
	e := s.B.Pool.QueryRow(ctx, "SELECT revoked_at IS NOT NULL FROM access_keys WHERE id=$1 AND workspace_id=$2", j.AggregateID, j.WorkspaceID).Scan(&done)
	return done, e
}
func (s *Service) Apply(ctx context.Context, j worker.Job) error {
	var access string
	if e := s.B.Pool.QueryRow(ctx, "SELECT access_key_id FROM access_keys WHERE id=$1 AND workspace_id=$2 AND status='revoking'", j.AggregateID, j.WorkspaceID).Scan(&access); e != nil {
		return e
	}
	return s.remove(ctx, j.WorkspaceID.Bytes, j.AggregateID, access)
}
func (s *Service) Sweep(ctx context.Context) error {
	rows, e := s.B.Pool.Query(ctx, `SELECT workspace_id,id FROM access_keys WHERE (status='pending' AND created_at<now()-interval '5 minutes') OR (status='active' AND expires_at<=now()) ORDER BY created_at LIMIT 100`)
	if e != nil {
		return e
	}
	type item struct{ W, ID uuid.UUID }
	keys, e := pgx.CollectRows(rows, pgx.RowToStructByPos[item])
	if e != nil {
		return e
	}
	for _, k := range keys {
		if e = s.Revoke(ctx, k.W, k.ID); e != nil {
			return e
		}
	}
	return nil
}
func (s *Service) Run(ctx context.Context, report func()) {
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			if s.Sweep(ctx) != nil {
				report()
			}
		}
	}
}
