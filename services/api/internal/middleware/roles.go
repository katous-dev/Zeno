package middleware

import "github.com/gin-gonic/gin"

func Admin(c *gin.Context) {
	if p, ok := Actor(c); !ok || p.Role != "super_admin" {
		deny(c, 403, "FORBIDDEN")
	}
}
