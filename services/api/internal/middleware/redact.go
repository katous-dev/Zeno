package middleware

import (
	"github.com/gin-gonic/gin"
	"time"
	"zeno.local/api/internal/platform"
)

// Never serialize client headers, path, query, request bodies or panic values.
func Redact(log *platform.Logger) gin.HandlerFunc {
	return func(c *gin.Context) {
		id := platform.NewTrace()
		start := time.Now()
		c.Header("X-Request-ID", id.String())
		defer func() {
			if recover() != nil {
				c.Abort()
				if !c.Writer.Written() {
					deny(c, 500, "INTERNAL_ERROR")
				}
			}
			log.Request(id, c.Writer.Status(), time.Since(start))
		}()
		c.Next()
	}
}
