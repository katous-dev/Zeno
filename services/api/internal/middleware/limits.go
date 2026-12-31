package middleware

import "github.com/gin-gonic/gin"

func Limit(n int) gin.HandlerFunc {
	slots := make(chan struct{}, n)
	return func(c *gin.Context) {
		select {
		case slots <- struct{}{}:
			defer func() { <-slots }()
			c.Next()
		default:
			deny(c, 429, "RATE_LIMITED")
		}
	}
}
