package bootstrap

import (
	"context"
	"errors"
	"github.com/gin-gonic/gin"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestReadiness(t *testing.T) {
	for _, v := range []struct {
		fail   int
		remote string
		status int
		state  string
	}{{0, "127.0.0.1:1", 200, "ready"}, {1, "127.0.0.1:1", 503, "unavailable"}, {2, "127.0.0.1:1", 503, "unavailable"}, {3, "127.0.0.1:1", 200, "degraded"}, {0, "192.0.2.1:1", 404, ""}} {
		probe := func(n int) Probe {
			return func(context.Context) error {
				if n == v.fail {
					return errors.New("offline")
				}
				return nil
			}
		}
		w := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(w)
		c.Request = httptest.NewRequest("GET", "/", nil)
		c.Request.RemoteAddr = v.remote
		readiness(probe(1), probe(2), probe(3))(c)
		if w.Code != v.status || !strings.Contains(w.Body.String(), v.state) {
			t.Error(v, w.Code)
		}
	}
}
func TestDrain(t *testing.T) {
	ln, e := net.Listen("tcp", "127.0.0.1:0")
	if e != nil {
		t.Fatal(e)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	entered, release := make(chan struct{}), make(chan struct{})
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { close(entered); <-release; w.WriteHeader(204) })}
	done := make(chan error, 1)
	go func() { done <- serve(ctx, srv, ln, 3*time.Second) }()
	result := make(chan int, 1)
	go func() {
		res, err := http.Get("http://" + ln.Addr().String())
		if err != nil {
			result <- 0
			return
		}
		defer res.Body.Close()
		result <- res.StatusCode
	}()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("no request")
	}
	cancel()
	select {
	case <-done:
		t.Fatal("pool would close too early")
	case <-time.After(50 * time.Millisecond):
	}
	close(release)
	if e := <-done; e != nil {
		t.Fatal(e)
	}
	if <-result != 204 {
		t.Fatal("lost response")
	}
}
