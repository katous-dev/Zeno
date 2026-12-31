package accesskeys

import (
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	transport "zeno.local/api/internal/http"
	"zeno.local/api/internal/middleware"
)

func (s *Service) Register(g *gin.RouterGroup) {
	s.B.Queue.Handlers["key_revoke"] = s
	r := g.Group("/access-keys")
	handle := func(c *gin.Context) {
		a, ok := middleware.Actor(c)
		if !ok {
			c.AbortWithStatus(401)
			return
		}
		ctx := c.Request.Context()
		status := 200
		var out gin.H
		var e error
		switch c.Request.Method {
		case "GET":
			out, e = s.List(ctx, a)
		case "POST":
			var in Input
			if c.ShouldBindJSON(&in) != nil {
				transport.Fail(c, invalid)
				return
			}
			out, e = s.Create(ctx, a, in, c.GetHeader("Idempotency-Key"))
			status = 201
			c.Header("Cache-Control", "no-store")
		case "DELETE":
			id, err := uuid.Parse(c.Param("keyId"))
			if err != nil {
				transport.Fail(c, invalid)
				return
			}
			e = s.Revoke(ctx, a.WorkspaceID, id)
			out = gin.H{"ok": true}
		}
		if e != nil {
			transport.Fail(c, e)
			return
		}
		c.JSON(status, out)
	}
	r.GET("", handle)
	r.POST("", handle)
	r.DELETE("/:keyId", handle)
}
