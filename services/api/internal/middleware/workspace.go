package middleware

import (
	"context"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"zeno.local/api/internal/queries"
)

type Membership interface {
	Personal(context.Context, uuid.UUID) (queries.PersonalRow, error)
}
type Subject func(*gin.Context) (uuid.UUID, error)

const actorKey = "zeno.actor"

func Actor(c *gin.Context) (queries.PersonalRow, bool) {
	v, _ := c.Get(actorKey)
	p, ok := v.(queries.PersonalRow)
	return p, ok
}
func Workspace(verify Subject, db Membership) gin.HandlerFunc {
	return func(c *gin.Context) {
		id, err := verify(c)
		if err != nil || id == uuid.Nil {
			deny(c, 401, "UNAUTHORIZED")
			return
		}
		p, err := db.Personal(c.Request.Context(), id)
		if err != nil || p.UserID != id || p.WorkspaceID == uuid.Nil {
			deny(c, 403, "FORBIDDEN")
			return
		}
		c.Set(actorKey, p)
	}
}
