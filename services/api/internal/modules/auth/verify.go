package auth

import (
	"context"
	"errors"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"zeno.local/api/internal/queries"
	"zeno.local/api/internal/storage"
)

func (s *Service) resend(ctx context.Context, email string, reset bool) (any, error) {
	msg, status, kind := "If an unverified account exists for this email, a verification link has been sent.", "pending", "verify"
	if reset {
		msg, status, kind = "If an account exists for this email, a password reset link has been sent.", "active", "reset"
	}
	reply := gin.H{"message": msg}
	if !s.mailAllowed(ctx, email, kind) {
		return reply, nil
	}
	err := pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		var id uuid.UUID
		e := tx.QueryRow(ctx, "SELECT id FROM users WHERE email=$1 AND status=$2 FOR UPDATE", email, status).Scan(&id)
		if errors.Is(e, pgx.ErrNoRows) {
			return nil
		}
		if e != nil {
			return e
		}
		return s.send(ctx, tx, id, email, reset)
	})
	return reply, err
}
func consume(ctx context.Context, tx pgx.Tx, raw, purpose string) (uuid.UUID, error) {
	var id uuid.UUID
	e := tx.QueryRow(ctx, "SELECT user_id FROM auth_tokens WHERE token_hash=$1 AND purpose=$2", digest(raw), purpose).Scan(&id)
	if e == nil {
		e = lockUser(ctx, tx, id)
	}
	if e == nil {
		id, e = queries.New(tx).ConsumeToken(ctx, queries.ConsumeTokenParams{TokenHash: digest(raw), Purpose: purpose})
	}
	if errors.Is(e, pgx.ErrNoRows) {
		return uuid.Nil, fault(401, "UNAUTHORIZED", "Invalid or expired token")
	}
	return id, e
}
func (s *Service) verify(ctx context.Context, raw string) (any, error) {
	e := pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		id, e := consume(ctx, tx, raw, "verify_email")
		if e != nil {
			return e
		}
		var i storage.Identity
		e = tx.QueryRow(ctx, `SELECT w.rustfs_iam_user,w.storage_prefix FROM workspaces w JOIN users u ON u.id=w.personal_user_id WHERE u.id=$1 AND u.status='pending' AND w.status='active' AND w.deleted_at IS NULL FOR UPDATE OF w`, id).Scan(&i.ID, &i.Prefix)
		if e != nil {
			return unauthorized
		}
		if len(s.IAMKey) < 32 {
			return storage.Unavailable
		}
		i = storage.WorkspaceIdentity(s.IAMKey, i.ID, i.Prefix)
		if e = s.IAM.Provision(ctx, i); e != nil {
			return fault(503, "STORAGE_UNAVAILABLE", "Storage unavailable")
		}
		if _, e = tx.Exec(ctx, "UPDATE workspaces SET iam_provisioned_at=now(),infra_sync_status='synced' WHERE personal_user_id=$1", id); e != nil {
			return e
		}
		_, e = tx.Exec(ctx, "UPDATE users SET status='active',verified_at=now() WHERE id=$1", id)
		return e
	})
	return gin.H{"verified": true, "message": "Email verified successfully"}, e
}
