package transport

import (
	"bytes"
	"context"
	"errors"
	"github.com/gin-gonic/gin"
	"io"
	"net/http"
	"time"
	"zeno.local/api/internal/platform"
)

const MaxBody = 1 << 20

func Router(proxies []string, timeout time.Duration, log *platform.Logger) (*gin.Engine, error) {
	r := gin.New()
	if err := r.SetTrustedProxies(proxies); err != nil {
		return nil, err
	}
	r.Use(func(c *gin.Context) {
		id := platform.NewTrace()
		start := time.Now()
		c.Header("X-Request-ID", id.String())
		defer func() {
			if recover() != nil && !c.Writer.Written() {
				Fail(c, errors.New("panic"))
			}
			log.Request(id, c.Writer.Status(), time.Since(start))
		}()
		ctx, cancel := context.WithTimeout(c.Request.Context(), timeout)
		defer cancel()
		c.Request = c.Request.WithContext(ctx)
		if c.Request.Body != nil {
			body := http.MaxBytesReader(c.Writer, c.Request.Body, MaxBody)
			defer body.Close()
			b, err := io.ReadAll(body)
			if err != nil {
				var size *http.MaxBytesError
				if errors.As(err, &size) {
					Fail(c, Fault{413, "VALIDATION_ERROR", "Payload too large", nil})
				} else {
					Fail(c, Fault{400, "VALIDATION_ERROR", "Invalid body", nil})
				}
				return
			}
			c.Request.Body = io.NopCloser(bytes.NewReader(b))
		}
		c.Next()
	})
	r.NoRoute(func(c *gin.Context) { Fail(c, Fault{404, "NOT_FOUND", "Not found", nil}) })
	r.GET("/api/health", func(c *gin.Context) { c.JSON(200, gin.H{"status": "ok"}) })
	return r, nil
}
func Server(addr string, r http.Handler, timeout time.Duration) *http.Server {
	return &http.Server{Addr: addr, Handler: r, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: timeout, WriteTimeout: timeout + time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 32768}
}
