package transport

import (
	"bytes"
	"github.com/gin-gonic/gin"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
	"zeno.local/api/internal/platform"
)

func TestBoundary(t *testing.T) {
	var logs bytes.Buffer
	r, err := Router("https://app", nil, time.Second, platform.NewLogger(&logs))
	if err != nil {
		t.Fatal(err)
	}
	r.GET("/panic", func(c *gin.Context) { panic("canary") })
	r.GET("/invalid", func(c *gin.Context) {
		Fail(c, Fault{400, "VALIDATION_ERROR", "Invalid", map[string]any{"field": "email"}})
	})
	r.GET("/ip", func(c *gin.Context) {
		if _, ok := c.Request.Context().Deadline(); !ok {
			t.Error("no deadline")
		}
		c.String(200, c.ClientIP())
	})
	for _, v := range []struct {
		path         string
		size, status int
		want         string
	}{{"/ip", 0, 200, "192.0.2.1"}, {"/panic", 0, 500, "INTERNAL_ERROR"}, {"/invalid", 0, 400, "email"}, {"/api/health", 0, 200, `{"status":"ok"}`}, {"/ip", MaxBody + 1, 413, "VALIDATION_ERROR"}, {"/missing", 0, 404, "NOT_FOUND"}} {
		req := httptest.NewRequest("GET", v.path+"?secret=canary", strings.NewReader(strings.Repeat("x", v.size)))
		req.Header.Set("X-Forwarded-For", "10.1.2.3")
		req.Header.Set("Cookie", "token=canary")
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)
		if w.Code != v.status || !strings.Contains(w.Body.String(), v.want) || strings.Contains(logs.String()+w.Body.String(), "canary") {
			t.Error(v.path, w.Code)
		}
	}
}
