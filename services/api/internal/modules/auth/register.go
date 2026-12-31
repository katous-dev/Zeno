package auth

import (
	"context"
	"encoding/hex"
	"errors"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	ws "zeno.local/api/internal/modules/workspaces"
)

func (s *Service) mailAllowed(ctx context.Context, email, kind string) bool {
	return s.Limits.allow(ctx, "zeno:mail:"+kind+":"+hex.EncodeToString(digest(email)), 1, 60)
}
func (s *Service) send(ctx context.Context, tx pgx.Tx, id uuid.UUID, email string, reset bool) error {
	purpose, subject, path, seconds := "verify_email", "Verify your email", "verify-email", 86400
	if reset {
		purpose, subject, path, seconds = "reset_password", "Reset your password", "reset-password", 900
	}
	raw := token()
	tid, e := uuid.NewV7()
	if e != nil {
		return e
	}
	_, e = tx.Exec(ctx, `UPDATE auth_tokens SET consumed_at=now() WHERE user_id=$1 AND purpose=$2 AND consumed_at IS NULL`, id, purpose)
	if e != nil {
		return e
	}
	_, e = tx.Exec(ctx, `INSERT INTO auth_tokens(id,user_id,purpose,token_hash,expires_at) VALUES($1,$2,$3,$4,now()+$5*interval '1 second')`, tid, id, purpose, digest(raw), seconds)
	if e != nil {
		return e
	}
	return s.Mail.Send(ctx, email, subject, s.Origin+"/"+path+"?token="+raw)
}
func (s *Service) register(ctx context.Context, in input) (any, error) {
	if length(in.Password) < 8 || length(in.Password) > 128 || in.FullName == "" || length(in.FullName) > 120 {
		return nil, bad
	}
	if !s.mailAllowed(ctx, in.Email, "verify") {
		return nil, limited
	}
	hash, e := password(ctx, in.Password, "")
	if e != nil {
		return nil, e
	}
	var u accountInfo
	e = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		id, e := ws.Register(ctx, tx, ws.Input{Email: in.Email, Name: in.FullName, Hash: hash})
		if errors.Is(e, ws.Exists) {
			return fault(409, "CONFLICT", "Email is already registered")
		}
		if errors.Is(e, ws.Exhausted) {
			return fault(507, "QUOTA_EXCEEDED", "Storage budget exhausted")
		}
		if e != nil {
			return e
		}
		u, e = account(ctx, tx, id)
		if e != nil {
			return e
		}
		return s.send(ctx, tx, id, in.Email, false)
	})
	return gin.H{"user": u.summary(), "message": "Registration successful. Please verify your email address."}, e
}
