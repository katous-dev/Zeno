package admin

import (
	"context"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"zeno.local/api/internal/storage"
	"zeno.local/api/internal/worker"
)

func (s *Service) restore(ctx context.Context, j worker.Job, i storage.Identity, target uuid.UUID) error {
	if e := s.B.Admin.Provision(ctx, storage.WorkspaceIdentity(s.IAMKey, i.ID, i.Prefix)); e != nil {
		return pending
	}
	return pgx.BeginFunc(ctx, s.B.Pool, func(tx pgx.Tx) error {
		if _, e := tx.Exec(ctx, "UPDATE users SET status='active',tokens_valid_after=clock_timestamp(),auth_version=auth_version+1,updated_at=now() WHERE id=$1 AND status='suspended'", target); e != nil {
			return e
		}
		tag, e := tx.Exec(ctx, "UPDATE workspaces SET status='active',infra_sync_status='synced',iam_provisioned_at=now() WHERE id=$1 AND policy_version=$2 AND infra_sync_status='restoring'", j.AggregateID, j.Generation)
		if e != nil {
			return e
		}
		if tag.RowsAffected() != 1 {
			return conflict
		}
		return nil
	})
}
