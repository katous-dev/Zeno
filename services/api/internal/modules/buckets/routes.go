package buckets

import (
	"context"
	"errors"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"time"
	transport "zeno.local/api/internal/http"
	"zeno.local/api/internal/middleware"
	"zeno.local/api/internal/queries"
	"zeno.local/api/internal/storage"
	"zeno.local/api/internal/worker"
)

type Driver interface {
	HasUploads(context.Context, string) (bool, error)
	Create(context.Context, string) error
	Absent(context.Context, string) (bool, error)
	Remove(context.Context, string) error
	Access(context.Context, string, bool) error
	CORS(context.Context, string, []string) error
	Lifecycle(context.Context, string) error
	Scan(context.Context, string) (int64, int64, error)
	Empty(context.Context, string) error
}
type Service struct {
	AdminEndpoint                 string
	Pool                          *pgxpool.Pool
	Driver                        Driver
	Admin                         storage.StorageIAMAdminDriver
	Queue                         *worker.Queue
	Origin, Endpoint, Region, CDN string
	Free                          func(context.Context) int
	Invalidate                    func(context.Context, string) error
}
type Actor = queries.PersonalRow
type Bucket struct {
	ID         uuid.UUID  `json:"id"`
	User       uuid.UUID  `json:"userId"`
	Name       string     `json:"displayName"`
	Physical   string     `json:"rustfsBucketName"`
	Quota      int64      `json:"quotaBytes"`
	Used       int64      `json:"usedBytesCached"`
	Count      int64      `json:"objectCountCached"`
	Synced     *time.Time `json:"usageSyncedAt"`
	Public     bool       `json:"isPublicRead"`
	Block      bool       `json:"publicAccessBlock"`
	Auto       bool       `json:"autoTranscodeVideo"`
	Upload     []string   `json:"uploadCorsOrigins"`
	Origins    []string   `json:"cdnCorsOrigins"`
	CDN        bool       `json:"cdnEnabled"`
	Created    time.Time  `json:"createdAt"`
	Updated    time.Time  `json:"updatedAt"`
	Generation int64      `json:"-"`
}
type Input struct {
	DisplayName, ConfirmName                     string
	QuotaBytes                                   int64
	IsPublicRead, AutoTranscodeVideo, CdnEnabled *bool
	UploadCorsOrigins, CdnCorsOrigins            []string
	StorageMode                                  *string
}

func Fault(status int, code, msg string) error {
	return transport.Fault{Status: status, Code: code, Message: msg}
}

var invalid = Fault(400, "VALIDATION_ERROR", "Validation failed")
var offline = Fault(503, "STORAGE_UNAVAILABLE", "Storage unavailable")
var conflict = Fault(409, "CONFLICT", "Bucket state changed")
var exceeded = Fault(403, "QUOTA_EXCEEDED", "Requested bucket quota exceeds available plan storage limit")

func (s *Service) Register(g *gin.RouterGroup) {
	b := g.Group("/buckets")
	wrap := func(op string) gin.HandlerFunc {
		return func(c *gin.Context) {
			a, ok := middleware.Actor(c)
			if !ok {
				c.AbortWithStatus(401)
				return
			}
			ctx := c.Request.Context()
			var input Input
			var result any
			var e error
			status := 200
			if c.Request.Method != "GET" && op != "delete" && op != "sync" {
				if c.ShouldBindJSON(&input) != nil || input.StorageMode != nil {
					transport.Fail(c, invalid)
					return
				}
			}
			switch op {
			case "list":
				result, e = s.List(ctx, a)
			case "overview", "sync":
				if op == "sync" {
					e = s.Sync(ctx, a)
				}
				if e == nil {
					result, e = s.Overview(ctx, a)
				}
			case "create":
				status = 201
				result, e = s.Create(ctx, a, input)
			default:
				id, err := uuid.Parse(c.Param("bucketId"))
				if err != nil {
					transport.Fail(c, invalid)
					return
				}
				e = worker.Cron(ctx, s.Pool, int64(id.ID()), func(ctx context.Context) error {
					v, err := s.Find(ctx, a, id)
					if err != nil {
						return err
					}
					switch op {
					case "quota":
						err = s.resize(ctx, a, v, input.QuotaBytes)
					case "public":
						err = s.public(ctx, a, v, input.IsPublicRead)
					case "media":
						err = s.settings(ctx, a, v, input)
					case "empty", "delete":
						result = gin.H{"ok": true}
						return s.erase(ctx, a, v, input, op == "delete")
					}
					if err == nil {
						result, err = s.Find(ctx, a, id)
					}
					return err
				})
			}
			if errors.Is(e, worker.Busy) {
				e = conflict
			}
			if e != nil {
				transport.Fail(c, e)
				return
			}
			c.JSON(status, result)
		}
	}
	b.GET("", wrap("list"))
	b.GET("/overview", wrap("overview"))
	b.POST("/sync-usage", wrap("sync"))
	b.POST("", wrap("create"))
	b.PATCH("/:bucketId/quota", wrap("quota"))
	b.PATCH("/:bucketId/public-access", wrap("public"))
	b.PATCH("/:bucketId/media-settings", wrap("media"))
	b.POST("/:bucketId/empty", wrap("empty"))
	b.DELETE("/:bucketId", wrap("delete"))
}

const selectBucket = `SELECT id,$2::uuid,display_name,rustfs_bucket_name,quota_bytes,synced_used_bytes,object_count_cached,usage_synced_at,is_public_read,public_access_block,auto_transcode_video,upload_cors_origins,cdn_cors_origins,cdn_enabled,created_at,updated_at,generation FROM buckets WHERE workspace_id=$1 AND state='active' AND deleted_at IS NULL`

func read(row pgx.Row) (Bucket, error) {
	var b Bucket
	e := row.Scan(&b.ID, &b.User, &b.Name, &b.Physical, &b.Quota, &b.Used, &b.Count, &b.Synced, &b.Public, &b.Block, &b.Auto, &b.Upload, &b.Origins, &b.CDN, &b.Created, &b.Updated, &b.Generation)
	if errors.Is(e, pgx.ErrNoRows) {
		return b, Fault(404, "NOT_FOUND", "Bucket not found")
	}
	return b, e
}
func (s *Service) Find(ctx context.Context, a Actor, id uuid.UUID) (Bucket, error) {
	return read(s.Pool.QueryRow(ctx, selectBucket+" AND id=$3", a.WorkspaceID, a.UserID, id))
}
