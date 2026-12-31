package bootstrap

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
	"net"
	"net/http"
	"os"
	"strings"
	"time"
	"zeno.local/api/internal/config"
	transport "zeno.local/api/internal/http"
	"zeno.local/api/internal/platform"
	"zeno.local/api/pkg/edition"
)

type Probe func(context.Context) error

func readiness(pg, storage, cache Probe) gin.HandlerFunc {
	return func(c *gin.Context) {
		host, _, err := net.SplitHostPort(c.Request.RemoteAddr)
		if err != nil || !net.ParseIP(host).IsLoopback() || c.GetHeader("X-Forwarded-For") != "" {
			c.AbortWithStatus(404)
			return
		}
		ctx, cancel := context.WithTimeout(c.Request.Context(), 2*time.Second)
		defer cancel()
		if pg(ctx) != nil || storage(ctx) != nil {
			c.JSON(503, gin.H{"status": "unavailable"})
			return
		}
		state := "ready"
		if cache(ctx) != nil {
			state = "degraded"
		}
		c.JSON(200, gin.H{"status": state})
	}
}
func fingerprint(s string) string {
	key, _ := base64.StdEncoding.DecodeString(s)
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte("zeno/master-key/check/v1"))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}
func Run(ctx context.Context, cfg config.Config, hooks edition.Hooks) error {
	if hooks == nil {
		return errors.New("missing edition")
	}
	pg, err := pgxpool.ParseConfig(cfg.Database)
	if err != nil {
		return errors.New("database configuration")
	}
	pg.MaxConns = int32(cfg.Pool)
	pool, err := pgxpool.NewWithConfig(ctx, pg)
	if err != nil {
		return errors.New("database pool")
	}
	defer pool.Close()
	options, err := redis.ParseURL(cfg.Redis)
	if err != nil {
		return errors.New("cache configuration")
	}
	cache := redis.NewClient(options)
	defer cache.Close()
	expected := fingerprint(cfg.Secrets["ENCRYPTION_MASTER_KEY"])
	database := func(ctx context.Context) error {
		var actual string
		err := pool.QueryRow(ctx, `SELECT master_key_fingerprint FROM system_settings WHERE name='master' AND key_version=1 AND (SELECT max(version_id) FROM goose_db_version WHERE is_applied)=1`).Scan(&actual)
		if err != nil || !hmac.Equal([]byte(actual), []byte(expected)) {
			return errors.New("schema or key mismatch")
		}
		return nil
	}
	startup, cancel := context.WithTimeout(ctx, cfg.Timeout)
	defer cancel()
	if err := database(startup); err != nil {
		return err
	}
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	storage := func(ctx context.Context) error {
		req, e := http.NewRequestWithContext(ctx, "GET", strings.TrimRight(cfg.Storage, "/")+"/health", nil)
		if e != nil {
			return e
		}
		res, e := client.Do(req)
		if e != nil {
			return e
		}
		defer res.Body.Close()
		if res.StatusCode != 200 {
			return fmt.Errorf("storage status %d", res.StatusCode)
		}
		return nil
	}
	gin.SetMode(gin.ReleaseMode)
	r, err := transport.Router(cfg.Proxies, cfg.Timeout, platform.NewLogger(os.Stdout))
	if err != nil {
		return err
	}
	r.GET("/internal/ready", readiness(database, storage, func(ctx context.Context) error { return cache.Ping(ctx).Err() }))
	ln, err := net.Listen("tcp", ":4000")
	if err != nil {
		return err
	}
	return serve(ctx, transport.Server(":4000", r, cfg.Timeout), ln, cfg.Timeout)
}
func serve(ctx context.Context, s *http.Server, ln net.Listener, timeout time.Duration) error {
	finished := make(chan error, 1)
	go func() { finished <- s.Serve(ln) }()
	select {
	case err := <-finished:
		return err
	case <-ctx.Done():
		drain, cancel := context.WithTimeout(context.Background(), timeout)
		defer cancel()
		if err := s.Shutdown(drain); err != nil {
			_ = s.Close()
			return err
		}
		if err := <-finished; !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	}
}
