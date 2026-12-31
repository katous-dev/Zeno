package auth

import (
	"encoding/hex"
	"errors"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func (s *Service) login(c *gin.Context, in input) (any, error) {
	if in.Password == "" || length(in.Password) > 128 {
		return nil, bad
	}
	ctx := c.Request.Context()
	key := "zeno:failed:" + hex.EncodeToString(digest(c.ClientIP()+"|"+in.Email))
	if s.Limits.blocked(ctx, key, 10) {
		return nil, limited
	}
	var id uuid.UUID
	var hash string
	err := s.Pool.QueryRow(ctx, "SELECT id,password_hash FROM users WHERE email=$1", in.Email).Scan(&id, &hash)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	if hash == "" {
		hash = "$argon2id$v=19$m=65536,t=3,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	}
	if _, e := password(ctx, in.Password, hash); e != nil || err != nil {
		if !s.Limits.allow(ctx, key, 10, 900) {
			return nil, limited
		}
		return nil, invalidLogin
	}
	var u accountInfo
	var access string
	raw := token()
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		var current string
		if e := tx.QueryRow(ctx, "SELECT password_hash FROM users WHERE id=$1 FOR UPDATE", id).Scan(&current); e != nil || current != hash {
			return invalidLogin
		}
		var e error
		u, e = account(ctx, tx, id)
		if e != nil {
			return e
		}
		if e = active(u); e != nil {
			return e
		}
		sid, e := uuid.NewV7()
		if e != nil {
			return e
		}
		_, e = tx.Exec(ctx, `INSERT INTO auth_sessions(id,user_id,current_token_hash,expires_at,ip,user_agent) VALUES($1,$2,$3,now()+interval '7 days',$4::text::inet,$5)`, sid, id, digest(raw), c.ClientIP(), c.Request.UserAgent())
		if e != nil {
			return e
		}
		access, e = s.sign(u)
		return e
	})
	if err != nil {
		return nil, err
	}
	s.Limits.reset(ctx, key)
	s.cookie(c, raw)
	return gin.H{"accessToken": access, "user": u.summary()}, nil
}
