package auth

import "github.com/gin-gonic/gin"

func (s *Service) logout(c *gin.Context) (any, error) {
	raw, _ := c.Cookie("refresh_token")
	if raw != "" {
		_, e := s.Pool.Exec(c.Request.Context(), "UPDATE auth_sessions SET revoked_at=now() WHERE (current_token_hash=$1 OR previous_token_hash=$1) AND revoked_at IS NULL", digest(raw))
		if e != nil {
			return nil, e
		}
	}
	s.cookie(c, "")
	return gin.H{"ok": true}, nil
}
