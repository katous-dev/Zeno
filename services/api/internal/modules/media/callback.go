package media

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"zeno.local/api/internal/modules/buckets"
	"zeno.local/api/internal/worker"
)

type Result struct {
	Attempt       int `json:"-"`
	Status        string
	DerivedBytes  int64
	HlsRenditions json.RawMessage
	Width, Height *int
	DurationMs    *int64
	Error         string
}

func (s *Service) callback(ctx context.Context, id uuid.UUID, in Result) (gin.H, error) {
	if in.Status != "completed" && in.Status != "failed" || in.DerivedBytes < 0 {
		return nil, invalid
	}
	raw, _ := json.Marshal(in)
	hash := sha256.Sum256(raw)
	var workspace, asset uuid.UUID
	var bucket, prefix string
	var attempt int
	e := s.B.Pool.QueryRow(ctx, "SELECT j.workspace_id,j.asset_id,j.attempts,a.derived_bucket,a.derived_prefix FROM media_jobs j JOIN media_assets a ON a.id=j.asset_id WHERE j.id=$1 AND a.deleted_at IS NULL AND a.superseded_at IS NULL", id).Scan(&workspace, &asset, &attempt, &bucket, &prefix)
	if e != nil {
		return nil, missing
	}
	if in.Attempt > 0 && attempt != in.Attempt || attempt > 1 && in.Attempt == 0 {
		return nil, conflict
	}
	hls := "failed"
	if in.Status == "completed" {
		hls = "ready"
		if in.DerivedBytes == 0 || len(in.HlsRenditions) == 0 || bucket != s.Derived {
			return nil, invalid
		}
		if sample, err := s.Root.Sample(ctx, bucket, prefix+"hls/master.m3u8"); err != nil || !bytes.HasPrefix(sample, []byte("#EXTM3U")) {
			return nil, conflict
		}
	}
	e = pgx.BeginFunc(ctx, s.B.Pool, func(tx pgx.Tx) error {
		if _, e := tx.Exec(ctx, "SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", workspace); e != nil {
			return e
		}
		var saved []byte
		var status string
		var valid, notify bool
		e := tx.QueryRow(ctx, `SELECT j.status,j.result_hash,coalesce(j.locked_until>now() AND j.locked_by IS NOT NULL,false),a.webhook_url IS NOT NULL AND a.media_api_key_id IS NOT NULL FROM media_jobs j JOIN media_assets a ON a.id=j.asset_id AND a.workspace_id=j.workspace_id JOIN workspaces w ON w.id=j.workspace_id WHERE j.id=$1 AND j.attempts=$2 AND a.deleted_at IS NULL AND a.superseded_at IS NULL AND w.status='active' FOR UPDATE OF j,a`, id, attempt).Scan(&status, &saved, &valid, &notify)
		if e != nil {
			return conflict
		}
		if bytes.Equal(saved, hash[:]) {
			return nil
		}
		if status != "processing" || !valid {
			return conflict
		}
		if _, e = tx.Exec(ctx, `UPDATE media_jobs SET status=$1,result_hash=$2,finished_at=now(),updated_at=now(),locked_until=NULL,reserved_bytes=0,last_error=CASE WHEN $1='failed' THEN 'transcode failed' END WHERE id=$3`, in.Status, hash[:], id); e != nil {
			return e
		}
		if in.Status != "completed" {
			in.DerivedBytes = 0
		}
		if _, e = tx.Exec(ctx, `UPDATE media_assets SET hls_status=$1,derived_bytes=$2,hls_renditions=$3,width=$4,height=$5,duration_ms=$6,updated_at=now() WHERE id=$7`, hls, in.DerivedBytes, in.HlsRenditions, in.Width, in.Height, in.DurationMs, asset); e != nil {
			return e
		}
		aid, e := uuid.NewV7()
		if e != nil {
			return e
		}
		if _, e = tx.Exec(ctx, "INSERT INTO audit_logs(id,workspace_id,action,resource_type,resource_id) VALUES($1,$2,$3,'media_job',$4)", aid, workspace, "media.video."+hls, id.String()); e != nil {
			return e
		}
		if notify {
			if e = worker.Enqueue(ctx, tx, workspace, id, "media_webhook", int64(attempt)); e != nil {
				return e
			}
		}
		return buckets.Recount(ctx, tx, workspace)
	})
	if e == nil {
		s.B.Queue.Notify()
	}
	return gin.H{"ok": true, "jobStatus": in.Status, "hlsStatus": hls}, e
}
