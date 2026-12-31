package objects

import (
	"context"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"strings"
	"time"
	"zeno.local/api/internal/storage"
)

func (s *Service) find(ctx context.Context, a Actor, b Bucket, key, upload string, asset uuid.UUID) (reservation, error) {
	rows, e := s.B.Pool.Query(ctx, `SELECT id,object_key,status,coalesce(upload_id,''),coalesce(prior_etag,''),declared_bytes,overwrite_credit_bytes,part_size,max_parts,created_at,result FROM upload_reservations
WHERE workspace_id=$1 AND bucket_id=$2 AND (($3!='' AND upload_id=$3 AND kind='multipart') OR ($3='' AND kind='put' AND object_key=$4))
AND asset_id IS NOT DISTINCT FROM nullif($5::uuid,'00000000-0000-0000-0000-000000000000'::uuid) AND status IN ('active','finalizing','committed','settled','reconciling') ORDER BY created_at DESC LIMIT 2`, a.WorkspaceID, b.ID, upload, key, asset)
	if e != nil {
		return reservation{}, e
	}
	list, e := pgx.CollectRows(rows, pgx.RowToStructByPos[reservation])
	if e != nil {
		return reservation{}, e
	}
	if len(list) == 0 {
		return reservation{}, missing
	}
	if len(list) > 1 && list[1].Status != "settled" && list[1].Status != "committed" {
		return reservation{}, conflict
	}
	return list[0], nil
}
func (r reservation) length(n int32) int64 {
	if n < 1 || n > r.Max {
		return 0
	}
	if n == r.Max {
		return r.Size - r.PartSize*int64(r.Max-1)
	}
	return r.PartSize
}
func (s *Service) Sign(ctx context.Context, a Actor, b Bucket, c *storage.S3, in Input) (gin.H, error) {
	if in.UploadID == "" {
		return nil, invalid
	}
	r, e := s.find(ctx, a, b, "", in.UploadID, in.AssetID)
	if e != nil {
		return nil, e
	}
	n := r.length(in.PartNumber)
	if n == 0 || r.Status != "active" || time.Since(r.Created) >= 24*time.Hour {
		return nil, invalid
	}
	signed, e := c.Part(ctx, b.Physical, r.Key, r.UploadID, in.PartNumber, n, min(15*time.Minute, time.Until(r.Created.Add(24*time.Hour))))
	return gin.H{"url": signed.URL, "expectedContentLength": n}, e
}
func (r reservation) validate(client, actual []storage.Part) error {
	if len(client) != int(r.Max) || len(actual) != len(client) {
		return invalid
	}
	for i, p := range client {
		v := actual[i]
		if p.Number != int32(i+1) || v.Number != p.Number || v.Size != r.length(p.Number) || p.ETag == "" || strings.Trim(p.ETag, "\"") != strings.Trim(v.ETag, "\"") {
			return invalid
		}
	}
	return nil
}
