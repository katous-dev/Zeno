package objects

import (
	"context"
	"crypto/sha256"
	"fmt"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"strings"
	"time"
	"zeno.local/api/internal/modules/buckets"
	"zeno.local/api/internal/storage"
)

type reservation struct {
	ID                           uuid.UUID
	Key, Status, UploadID, Prior string
	Size, Credit, PartSize       int64
	Max                          int32
	Created                      time.Time
	Result                       []byte
}

func (s *Service) reserve(ctx context.Context, a Actor, b Bucket, in Input, mp bool, old storage.Item) (reservation, error) {
	id, e := uuid.NewV7()
	r := reservation{ID: id, Key: in.Key, Size: in.SizeBytes}
	if e != nil {
		return r, e
	}
	kind := "put"
	duration := 900
	if mp {
		kind = "multipart"
		duration = 86400
		r.Size = in.DeclaredSize
		r.PartSize = max(8<<20, (r.Size+999)/1000)
		r.Max = int32((r.Size + r.PartSize - 1) / r.PartSize)
	}
	avail := s.Available(ctx)
	e = pgx.BeginFunc(ctx, s.B.Pool, func(tx pgx.Tx) error {
		var used, held, limit, maxFile, physical int64
		var over bool
		if _, e := tx.Exec(ctx, "SELECT id FROM storage_pools WHERE id=(SELECT pool_id FROM workspaces WHERE id=$1) FOR UPDATE", a.WorkspaceID); e != nil {
			return e
		}
		e := tx.QueryRow(ctx, `SELECT w.used_bytes,w.reserved_bytes,coalesce(w.custom_storage_bytes,p.max_storage_bytes),p.max_file_size_bytes,w.is_over_quota FROM workspaces w JOIN plans p ON p.id=w.plan_id WHERE w.id=$1 AND w.status='active' FOR UPDATE OF w`, a.WorkspaceID).Scan(&used, &held, &limit, &maxFile, &over)
		if e != nil {
			return e
		}
		if r.Size > maxFile {
			return buckets.Fault(413, "FILE_TOO_LARGE", "File too large")
		}
		if e = tx.QueryRow(ctx, "SELECT coalesce(sum(declared_bytes),0) FROM upload_reservations WHERE status IN ('active','finalizing','reconciling')").Scan(&physical); e != nil {
			return e
		}
		if avail-physical < r.Size {
			return buckets.Fault(507, "STORAGE_UNAVAILABLE", "Insufficient temporary space")
		}
		var baseline, cap, pending int64
		var start *time.Time
		var busy bool
		e = tx.QueryRow(ctx, `SELECT synced_used_bytes,quota_bytes,last_sync_started_at FROM buckets WHERE id=$1 AND workspace_id=$2 AND state='active' FOR UPDATE`, b.ID, a.WorkspaceID).Scan(&baseline, &cap, &start)
		if e != nil {
			return e
		}
		if start == nil {
			return conflict
		}
		e = tx.QueryRow(ctx, `SELECT coalesce(sum(CASE WHEN status='committed' THEN greatest(actual_net_bytes,0) ELSE net_reserved_bytes END),0),coalesce(bool_or(object_key=$2),false) FROM upload_reservations WHERE bucket_id=$1 AND status IN ('active','finalizing','reconciling','committed')`, b.ID, r.Key).Scan(&pending, &busy)
		if e != nil {
			return e
		}
		if old.ETag != nil {
			r.Prior = *old.ETag
		}
		if !busy && r.Prior != "" && old.Modified != nil && old.Modified.Add(time.Second).Before(*start) && old.Size <= baseline {
			r.Credit = old.Size
		}
		net := max(int64(0), r.Size-r.Credit)
		if over || used+held > limit-net || baseline+pending > cap-net {
			return quota
		}
		hash := sha256.Sum256([]byte(fmt.Sprintf("%s/%s/%d", kind, r.Key, r.Size)))
		_, e = tx.Exec(ctx, `INSERT INTO upload_reservations(id,workspace_id,bucket_id,object_key,kind,declared_bytes,overwrite_credit_bytes,prior_etag,net_reserved_bytes,part_size,max_parts,expires_at,request_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now()+$12*interval '1 second',$13)`, id, a.WorkspaceID, b.ID, r.Key, kind, r.Size, r.Credit, r.Prior, net, r.PartSize, r.Max, duration, hash[:])
		if e != nil {
			return e
		}
		return buckets.Recount(ctx, tx, a.WorkspaceID)
	})
	return r, e
}
func (s *Service) Start(ctx context.Context, a Actor, b Bucket, c *storage.S3, in Input, mp bool) (gin.H, error) {
	if !ValidKey(in.Key) || strings.TrimSpace(in.ContentType) == "" || len(in.ContentType) > 255 || strings.ContainsAny(in.ContentType, "\r\n") || mp && in.DeclaredSize < 5<<20 || !mp && in.SizeBytes < 1 {
		return nil, invalid
	}
	if e := s.B.Check(ctx, true); e != nil {
		return nil, e
	}
	old, e := c.Head(ctx, b.Physical, in.Key)
	if e != nil && e != storage.Missing {
		return nil, e
	}
	r, e := s.reserve(ctx, a, b, in, mp, old)
	if e != nil {
		return nil, e
	}
	if !mp {
		signed, e := c.Put(ctx, b.Physical, r.Key, r.Size, 15*time.Minute)
		if e != nil {
			return nil, e
		}
		return gin.H{"_reservation": r.ID, "url": signed.URL, "expiresInSec": 900}, nil
	}
	upload, e := c.Init(ctx, b.Physical, r.Key, in.ContentType)
	if e != nil {
		return nil, e
	}
	tag, e := s.B.Pool.Exec(ctx, "UPDATE upload_reservations SET upload_id=$1 WHERE id=$2 AND status='active'", upload, r.ID)
	if e != nil || tag.RowsAffected() != 1 {
		_ = c.Abort(ctx, b.Physical, r.Key, upload)
		return nil, offline
	}
	return gin.H{"_reservation": r.ID, "uploadId": upload, "partSize": r.PartSize, "maxParts": r.Max}, nil
}
