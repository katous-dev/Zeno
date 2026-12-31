package objects

import (
	"context"
	"errors"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
	transport "zeno.local/api/internal/http"
	"zeno.local/api/internal/middleware"
	"zeno.local/api/internal/modules/buckets"
	"zeno.local/api/internal/storage"
)

type Actor = buckets.Actor
type Bucket = buckets.Bucket
type Service struct {
	B             *buckets.Service
	IAMKey        []byte
	Available     func(context.Context) int64
	CompleteMedia func(context.Context, Actor, Bucket, string, bool) (any, any, error)
}
type Input struct {
	AssetID                                          uuid.UUID `json:"-"`
	Key, ContentType, Prefix, FolderPrefix, UploadID string
	Keys                                             []string
	SizeBytes, DeclaredSize                          int64
	PartNumber                                       int32
	Parts                                            []storage.Part
	Download                                         bool
	ExpiresInSec                                     int
}

var invalid = buckets.Fault(400, "VALIDATION_ERROR", "Validation failed")
var conflict = buckets.Fault(409, "CONFLICT", "Upload state changed")
var offline = buckets.Fault(503, "STORAGE_UNAVAILABLE", "Storage unavailable")
var missing = buckets.Fault(404, "OBJECT_NOT_FOUND", "Object not found")
var quota = buckets.Fault(403, "QUOTA_EXCEEDED", "Storage quota exceeded")

func ValidKey(k string) bool {
	if k == "" || len(k) > 1024 || !utf8.ValidString(k) || strings.HasPrefix(k, "/") || strings.Contains(k, "//") || strings.Contains(k, "\\") {
		return false
	}
	for _, r := range k {
		if r < 32 || r == 127 {
			return false
		}
	}
	for _, segment := range strings.Split(k, "/") {
		if segment == ".." || segment == "." {
			return false
		}
	}
	return true
}
func (s *Service) Client(ctx context.Context, a Actor) (*storage.S3, error) {
	var id string
	e := s.B.Pool.QueryRow(ctx, "SELECT rustfs_iam_user FROM workspaces WHERE id=$1 AND status='active' AND iam_provisioned_at IS NOT NULL AND storage_prefix=$2", a.WorkspaceID, a.BucketPrefix).Scan(&id)
	if e != nil {
		return nil, offline
	}
	return storage.NewS3(s.B.AdminEndpoint, s.B.Endpoint, s.B.Region, storage.WorkspaceIdentity(s.IAMKey, id, a.BucketPrefix)), nil
}
func (s *Service) Register(g *gin.RouterGroup) {
	r := g.Group("/buckets/:bucketId/objects")
	handler := func(op string) gin.HandlerFunc {
		return func(c *gin.Context) {
			a, ok := middleware.Actor(c)
			if !ok {
				c.AbortWithStatus(401)
				return
			}
			ctx := c.Request.Context()
			id, e := uuid.Parse(c.Param("bucketId"))
			if e != nil {
				transport.Fail(c, invalid)
				return
			}
			b, e := s.B.Find(ctx, a, id)
			if e != nil {
				transport.Fail(c, e)
				return
			}
			client, e := s.Client(ctx, a)
			if e != nil {
				transport.Fail(c, e)
				return
			}
			var in Input
			if op != "" && c.ShouldBindJSON(&in) != nil {
				transport.Fail(c, invalid)
				return
			}
			var value any
			status := 200
			switch op {
			case "":
				n, err := strconv.Atoi(c.DefaultQuery("limit", "100"))
				p := c.Query("prefix")
				if err != nil || n < 1 || n > 1000 || p != "" && !ValidKey(p) {
					e = invalid
					break
				}
				value, e = client.List(ctx, b.Physical, p, c.Query("cursor"), int32(n), false)
			case "folders":
				status = 201
				if !ValidKey(in.Prefix) || !strings.HasSuffix(in.Prefix, "/") {
					e = invalid
					break
				}
				if e = s.B.Check(ctx, true); e != nil {
					break
				}
				var over bool
				e = s.B.Pool.QueryRow(ctx, "SELECT is_over_quota FROM workspaces WHERE id=$1", a.WorkspaceID).Scan(&over)
				if e != nil {
					break
				}
				if over {
					e = quota
					break
				}
				e = client.Folder(ctx, b.Physical, in.Prefix)
				value = gin.H{"ok": true, "prefix": in.Prefix}
			case "delete":
				value, e = s.Delete(ctx, a, b, client, in)
			case "presign-get":
				if !ValidKey(in.Key) {
					e = invalid
					break
				}
				seconds := in.ExpiresInSec
				if seconds == 0 {
					seconds = 900
				}
				if seconds < 60 || seconds > 604800 {
					e = invalid
					break
				}
				var signed storage.Signed
				signed, e = client.Download(ctx, b.Physical, in.Key, in.Download, time.Duration(seconds)*time.Second)
				value = gin.H{"url": signed.URL, "expiresInSec": seconds}
			case "presign-put", "multipart/init":
				var reply gin.H
				reply, e = s.Start(ctx, a, b, client, in, op == "multipart/init")
				delete(reply, "_reservation")
				value = reply
			case "multipart/sign-part":
				value, e = s.Sign(ctx, a, b, client, in)
			case "multipart/abort":
				e = s.Abort(ctx, a, b, client, in.UploadID)
				value = gin.H{"ok": true}
			case "multipart/complete", "complete-put":
				if op == "multipart/complete" && in.UploadID == "" || op == "complete-put" && (!ValidKey(in.Key) || in.UploadID != "") {
					e = invalid
					break
				}
				value, e = s.Complete(ctx, a, b, client, in)
			case "transcode":
				if !ValidKey(in.Key) {
					e = invalid
					break
				}
				if s.CompleteMedia == nil {
					e = offline
					break
				}
				var asset, job any
				asset, job, e = s.CompleteMedia(ctx, a, b, in.Key, true)
				value = gin.H{"ok": true, "assetId": asset, "jobId": job}
			}
			if errors.Is(e, storage.Missing) || errors.Is(e, pgx.ErrNoRows) {
				e = missing
			}
			if errors.Is(e, storage.Denied) {
				e = buckets.Fault(403, "FORBIDDEN", "Access denied")
			}
			if errors.Is(e, storage.Unavailable) {
				e = offline
			}
			if e != nil {
				transport.Fail(c, e)
				return
			}
			c.JSON(status, value)
		}
	}
	r.GET("", handler(""))
	for _, op := range []string{"folders", "delete", "presign-put", "presign-get", "complete-put", "transcode", "multipart/init", "multipart/sign-part", "multipart/complete", "multipart/abort"} {
		r.POST("/"+op, handler(op))
	}
}
