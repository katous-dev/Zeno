package auth

import (
	"bytes"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func (s *Service) refresh(c *gin.Context) (any, error) {
	raw, _ := c.Cookie("refresh_token")
	if raw == "" {
		return nil, unauthorized
	}
	ctx := c.Request.Context()
	hash := digest(raw)
	var access, next string
	var reuse bool
	err := pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		var id, sid uuid.UUID
		e := tx.QueryRow(ctx, `SELECT user_id,id FROM auth_sessions WHERE current_token_hash=$1 OR previous_token_hash=$1 OR id IN(SELECT session_id FROM session_history WHERE token_hash=$1 AND expires_at>now())`, hash).Scan(&id, &sid)
		if e != nil {
			return unauthorized
		}
		if e = lockUser(ctx, tx, id); e != nil {
			return e
		}
		var current, previous []byte
		var revoked, expired, grace bool
		e = tx.QueryRow(ctx, `SELECT current_token_hash,previous_token_hash,revoked_at IS NOT NULL,expires_at<=now(),coalesce(rotated_at>=clock_timestamp()-interval '15 seconds' AND ip=$2::text::inet AND user_agent=$3,false) FROM auth_sessions WHERE id=$1 FOR UPDATE`, sid, c.ClientIP(), c.Request.UserAgent()).Scan(&current, &previous, &revoked, &expired, &grace)
		if e != nil {
			return unauthorized
		}
		if expired {
			return fault(401, "TOKEN_EXPIRED", "Refresh token has expired")
		}
		if revoked {
			return unauthorized
		}
		u, e := account(ctx, tx, id)
		if e != nil {
			return unauthorized
		}
		if e = active(u); e != nil {
			return e
		}
		if bytes.Equal(current, hash) {
			next = token()
			_, e = tx.Exec(ctx, "INSERT INTO session_history(session_id,token_hash,expires_at) SELECT id,current_token_hash,expires_at FROM auth_sessions WHERE id=$1", sid)
			if e != nil {
				return e
			}
			_, e = tx.Exec(ctx, `UPDATE auth_sessions SET previous_token_hash=current_token_hash,current_token_hash=$1,rotated_at=clock_timestamp(),expires_at=now()+interval '7 days',ip=$3::text::inet,user_agent=$4 WHERE id=$2`, digest(next), sid, c.ClientIP(), c.Request.UserAgent())
			if e != nil {
				return e
			}
		} else if !bytes.Equal(hash, previous) || !grace {
			reuse = true
			return revoke(ctx, tx, id, "refresh_reuse")
		}
		access, e = s.sign(u)
		return e
	})
	if err != nil {
		return nil, err
	}
	if reuse {
		return nil, fault(401, "TOKEN_REUSE_DETECTED", "Refresh token reuse detected. All active sessions have been revoked.")
	}
	if next != "" {
		s.cookie(c, next)
	}
	return gin.H{"accessToken": access}, nil
}
