package admin

import (
	"context"
	"encoding/binary"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"time"
	"zeno.local/api/internal/modules/auditlogs"
	"zeno.local/api/internal/storage"
	"zeno.local/api/internal/worker"
)

func (s *Service) change(ctx context.Context, actor, target uuid.UUID, lock bool) error {
	if actor == target {
		return invalid
	}
	var w uuid.UUID
	var generation int64
	var done bool
	e := pgx.BeginFunc(ctx, s.B.Pool, func(tx pgx.Tx) error {
		var state, sync string
		e := tx.QueryRow(ctx, `SELECT w.id,u.status,w.policy_version,w.infra_sync_status FROM users u JOIN workspaces w ON w.personal_user_id=u.id WHERE u.id=$1 AND w.deleted_at IS NULL AND u.role='user' FOR UPDATE OF u,w`, target).Scan(&w, &state, &generation, &sync)
		if e == pgx.ErrNoRows {
			return missing
		}
		if e != nil {
			return e
		}
		if state == "pending" {
			return conflict
		}
		action := "admin.tenant_suspend"
		if lock && state == "suspended" || !lock && state == "active" {
			done = sync == "synced"
			return nil
		}
		if !lock && sync != "synced" {
			return pending
		}
		generation++
		if lock {
			for _, query := range []string{
				"UPDATE users SET status='suspended',auth_version=auth_version+1,tokens_valid_after=clock_timestamp(),updated_at=now() WHERE id=$1",
				"UPDATE auth_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL",
				"UPDATE auth_tokens SET consumed_at=now() WHERE user_id=$1 AND consumed_at IS NULL",
			} {
				if _, e = tx.Exec(ctx, query, target); e != nil {
					return e
				}
			}
			for _, query := range []string{
				"UPDATE workspaces SET status='suspended',policy_version=policy_version+1,infra_sync_status='pending' WHERE id=$1",
				"UPDATE access_keys SET status='revoking' WHERE workspace_id=$1 AND revoked_at IS NULL",
				"UPDATE media_api_keys SET status='revoked',revoked_at=now() WHERE workspace_id=$1 AND revoked_at IS NULL",
				"UPDATE buckets SET is_public_read=false,public_access_block=true WHERE workspace_id=$1 AND deleted_at IS NULL",
			} {
				if _, e = tx.Exec(ctx, query, w); e != nil {
					return e
				}
			}
		} else {
			action = "admin.tenant_unsuspend"
			_, e = tx.Exec(ctx, "UPDATE workspaces SET policy_version=policy_version+1,infra_sync_status='restoring',rustfs_iam_user=$1 WHERE id=$2", "zeno-"+uuid.NewString(), w)
			if e != nil {
				return e
			}
		}
		if e = auditlogs.Record(ctx, tx, actor, target, w, action); e != nil {
			return e
		}
		return worker.Enqueue(ctx, tx, w, w, "tenant_access", generation)
	})
	if e != nil || done {
		return e
	}
	defer s.B.Queue.Notify()
	j := worker.Job{WorkspaceID: pgtype.UUID{Bytes: w, Valid: true}, AggregateID: w, Generation: generation}
	if e = s.Apply(ctx, j); e != nil {
		return pending
	}
	if ok, e := s.Check(ctx, j); e != nil || !ok {
		return pending
	}
	return nil
}
func (s *Service) Current(ctx context.Context, j worker.Job) (bool, error) {
	var ok bool
	e := s.B.Pool.QueryRow(ctx, "SELECT EXISTS(SELECT FROM workspaces WHERE id=$1 AND policy_version=$2 AND deleted_at IS NULL)", j.AggregateID, j.Generation).Scan(&ok)
	return ok, e
}
func (s *Service) Check(ctx context.Context, j worker.Job) (bool, error) {
	var ok bool
	e := s.B.Pool.QueryRow(ctx, "SELECT EXISTS(SELECT FROM workspaces WHERE id=$1 AND policy_version=$2 AND infra_sync_status='synced')", j.AggregateID, j.Generation).Scan(&ok)
	return ok, e
}
func (s *Service) Apply(ctx context.Context, j worker.Job) error {
	w := j.AggregateID
	return worker.Cron(ctx, s.B.Pool, int64(binary.BigEndian.Uint64(w[:8])), func(ctx context.Context) error {
		var i storage.Identity
		var sync string
		var target uuid.UUID
		e := s.B.Pool.QueryRow(ctx, `SELECT rustfs_iam_user,storage_prefix,infra_sync_status,personal_user_id FROM workspaces WHERE id=$1 AND policy_version=$2`, w, j.Generation).Scan(&i.ID, &i.Prefix, &sync, &target)
		if e != nil {
			return e
		}
		if sync == "synced" {
			return nil
		}
		if sync == "restoring" {
			return s.restore(ctx, j, i, target)
		}
		if sync != "pending" {
			return conflict
		}
		rows, e := s.B.Pool.Query(ctx, "SELECT access_key_id FROM access_keys WHERE workspace_id=$1 AND revoked_at IS NULL", w)
		if e != nil {
			return e
		}
		keys, e := pgx.CollectRows(rows, pgx.RowTo[string])
		if e != nil {
			return e
		}
		failed := s.B.Admin.Suspend(ctx, i, keys) != nil
		rows, e = s.B.Pool.Query(ctx, "SELECT rustfs_bucket_name FROM buckets WHERE workspace_id=$1 AND state='active' AND deleted_at IS NULL", w)
		if e != nil {
			return e
		}
		names, e := pgx.CollectRows(rows, pgx.RowTo[string])
		if e != nil {
			return e
		}
		for _, b := range names {
			if s.B.Driver.Access(ctx, b, false) != nil {
				failed = true
			}
			if s.B.Invalidate(ctx, b) != nil {
				failed = true
			}
		}
		if failed {
			clean, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
			defer cancel()
			aid, _ := uuid.NewV7()
			_, _ = s.B.Pool.Exec(clean, `INSERT INTO audit_logs(id,workspace_id,target_user_id,action,resource_type) VALUES($1,$2,$3,'admin.suspend_pending','workspace')`, aid, w, target)
			return pending
		}
		return pgx.BeginFunc(ctx, s.B.Pool, func(tx pgx.Tx) error {
			tag, e := tx.Exec(ctx, "UPDATE workspaces SET infra_sync_status='synced' WHERE id=$1 AND status='suspended' AND policy_version=$2 AND infra_sync_status='pending'", w, j.Generation)
			if e != nil {
				return e
			}
			if tag.RowsAffected() != 1 {
				return conflict
			}
			_, e = tx.Exec(ctx, "UPDATE access_keys SET revoked_at=now(),status='revoked' WHERE workspace_id=$1 AND status='revoking'", w)
			return e
		})
	})
}
