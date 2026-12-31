package auth

import (
	"context"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func revoke(ctx context.Context, tx pgx.Tx, id uuid.UUID, action string) error {
	if _, e := tx.Exec(ctx, "UPDATE users SET auth_version=auth_version+1,tokens_valid_after=clock_timestamp() WHERE id=$1", id); e != nil {
		return e
	}
	if _, e := tx.Exec(ctx, "UPDATE auth_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL", id); e != nil {
		return e
	}
	aid, e := uuid.NewV7()
	if e != nil {
		return e
	}
	_, e = tx.Exec(ctx, "INSERT INTO audit_logs(id,target_user_id,action,resource_type) VALUES($1,$2,$3,'session')", aid, id, action)
	return e
}
