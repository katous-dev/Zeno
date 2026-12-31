package objects

import (
	"context"
	"encoding/json"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"time"
	"zeno.local/api/internal/modules/buckets"
	"zeno.local/api/internal/storage"
)

func (s *Service) settle(ctx context.Context, a Actor, b Bucket, r reservation, state string, body []byte) error {
	return pgx.BeginFunc(ctx, s.B.Pool, func(tx pgx.Tx) error {
		if _, e := tx.Exec(ctx, "SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", a.WorkspaceID); e != nil {
			return e
		}
		if _, e := tx.Exec(ctx, "SELECT id FROM buckets WHERE id=$1 AND workspace_id=$2 FOR UPDATE", b.ID, a.WorkspaceID); e != nil {
			return e
		}
		tag, e := tx.Exec(ctx, `UPDATE upload_reservations SET status=$1,result=$2,actual_net_bytes=declared_bytes-overwrite_credit_bytes,committed_at=CASE WHEN $1='committed' THEN clock_timestamp() END
WHERE id=$3 AND workspace_id=$4 AND bucket_id=$5 AND status IN ('finalizing','reconciling')`, state, body, r.ID, a.WorkspaceID, b.ID)
		if e != nil {
			return e
		}
		if tag.RowsAffected() != 1 {
			return conflict
		}
		return buckets.Recount(ctx, tx, a.WorkspaceID)
	})
}
func (s *Service) Complete(ctx context.Context, a Actor, b Bucket, c *storage.S3, in Input) (gin.H, error) {
	r, e := s.find(ctx, a, b, in.Key, in.UploadID, in.AssetID)
	if e != nil {
		return nil, e
	}
	if r.Status == "committed" || r.Status == "settled" {
		var out gin.H
		e = json.Unmarshal(r.Result, &out)
		return out, e
	}
	if r.Status != "active" {
		return nil, conflict
	}
	var parts []storage.Part
	if r.UploadID != "" {
		parts, e = c.Parts(ctx, b.Physical, r.Key, r.UploadID)
		if e != nil {
			return nil, e
		}
		if e = r.validate(in.Parts, parts); e != nil {
			return nil, e
		}
	}
	tag, e := s.B.Pool.Exec(ctx, "UPDATE upload_reservations SET status='finalizing' WHERE id=$1 AND status='active' AND expires_at>now()", r.ID)
	if e != nil {
		return nil, e
	}
	if tag.RowsAffected() != 1 {
		return nil, conflict
	}
	if r.UploadID != "" {
		e = c.Complete(ctx, b.Physical, r.Key, r.UploadID, parts)
	}
	head, err := c.Head(ctx, b.Physical, r.Key)
	if err != nil || head.Size != r.Size || head.ETag == nil || *head.ETag == r.Prior || head.Modified == nil || head.Modified.Before(r.Created.Truncate(time.Second)) {
		_, _ = s.B.Pool.Exec(ctx, "UPDATE upload_reservations SET status='reconciling' WHERE id=$1 AND status='finalizing'", r.ID)
		if e != nil {
			return nil, e
		}
		return nil, conflict
	}
	out := gin.H{"ok": true, "key": r.Key, "etag": head.ETag, "assetId": nil, "jobId": nil}
	if r.UploadID == "" {
		out["sizeBytes"] = head.Size
	}
	raw, err := json.Marshal(out)
	if err != nil {
		return nil, err
	}
	if err = s.settle(ctx, a, b, r, "committed", raw); err != nil {
		return nil, err
	}
	if s.CompleteMedia != nil && in.AssetID == uuid.Nil {
		asset, job, err := s.CompleteMedia(ctx, a, b, r.Key, false)
		if err != nil {
			return nil, err
		}
		out["assetId"] = asset
		out["jobId"] = job
		raw, _ = json.Marshal(out)
		_, err = s.B.Pool.Exec(ctx, "UPDATE upload_reservations SET result=$1 WHERE id=$2", raw, r.ID)
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}
func (s *Service) Abort(ctx context.Context, a Actor, b Bucket, c *storage.S3, upload string) error {
	if upload == "" {
		return invalid
	}
	r, e := s.find(ctx, a, b, "", upload, uuid.Nil)
	if e != nil {
		return e
	}
	tag, e := s.B.Pool.Exec(ctx, "UPDATE upload_reservations SET status='reconciling' WHERE id=$1 AND status IN ('active','reconciling')", r.ID)
	if e != nil {
		return e
	}
	if tag.RowsAffected() != 1 {
		return conflict
	}
	if e = c.Abort(ctx, b.Physical, r.Key, upload); e != nil {
		return e
	}
	if e = s.B.Sync(ctx, a); e != nil {
		return e
	}
	return s.settle(ctx, a, b, r, "aborted", nil)
}
