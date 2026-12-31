package bootstrap

import (
	"context"
	"crypto/hmac"
	"errors"
	"fmt"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/shirou/gopsutil/v4/disk"
	"strconv"
	"zeno.local/api/db"
	"zeno.local/api/internal/middleware"
	"zeno.local/api/internal/modules/accesskeys"
	adminapi "zeno.local/api/internal/modules/admin"
	"zeno.local/api/internal/modules/auth"
	"zeno.local/api/internal/modules/buckets"
	"zeno.local/api/internal/modules/media"
	uploads "zeno.local/api/internal/modules/objects"
	"zeno.local/api/internal/platform/crypto"
	"zeno.local/api/internal/platform/database"
	"zeno.local/api/internal/platform/mail"
	"zeno.local/api/internal/queries"
	"zeno.local/api/internal/storage"
	"zeno.local/api/internal/worker"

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
func Run(ctx context.Context, cfg config.Config, hooks edition.Hooks) error {
	if hooks == nil {
		return errors.New("missing edition")
	}
	pool, err := database.Open(ctx, cfg.Database, cfg.Pool)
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
	expected, err := db.Fingerprint(cfg.Secrets["ENCRYPTION_MASTER_KEY"])
	if err != nil {
		return err
	}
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
	storageProbe := func(ctx context.Context) error {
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
	r, err := transport.Router(cfg.AppURL, cfg.Proxies, cfg.Timeout, platform.NewLogger(os.Stdout))
	if err != nil {
		return err
	}
	r.GET("/internal/ready", readiness(database, storageProbe, func(ctx context.Context) error { return cache.Ping(ctx).Err() }))
	admin := storage.NewAdmin(cfg.Storage, cfg.Region, storage.Identity{ID: cfg.AccessKey, Secret: cfg.Secrets["RUSTFS_SECRET_KEY"]})
	sender := mail.Provider{Mode: cfg.MailMode, Address: net.JoinHostPort(cfg.SMTPHost, strconv.Itoa(cfg.SMTPPort)), From: cfg.MailFrom, APIKey: cfg.Secrets["RESEND_API_KEY"], Log: os.Stdout}
	accounts := &auth.Service{IAMKey: []byte(cfg.Secrets["IAM_SIGNING_SECRET"]), Pool: pool, Mail: sender, IAM: admin, Origin: cfg.AppURL, Key: []byte(cfg.Secrets["JWT_ACCESS_SECRET"]), Secure: cfg.Production || strings.HasPrefix(cfg.AppURL, "https://")}
	accounts.Limits.Redis = cache
	accounts.RegisterRoutes(r)
	ln, err := net.Listen("tcp", ":4000")
	if err != nil {
		return err
	}
	queue := worker.New(pool)
	protected := r.Group("/api", middleware.Workspace(accounts.Subject, queries.New(pool)))
	objects := storage.NewS3(cfg.Storage, cfg.Public, cfg.Region, storage.Identity{ID: cfg.AccessKey, Secret: cfg.Secrets["RUSTFS_SECRET_KEY"]})
	bs := &buckets.Service{AdminEndpoint: cfg.Storage, Pool: pool, Driver: objects, Admin: admin, Queue: queue, Origin: cfg.AppURL, Endpoint: cfg.Public, Region: cfg.Region, CDN: os.Getenv("CDN_PUBLIC_ENDPOINT"), Free: buckets.Pressure(cfg.Mounts["RUSTFS_DATA_DIR"], cfg.Mounts["MEDIA_SCRATCH_HOST_DIR"]), Invalidate: func(ctx context.Context, b string) error { return cache.Del(ctx, "media:meta:bucket:"+b).Err() }}
	bs.Register(protected)
	us := &uploads.Service{B: bs, IAMKey: accounts.IAMKey, Available: func(ctx context.Context) int64 {
		v, e := disk.UsageWithContext(ctx, cfg.Mounts["RUSTFS_DATA_DIR"])
		if e != nil {
			return 0
		}
		return int64(v.Free)
	}}
	us.Register(protected)
	keys := &accesskeys.Service{B: bs}
	keys.Register(protected)
	master, e := crypto.Load(cfg.Secrets["ENCRYPTION_MASTER_KEY"])
	if e != nil {
		ln.Close()
		return e
	}
	derived := os.Getenv("MEDIA_DERIVED_BUCKET")
	if derived == "" {
		derived = "zeno-media-derived"
	}
	absent, err := objects.Absent(startup, derived)
	if err != nil {
		ln.Close()
		return err
	}
	if absent {
		if err = objects.Create(startup, derived); err != nil {
			ln.Close()
			return err
		}
	}
	if objects.Access(startup, derived, false) != nil || objects.Lifecycle(startup, derived) != nil {
		ln.Close()
		return errors.New("private derived storage unavailable")
	}
	if bs.CDN == "" {
		bs.CDN = "http://localhost:8080"
	}
	ms := &media.Service{B: bs, Objects: us, Root: objects, Master: master, CDNKey: cfg.Secrets["MEDIA_CDN_HMAC_SECRET"], Internal: cfg.Secrets["MEDIA_INTERNAL_WEBHOOK_SECRET"], Derived: derived}
	ms.Register(r, protected)
	control := &adminapi.Service{B: bs, IAMKey: accounts.IAMKey, Redis: func(ctx context.Context) bool { return cache.Ping(ctx).Err() == nil }}
	control.Register(protected)
	queue.Handlers["bucket_cleanup"] = buckets.Cleanup{S: bs}
	queue.Alert = func(id uuid.UUID) { fmt.Fprintln(os.Stderr, "outbox job dead", id) }
	jobs, stop := context.WithCancel(ctx)
	maintenanceDone := make(chan struct{})
	go func() {
		defer close(maintenanceDone)
		queue.Maintain(jobs, func() { fmt.Fprintln(os.Stderr, "housekeeping degraded") })
	}()
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		queue.Run(jobs, func(error) { fmt.Fprintln(os.Stderr, "outbox dispatch failed") })
	}()
	keyDone := make(chan struct{})
	go func() { defer close(keyDone); keys.Run(jobs, func() { fmt.Fprintln(os.Stderr, "key sweep failed") }) }()
	uploadsDone := make(chan struct{})
	go func() {
		defer close(uploadsDone)
		us.Run(jobs, func() { fmt.Fprintln(os.Stderr, "reservation sweep failed") })
	}()
	syncDone := make(chan struct{})
	go func() { defer close(syncDone); bs.Run(jobs, func() { fmt.Fprintln(os.Stderr, "usage scan failed") }) }()
	defer func() {
		stop()
		<-stopped
		<-syncDone
		<-uploadsDone
		<-keyDone
		<-maintenanceDone
	}()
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
