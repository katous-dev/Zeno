package admin

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"strconv"
	"strings"
	"time"
	transport "zeno.local/api/internal/http"
	"zeno.local/api/internal/middleware"
	"zeno.local/api/internal/modules/auditlogs"
	"zeno.local/api/internal/modules/buckets"
)

type Service struct {
	B      *buckets.Service
	IAMKey []byte
	Redis  func(context.Context) bool
}

var invalid = buckets.Fault(400, "VALIDATION_ERROR", "Invalid input")
var missing = buckets.Fault(404, "NOT_FOUND", "Tenant not found")
var pending = transport.Fault{Status: 503, Code: "STORAGE_UNAVAILABLE", Message: "Infrastructure synchronization pending", Details: map[string]any{"pending": true}}
var conflict = buckets.Fault(409, "CONFLICT", "Action conflicts with current tenant state")

func (s *Service) Register(protected *gin.RouterGroup) {
	g := protected.Group("/admin", middleware.Admin)
	s.B.Queue.Handlers["tenant_access"] = s
	s.B.Queue.Handlers["tenant_quota"] = QuotaHandler{s}
	handle := func(op string) gin.HandlerFunc {
		return func(c *gin.Context) {
			ctx := c.Request.Context()
			a, ok := middleware.Actor(c)
			if !ok {
				c.AbortWithStatus(403)
				return
			}
			var out any
			var e error
			limit, err := strconv.Atoi(c.DefaultQuery("limit", "50"))
			if err != nil || limit < 1 || limit > 100 {
				transport.Fail(c, invalid)
				return
			}
			switch op {
			case "system":
				out, e = s.system(ctx)
			case "plans":
				out, e = documents(ctx, s.B.Pool, `SELECT jsonb_build_object('id',id,'code',code,'name',name,'maxStorageBytes',max_storage_bytes,'maxBuckets',max_buckets,'maxAccessKeys',max_access_keys,'maxFileSizeBytes',max_file_size_bytes,'allowVideoHls',allow_video_hls,'maxVideoTranscodeBytes',max_video_transcode_bytes,'maxVideoDurationSec',max_video_duration_sec,'isActive',active) FROM plans ORDER BY max_storage_bytes`)
			case "tenants":
				out, e = s.list(ctx, limit, c.Query("cursor"), c.Query("search"))
			case "audit":
				out, e = auditlogs.List(ctx, s.B.Pool, limit, c.Query("cursor"), c.Query("action"), c.Query("targetUserId"))
			default:
				id, err := uuid.Parse(c.Param("userId"))
				if err != nil {
					transport.Fail(c, invalid)
					return
				}
				if op == "quota" {
					var in QuotaInput
					if c.ShouldBindJSON(&in) != nil {
						e = invalid
					} else {
						e = s.quota(ctx, a.UserID, id, in)
					}
				} else {
					e = s.change(ctx, a.UserID, id, op == "suspend")
				}
				if e == nil {
					out, e = s.one(ctx, id)
				}
			}
			if e != nil {
				transport.Fail(c, e)
				return
			}
			c.JSON(200, out)
		}
	}
	g.GET("/system", handle("system"))
	g.GET("/plans", handle("plans"))
	g.GET("/tenants", handle("tenants"))
	g.GET("/audit-logs", handle("audit"))
	g.PATCH("/tenants/:userId/quota", handle("quota"))
	g.POST("/tenants/:userId/suspend", handle("suspend"))
	g.POST("/tenants/:userId/unsuspend", handle("unsuspend"))
}

const tenant = `SELECT jsonb_build_object('id',u.id,'email',u.email,'fullName',u.full_name,'role',u.role,'status',u.status,'planId',p.id,'planCode',p.code,'planName',p.name,'customStorageBytes',w.custom_storage_bytes,'effectiveStorageLimitBytes',coalesce(w.custom_storage_bytes,p.max_storage_bytes),'usedBytes',w.used_bytes,'allocatedQuotaBytes',(SELECT coalesce(sum(quota_bytes),0) FROM buckets WHERE workspace_id=w.id AND deleted_at IS NULL),'activeBucketCount',(SELECT count(*) FROM buckets WHERE workspace_id=w.id AND state='active'),'isOverQuota',w.is_over_quota,'rustfsIamUser',w.rustfs_iam_user,'bucketPrefix',w.storage_prefix,'iamProvisionedAt',w.iam_provisioned_at,'createdAt',u.created_at,'updatedAt',u.updated_at) FROM users u JOIN workspaces w ON w.personal_user_id=u.id JOIN plans p ON p.id=w.plan_id WHERE w.deleted_at IS NULL `

