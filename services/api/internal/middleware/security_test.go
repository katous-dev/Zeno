package middleware

import (
	"bytes"
	"context"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"net/http/httptest"
	"strings"
	"testing"
	"zeno.local/api/internal/platform"
	"zeno.local/api/internal/queries"
)

type membership struct{ p queries.PersonalRow }

func (m membership) Personal(context.Context, uuid.UUID) (queries.PersonalRow, error) {
	return m.p, nil
}
func TestMiddleware(t *testing.T) {
	const origin = "https://app.test"
	var log bytes.Buffer
	r := gin.New()
	r.Use(Redact(platform.NewLogger(&log)), CORS(origin))
	ok := func(c *gin.Context) { c.Status(200) }
	r.POST("/refresh", CSRF(origin), ok)
	p := queries.PersonalRow{UserID: uuid.New(), WorkspaceID: uuid.New(), Role: "user"}
	subject := func(c *gin.Context) (uuid.UUID, error) { return p.UserID, nil }
	r.GET("/admin", Workspace(subject, membership{p}), Admin, ok)
	r.GET("/who", Workspace(subject, membership{p}), func(c *gin.Context) { a, _ := Actor(c); c.String(200, a.WorkspaceID.String()) })
	r.GET("/missing", Workspace(subject, membership{}), ok)
	p.Role = "super_admin"
	r.GET("/root", Workspace(subject, membership{p}), Admin, ok)
	r.GET("/panic", func(c *gin.Context) { panic("canary") })
	limit := Limit(1)
	r.GET("/busy", limit, limit, ok)
	for _, v := range []struct {
		verb, path, from string
		code             int
	}{{"POST", "/refresh", "", 403}, {"POST", "/refresh", "null", 403}, {"POST", "/refresh", origin, 200}, {"OPTIONS", "/refresh", origin, 204}, {"OPTIONS", "/refresh", origin + ".evil", 403}, {"GET", "/admin", "", 403}, {"GET", "/root", "", 200}, {"GET", "/missing", "", 403}, {"GET", "/who", "", 200}, {"GET", "/busy", "", 429}, {"GET", "/panic", "", 500}} {
		req := httptest.NewRequest(v.verb, v.path+"?workspace_id=canary&X-Amz-Signature=canary", nil)
		if v.from != "" {
			req.Header.Set("Origin", v.from)
		}
		for _, h := range []string{"Cookie", "Authorization", "X-Workspace-ID", "X-Request-ID"} {
			req.Header.Set(h, "canary")
		}
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)
		if w.Code != v.code || strings.Contains(log.String()+w.Body.String(), "canary") || v.path == "/who" && w.Body.String() != p.WorkspaceID.String() || v.code == 204 && w.Header().Get("Access-Control-Allow-Origin") != origin {
			t.Error(v, w.Code)
		}
	}
}
