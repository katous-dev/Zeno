package transport

import (
	"errors"
	"github.com/gin-gonic/gin"
)

type Fault struct {
	Status        int
	Code, Message string
	Details       map[string]any
}

func (f Fault) Error() string { return f.Code }
func Fail(c *gin.Context, err error) {
	var f Fault
	if !errors.As(err, &f) || f.Status < 400 || f.Status > 599 || f.Status == 500 {
		f = Fault{500, "INTERNAL_ERROR", "Internal server error", nil}
	}
	body := gin.H{"code": f.Code, "message": f.Message}
	if f.Details != nil {
		body["details"] = f.Details
	}
	c.AbortWithStatusJSON(f.Status, gin.H{"error": body})
}
