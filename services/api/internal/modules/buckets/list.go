package buckets

import (
	"context"
	"github.com/gin-gonic/gin"
	"time"
)

func (s *Service) all(ctx context.Context, a Actor) ([]Bucket, error) {
	rows, e := s.Pool.Query(ctx, selectBucket+" ORDER BY created_at DESC,id DESC", a.WorkspaceID, a.UserID)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	data := []Bucket{}
	for rows.Next() {
		b, e := read(rows)
		if e != nil {
			return nil, e
		}
		data = append(data, b)
	}
	return data, rows.Err()
}
func (s *Service) List(ctx context.Context, a Actor) (any, error) {
	data, e := s.all(ctx, a)
	return gin.H{"data": data, "nextCursor": nil}, e
}
func (s *Service) Overview(ctx context.Context, a Actor) (any, error) {
	var total, derived, allocated, objects, limit, maxfile int64
	var n, keys, maxkeys, maxb int
	var plan, code string
	var over bool
	var last *time.Time
	e := s.Pool.QueryRow(ctx, `SELECT w.used_bytes,(SELECT coalesce(sum(derived_bytes),0) FROM media_assets WHERE workspace_id=w.id),
(SELECT coalesce(sum(quota_bytes),0) FROM buckets WHERE workspace_id=w.id AND deleted_at IS NULL),
(SELECT coalesce(sum(object_count_cached),0) FROM buckets WHERE workspace_id=w.id AND state='active'),
coalesce(w.custom_storage_bytes,p.max_storage_bytes),p.max_file_size_bytes,p.max_buckets,p.max_access_keys,p.name,p.code,w.is_over_quota,
(SELECT count(*) FROM buckets WHERE workspace_id=w.id AND state='active'),
(SELECT count(*) FROM access_keys WHERE workspace_id=w.id AND status='active' AND revoked_at IS NULL),
(SELECT max(usage_synced_at) FROM buckets WHERE workspace_id=w.id AND state='active')
FROM workspaces w JOIN plans p ON w.plan_id=p.id WHERE w.id=$1`, a.WorkspaceID).Scan(&total, &derived, &allocated, &objects, &limit, &maxfile, &maxb, &maxkeys, &plan, &code, &over, &n, &keys, &last)
	return gin.H{"totalUsedBytes": total, "totalDerivedBytes": derived, "totalAllocatedQuotaBytes": allocated, "totalObjectCount": objects, "effectiveStorageLimitBytes": limit, "maxBuckets": maxb, "activeBucketCount": n, "maxAccessKeys": maxkeys, "activeAccessKeyCount": keys, "maxFileSizeBytes": maxfile, "planCode": code, "planName": plan, "isOverQuota": over, "s3Endpoint": s.Endpoint, "s3Region": s.Region, "cdnEndpoint": s.CDN, "bucketPrefix": a.BucketPrefix, "lastSyncedAt": last}, e
}
