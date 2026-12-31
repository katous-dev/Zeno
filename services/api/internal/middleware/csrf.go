package middleware

import "github.com/gin-gonic/gin"

func CSRF(origin string) gin.HandlerFunc {
	return func(c *gin.Context) {
		if origin == "" || len(c.Request.Header.Values("Origin")) != 1 || c.GetHeader("Origin") != origin {
			deny(c, 403, "CSRF_ORIGIN_MISMATCH")
		}
	}
}
