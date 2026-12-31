package media

import (
	"crypto/hmac"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"strconv"
	transport "zeno.local/api/internal/http"
	"zeno.local/api/internal/middleware"
)

func (s *Service) Register(r *gin.Engine, protected *gin.RouterGroup) {
	s.B.Queue.Handlers["media_webhook"] = Delivery{s}
	s.B.Queue.Handlers["derived_cleanup"] = Cleanup{s}
	s.Objects.CompleteMedia = s.Portal
	handle := func(op, scope string) gin.HandlerFunc {
		return func(c *gin.Context) {
			ctx := c.Request.Context()
			var a Actor
			var k Key
			var e error
			var out any
			var ok bool
			code := 200
			if scope == "internal" {
				if len(s.Internal) < 32 || !hmac.Equal([]byte(c.GetHeader("X-Zeno-Internal-Secret")), []byte(s.Internal)) {
					transport.Fail(c, forbidden)
					return
				}
			} else if scope != "" {
				a, k, e = s.authenticate(ctx, c.GetHeader("Authorization"), scope)
				if e != nil {
					transport.Fail(c, e)
					return
				}
			} else {
				a, ok = middleware.Actor(c)
				if !ok {
					transport.Fail(c, forbidden)
					return
				}
			}
			var id uuid.UUID
			for _, p := range c.Params {
				id, e = uuid.Parse(p.Value)
				if e != nil {
					transport.Fail(c, invalid)
					return
				}
			}
			c.Header("Cache-Control", "no-store")
			switch op {
			case "keys":
				out, e = s.listKeys(ctx, a)
			case "create":
				var input Key
				if c.ShouldBindJSON(&input) != nil {
					e = invalid
					break
				}
				code = 201
				out, e = s.createKey(ctx, a, input)
			case "rotate", "delete":
				out, e = s.alterKey(ctx, a, id, op == "rotate")
			case "list":
				out, e = s.list(ctx, a, c.Query("bucketId"))
			case "get":
				out, e = s.get(ctx, a, k, id)
			case "sign":
				var in SignInput
				if c.ShouldBindJSON(&in) != nil {
					e = invalid
					break
				}
				out, e = s.sign(ctx, a, k, in)
			case "init", "complete":
				var in Upload
				if c.Request.ContentLength != 0 && c.ShouldBindJSON(&in) != nil {
					e = invalid
					break
				}
				if op == "init" {
					out, e = s.init(ctx, a, k, in)
				} else {
					out, e = s.complete(ctx, a, k, id, in)
				}
			case "callback":
				var in Result
				if c.ShouldBindJSON(&in) != nil {
					e = invalid
					break
				}
				if raw := c.GetHeader("X-Zeno-Claim-Attempt"); raw != "" {
					in.Attempt, e = strconv.Atoi(raw)
					if e != nil || in.Attempt < 0 {
						e = invalid
						break
					}
				}
				out, e = s.callback(ctx, id, in)
			}
			if e != nil {
				transport.Fail(c, e)
				return
			}
			c.JSON(code, out)
		}
	}
	g := protected.Group("/media")
	g.GET("/keys", handle("keys", ""))
	g.POST("/keys", handle("create", ""))
	g.POST("/keys/:id/rotate-webhook-secret", handle("rotate", ""))
	g.DELETE("/keys/:id", handle("delete", ""))
	g.GET("/assets", handle("list", ""))
	g.POST("/urls/sign", handle("sign", ""))
	v := r.Group("/api/v1/media")
	v.POST("/uploads/init", handle("init", "upload"))
	v.POST("/uploads/:id/complete", handle("complete", "upload"))
	v.GET("/assets/:id", handle("get", "read_jobs"))
	v.POST("/urls/sign", handle("sign", "sign_url"))
	r.POST("/api/internal/media/jobs/:id/complete", handle("callback", "internal"))
}
