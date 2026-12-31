package auth

import (
	"context"
	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
)

func (s *Service) reset(ctx context.Context, in input) (any, error) {
	if length(in.NewPassword) < 8 || length(in.NewPassword) > 128 {
		return nil, bad
	}
	hash, e := password(ctx, in.NewPassword, "")
	if e != nil {
		return nil, e
	}
	e = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		id, e := consume(ctx, tx, in.Token, "reset_password")
		if e != nil {
			return e
		}
		tag, e := tx.Exec(ctx, "UPDATE users SET password_hash=$1 WHERE id=$2 AND status='active'", hash, id)
		if e != nil {
			return e
		}
		if tag.RowsAffected() != 1 {
			return unauthorized
		}
		return revoke(ctx, tx, id, "password_reset")
	})
	return gin.H{"message": "Password has been reset successfully"}, e
}
