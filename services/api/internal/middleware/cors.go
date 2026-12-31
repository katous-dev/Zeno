package middleware

import (
	"github.com/gin-gonic/gin"
	"net/http"
)

func deny(c *gin.Context, status int, code string) {
	c.AbortWithStatusJSON(status, gin.H{"error": gin.H{"code": code, "message": http.StatusText(status)}})
}
func CORS(origin string) gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Writer.Header().Add("Vary", "Origin")
		values := c.Request.Header.Values("Origin")
		if len(values) == 0 {
			return
		}
		if len(values) != 1 || values[0] != origin || origin == "" {
			deny(c, 403, "CSRF_ORIGIN_MISMATCH")
			return
		}
		c.Header("Access-Control-Allow-Origin", origin)
		c.Header("Access-Control-Allow-Credentials", "true")
		if c.Request.Method == "OPTIONS" {
			c.Header("Access-Control-Allow-Headers", "Authorization, Content-Type, Idempotency-Key")
			c.Header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS")
			c.AbortWithStatus(204)
		}
	}
}