func documents(ctx context.Context, p *pgxpool.Pool, q string, args ...any) ([]json.RawMessage, error) {
	rows, e := p.Query(ctx, q, args...)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	data := []json.RawMessage{}
	for rows.Next() {
		var b []byte
		if e = rows.Scan(&b); e != nil {
			return nil, e
		}
		data = append(data, b)
	}
	return data, rows.Err()
}
func (s *Service) one(ctx context.Context, id uuid.UUID) (json.RawMessage, error) {
	data, e := documents(ctx, s.B.Pool, tenant+"AND u.id=$1", id)
	if e != nil {
		return nil, e
	}
	if len(data) != 1 {
		return nil, missing
	}
	return data[0], nil
}
func (s *Service) list(ctx context.Context, n int, cursor, search string) (gin.H, error) {
	var id uuid.UUID
	var at *time.Time
	if cursor != "" {
		b, e := base64.RawURLEncoding.Strict().DecodeString(cursor)
		if e != nil {
			return nil, invalid
		}
		raw, key, ok := strings.Cut(string(b), "|")
		if !ok {
			return nil, invalid
		}
		t, e := time.Parse(time.RFC3339Nano, raw)
		if e != nil {
			return nil, invalid
		}
		at = &t
		id, e = uuid.Parse(key)
		if e != nil {
			return nil, invalid
		}
	}
	if len(search) > 255 {
		return nil, invalid
	}
	data, e := documents(ctx, s.B.Pool, tenant+`AND ($1::timestamptz IS NULL OR (u.created_at,u.id)<($1,$2)) AND ($3='' OR position(lower($3) in lower(u.email||' '||u.full_name))>0) ORDER BY u.created_at DESC,u.id DESC LIMIT $4`, at, id, search, n+1)
	if e != nil {
		return nil, e
	}
	var next any
	if len(data) > n {
		data = data[:n]
		var t struct {
			CreatedAt time.Time
			ID        string
		}
		if e = json.Unmarshal(data[n-1], &t); e != nil {
			return nil, e
		}
		next = base64.RawURLEncoding.EncodeToString([]byte(t.CreatedAt.UTC().Format(time.RFC3339Nano) + "|" + t.ID))
	}
	return gin.H{"data": data, "nextCursor": next}, nil
}
func (s *Service) system(ctx context.Context) (gin.H, error) {
	rust := s.B.Admin.Healthy(ctx) == nil
	redis := s.Redis(ctx)
	var used, allocated, limit, nb, pub, n, active, suspended, unverified, over int64
	e := s.B.Pool.QueryRow(ctx, `SELECT coalesce(sum(w.used_bytes),0),coalesce(sum(coalesce(w.custom_storage_bytes,p.max_storage_bytes)),0),count(*),count(*) FILTER(WHERE u.status='active'),count(*) FILTER(WHERE u.status='suspended'),count(*) FILTER(WHERE u.status='pending'),count(*) FILTER(WHERE w.is_over_quota) FROM workspaces w JOIN users u ON u.id=w.personal_user_id JOIN plans p ON p.id=w.plan_id WHERE w.deleted_at IS NULL`).Scan(&used, &limit, &n, &active, &suspended, &unverified, &over)
	if e != nil {
		return nil, e
	}
	e = s.B.Pool.QueryRow(ctx, "SELECT coalesce(sum(quota_bytes),0),count(*),count(*) FILTER(WHERE is_public_read) FROM buckets WHERE state='active' AND deleted_at IS NULL").Scan(&allocated, &nb, &pub)
	return gin.H{"clusterHealthy": rust && redis, "rustfsHealthy": rust, "redisHealthy": redis, "totalUsedBytes": used, "totalAllocatedQuotaBytes": allocated, "totalEffectiveLimitBytes": limit, "totalBuckets": nb, "publicBuckets": pub, "totalTenants": n, "activeTenants": active, "suspendedTenants": suspended, "pendingTenants": unverified, "overQuotaTenants": over}, e
}
