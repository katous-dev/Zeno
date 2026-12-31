package auth

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"github.com/gin-gonic/gin"
	"github.com/redis/go-redis/v9"

	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"
	"zeno.local/api/internal/platform/mail"
	"zeno.local/api/internal/storage"
	"zeno.local/api/internal/testdb"
)

type failMail struct{}

func (failMail) Send(context.Context, string, string, string) error { return errors.New("canary") }

type offline struct{ storage.StorageIAMAdminDriver }

func (offline) Provision(context.Context, storage.Identity) error { return storage.Unavailable }
func TestAuthLifecycle(t *testing.T) {
	if os.Getenv("TEST_SMTP") == "" || os.Getenv("TEST_RUSTFS_URL") == "" {
		t.Skip("requires isolated Mailpit and RustFS")
	}
	pool := testdb.Open(t)
	const origin = "http://localhost:3000"
	s := &Service{IAMKey: []byte(token()), Pool: pool, Origin: origin, Mail: failMail{}, Key: []byte(token()), IAM: offline{}}
	gin.SetMode(gin.ReleaseMode)
	r := gin.New()
	s.RegisterRoutes(r)
	type reply struct {
		code                 int
		body, access, cookie string
	}
	call := func(path string, body map[string]string, cookie, access, from string) reply {
		method := "POST"
		if path == "me" {
			method = "GET"
		}
		data, _ := json.Marshal(body)
		req := httptest.NewRequest(method, "/api/auth/"+path, bytes.NewReader(data))
		req.Header.Set("Origin", from)
		req.Header.Set("User-Agent", "tab")
		if access != "" {
			req.Header.Set("Authorization", "Bearer "+access)
		}
		if cookie != "" {
			req.AddCookie(&http.Cookie{Name: "refresh_token", Value: cookie})
		}
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)
		var out struct{ AccessToken string }
		json.Unmarshal(w.Body.Bytes(), &out)
		var raw string
		for _, v := range w.Result().Cookies() {
			if !v.HttpOnly || v.Path != "/api/auth" || v.SameSite != http.SameSiteLaxMode || v.Secure {
				t.Error("cookie")
			}
			raw = v.Value
		}
		return reply{w.Code, w.Body.String(), out.AccessToken, raw}
	}
	check := func(got reply, status int, fragment string) {
		t.Helper()
		if got.code != status || !strings.Contains(got.body, fragment) || strings.Contains(got.body, "canary") {
			t.Fatalf("expected %d %s got %d", status, fragment, got.code)
		}
	}
	email := token()[:12] + "@example.org"
	in := map[string]string{"email": email, "password": "password1", "fullName": "Alice"}
	check(call("register", in, "", "", origin), 500, "INTERNAL_ERROR")
	var n int
	if e := pool.QueryRow(t.Context(), "SELECT count(*) FROM users WHERE email=$1", email).Scan(&n); e != nil || n != 0 {
		t.Fatal("rollback")
	}
	s.Limits = Limiter{}
	s.Mail = mail.Provider{Mode: "smtp", Address: os.Getenv("TEST_SMTP"), From: "service@example.org"}
	check(call("register", in, "", "", origin), 201, "pending")
	check(call("login", in, "", "", origin), 403, "EMAIL_NOT_VERIFIED")
	link := func(path string) string {
		for range 20 {
			res, e := http.Get(os.Getenv("TEST_MAIL") + "/api/v1/messages")
			if e != nil {
				t.Fatal(e)
			}
			var data struct {
				Messages []struct {
					Snippet string
					To      []struct{ Address string }
				}
			}
			e = json.NewDecoder(res.Body).Decode(&data)
			res.Body.Close()
			if e != nil {
				t.Fatal(e)
			}
			for _, m := range data.Messages {
				if len(m.To) == 0 || m.To[0].Address != email {
					continue
				}
				match := regexp.MustCompile(path + "[?]token=([0-9a-f]{64})").FindStringSubmatch(m.Snippet)
				if len(match) == 2 {
					return match[1]
				}
			}
			time.Sleep(100 * time.Millisecond)
		}
		t.Fatal("mail missing", path)
		return ""
	}
	v := map[string]string{"token": link("verify-email")}
	check(call("verify-email", v, "", "", origin), 503, "STORAGE_UNAVAILABLE")
	s.IAM = storage.NewAdmin(os.Getenv("TEST_RUSTFS_URL"), "us-east-1", storage.Identity{ID: "zenotest", Secret: os.Getenv("TEST_RUSTFS_SECRET")})
	check(call("verify-email", v, "", "", origin), 200, "verified")
	check(call("verify-email", v, "", "", origin), 401, "UNAUTHORIZED")
	check(call("resend-verification", in, "", "", origin), 200, "message")
	login := call("login", in, "", "", origin)
	check(login, 200, "bucketPrefix")
	check(call("me", nil, "", login.access, origin), 200, "planId")
	check(call("refresh", nil, login.cookie, "", "null"), 403, "CSRF")
	ch := make(chan reply, 2)
	for range 2 {
		go func() { ch <- call("refresh", nil, login.cookie, "", origin) }()
	}
	a, b := <-ch, <-ch
	check(a, 200, "accessToken")
	check(b, 200, "accessToken")
	if (a.cookie == "") == (b.cookie == "") {
		t.Fatal("rotation count")
	}
	if a.cookie == "" {
		a = b
	}
	check(call("refresh", nil, "unknown", "", origin), 401, "UNAUTHORIZED")
	check(call("me", nil, "", a.access, origin), 200, "planId")
	if _, e := pool.Exec(t.Context(), "UPDATE auth_sessions SET rotated_at=now()-interval '16 seconds'"); e != nil {
		t.Fatal(e)
	}
	check(call("refresh", nil, login.cookie, "", origin), 401, "TOKEN_REUSE_DETECTED")
	check(call("me", nil, "", a.access, origin), 401, "UNAUTHORIZED")
	check(call("refresh", nil, a.cookie, "", origin), 401, "UNAUTHORIZED")
	login = call("login", in, "", "", origin)
	check(login, 200, "accessToken")
	check(call("forgot-password", in, "", "", origin), 200, "message")
	reset := map[string]string{"token": link("reset-password"), "newPassword": "new-password"}
	check(call("reset-password", reset, "", "", origin), 200, "successfully")
	check(call("reset-password", reset, "", "", origin), 401, "UNAUTHORIZED")
	check(call("me", nil, "", login.access, origin), 401, "UNAUTHORIZED")
	check(call("login", in, "", "", origin), 401, "INVALID_CREDENTIALS")
	in["password"] = "new-password"
	login = call("login", in, "", "", origin)
	check(login, 200, "accessToken")
	check(call("logout", nil, login.cookie, "", ""), 403, "CSRF")
	check(call("logout", nil, login.cookie, "", origin), 200, "ok")
	check(call("refresh", nil, login.cookie, "", origin), 401, "UNAUTHORIZED")
}
func TestLimitOffline(t *testing.T) {
	r := redis.NewClient(&redis.Options{Addr: "127.0.0.1:1", MaxRetries: -1})
	defer r.Close()
	l := Limiter{Redis: r}
	if !l.allow(t.Context(), "test", 1, 60) || l.allow(t.Context(), "test", 1, 60) {
		t.Fatal("fallback")
	}
}

func TestThrottle(t *testing.T) {
	l := Limiter{}
	for range 10 {
		if !l.allow(t.Context(), "ip+user", 10, 900) {
			t.Fatal("early")
		}
	}
	if !l.blocked(t.Context(), "ip+user", 10) || l.blocked(t.Context(), "other", 10) {
		t.Fatal("scope")
	}
	l.reset(t.Context(), "ip+user")
	if l.blocked(t.Context(), "ip+user", 10) {
		t.Fatal("reset")
	}
}
