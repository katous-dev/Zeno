package media

import (
	"context"
	"encoding/json"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"net/http"
	"strings"
	"zeno.local/api/internal/modules/buckets"
	"zeno.local/api/internal/modules/objects"
	"zeno.local/api/internal/storage"
	"zeno.local/api/internal/worker"
)

type Upload struct {
	BucketID                               uuid.UUID
	Key, ContentType, WebhookURL, UploadID string
	DeclaredSize                           int64
	TranscodeVideo                         *bool
	Parts                                  []storage.Part
}

func (s *Service) get(ctx context.Context, a Actor, k Key, id uuid.UUID) (gin.H, error) {
	var raw []byte
	e := s.B.Pool.QueryRow(ctx, `SELECT jsonb_build_object('id',id,'userId',$1::uuid,'bucketId',bucket_id,'objectKey',object_key,'kind',kind,'sourceSizeBytes',source_size_bytes,'sourceEtag',source_etag,'mimeDetected',mime_detected,'width',width,'height',height,'durationMs',duration_ms,'derivedBucket',derived_bucket,'derivedPrefix',derived_prefix,'derivedBytes',derived_bytes,'hlsStatus',hls_status,'hlsRenditions',hls_renditions,'webhookUrl',webhook_url,'supersededAt',superseded_at,'createdAt',created_at,'updatedAt',updated_at,'deletedAt',deleted_at)
FROM media_assets WHERE id=$2 AND workspace_id=$3 AND deleted_at IS NULL AND superseded_at IS NULL AND ($4::uuid IS NULL OR media_api_key_id=$4 OR (media_api_key_id IS NULL AND upload_complete)) AND ($5::uuid IS NULL OR bucket_id=$5)`, a.UserID, id, a.WorkspaceID, optional(k.ID), k.Bucket).Scan(&raw)
	if e != nil {
		return nil, missing
	}
	var result gin.H
	e = json.Unmarshal(raw, &result)
	return result, e
}
func optional(id uuid.UUID) any {
	if id == uuid.Nil {
		return nil
	}
	return id
}
func (s *Service) list(ctx context.Context, a Actor, b string) ([]gin.H, error) {
	var bucket *uuid.UUID
	if b != "" {
		id, e := uuid.Parse(b)
		if e != nil {
			return nil, invalid
		}
		bucket = &id
	}
	rows, e := s.B.Pool.Query(ctx, "SELECT id FROM media_assets WHERE workspace_id=$1 AND ($2::uuid IS NULL OR bucket_id=$2) AND upload_complete AND deleted_at IS NULL AND superseded_at IS NULL ORDER BY created_at DESC,id DESC LIMIT 200", a.WorkspaceID, bucket)
	if e != nil {
		return nil, e
	}
	ids, e := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if e != nil {
		return nil, e
	}
	out := []gin.H{}
	for _, id := range ids {
		v, e := s.get(ctx, a, Key{}, id)
		if e != nil {
			return nil, e
		}
		out = append(out, v)
	}
	return out, nil
}
func (s *Service) init(ctx context.Context, a Actor, k Key, in Upload) (gin.H, error) {
	if k.Bucket != nil && *k.Bucket != in.BucketID {
		return nil, forbidden
	}
	if in.WebhookURL != "" && !validWebhook(in.WebhookURL) {
		return nil, invalid
	}
	b, e := s.B.Find(ctx, a, in.BucketID)
	if e != nil {
		return nil, e
	}
	if in.TranscodeVideo != nil && *in.TranscodeVideo && !a.AllowVideoHls {
		return nil, forbidden
	}
	c, e := s.Objects.Client(ctx, a)
	if e != nil {
		return nil, e
	}
	mp := in.DeclaredSize > 10<<20
	session, e := s.Objects.Start(ctx, a, b, c, objects.Input{Key: in.Key, SizeBytes: in.DeclaredSize, DeclaredSize: in.DeclaredSize, ContentType: in.ContentType}, mp)
	if e != nil {
		return nil, e
	}
	rid, ok := session["_reservation"].(uuid.UUID)
	if !ok {
		return nil, conflict
	}
	delete(session, "_reservation")
	id, e := uuid.NewV7()
	if e != nil {
		return nil, e
	}
	kind := "image"
	if strings.HasPrefix(in.ContentType, "video/") {
		kind = "video"
	}
	e = pgx.BeginFunc(ctx, s.B.Pool, func(tx pgx.Tx) error {
		_, e := tx.Exec(ctx, `INSERT INTO media_assets(id,workspace_id,bucket_id,media_api_key_id,object_key,kind,source_size_bytes,derived_bucket,derived_prefix,webhook_url,transcode_requested)
VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,nullif($10,''),coalesce($11,false))`, id, a.WorkspaceID, b.ID, k.ID, in.Key, kind, in.DeclaredSize, s.Derived, base(a, b, id), in.WebhookURL, in.TranscodeVideo)
		if e != nil {
			return e
		}
		tag, e := tx.Exec(ctx, "UPDATE upload_reservations SET asset_id=$1 WHERE id=$2 AND workspace_id=$3 AND bucket_id=$4 AND asset_id IS NULL AND status='active'", id, rid, a.WorkspaceID, b.ID)
		if e != nil {
			return e
		}
		if tag.RowsAffected() != 1 {
			return conflict
		}
		return nil
	})
	if e != nil {
		return nil, e
	}
	method := "put"
	if !mp {
		session["uploadUrl"] = session["url"]
		delete(session, "url")
	} else {
		method = "multipart"
		session["expiresInSec"] = 900
		parts := []gin.H{}
		for n := int32(1); n <= session["maxParts"].(int32); n++ {
			v, e := s.Objects.Sign(ctx, a, b, c, objects.Input{AssetID: id, UploadID: session["uploadId"].(string), PartNumber: n})
			if e != nil {
				return nil, e
			}
			v["partNumber"] = n
			parts = append(parts, v)
		}
		session["parts"] = parts
	}
	return gin.H{"assetId": id, "method": method, "uploadSession": session}, nil
}
func base(a Actor, b buckets.Bucket, id uuid.UUID) string {
	return a.WorkspaceID.String() + "/" + b.ID.String() + "/" + id.String() + "/"
}
func (s *Service) complete(ctx context.Context, a Actor, k Key, id uuid.UUID, in Upload) (gin.H, error) {
	var key, upload string
	var bucket uuid.UUID
	var transcode, done bool
	e := s.B.Pool.QueryRow(ctx, `SELECT m.bucket_id,m.object_key,coalesce(r.upload_id,''),m.transcode_requested,m.upload_complete FROM media_assets m JOIN upload_reservations r ON r.asset_id=m.id WHERE m.id=$1 AND m.workspace_id=$2 AND m.media_api_key_id=$3 AND m.deleted_at IS NULL AND m.superseded_at IS NULL`, id, a.WorkspaceID, k.ID).Scan(&bucket, &key, &upload, &transcode, &done)
	if e != nil || k.Bucket != nil && *k.Bucket != bucket {
		return nil, missing
	}
	if in.Key != "" && key != in.Key || in.UploadID != upload {
		return nil, invalid
	}
	b, e := s.B.Find(ctx, a, bucket)
	if e != nil {
		return nil, e
	}
	if !done {
		c, e := s.Objects.Client(ctx, a)
		if e != nil {
			return nil, e
		}
		_, e = s.Objects.Complete(ctx, a, b, c, objects.Input{Key: key, UploadID: upload, Parts: in.Parts, AssetID: id})
		if e != nil {
			return nil, e
		}
	}
	if in.TranscodeVideo != nil {
		transcode = *in.TranscodeVideo
	}
	var job any
	if !done {
		_, job, e = s.accept(ctx, a, b, key, id, transcode || b.Auto, true)
		if e != nil {
			return nil, e
		}
	} else {
		var existing uuid.UUID
		if s.B.Pool.QueryRow(ctx, "SELECT id FROM media_jobs WHERE asset_id=$1 ORDER BY created_at DESC LIMIT 1", id).Scan(&existing) == nil {
			job = existing
		}
	}
	asset, e := s.get(ctx, a, k, id)
	return gin.H{"asset": asset, "jobId": job}, e
}
func detect(data []byte) (string, string) {
	mime := http.DetectContentType(data)
	if strings.HasPrefix(mime, "image/") {
		return "image", mime
	}
	text := strings.TrimSpace(string(data))
	if strings.HasPrefix(text, "<svg") || strings.HasPrefix(text, "<?xml") && strings.Contains(text, "<svg") {
		return "image", "image/svg+xml"
	}
	if len(data) > 12 && string(data[4:8]) == "ftyp" {
		return "video", "video/mp4"
	}
	if mime == "video/webm" || mime == "video/mp4" {
		return "video", mime
	}
	return "", ""
}
func (s *Service) Portal(ctx context.Context, a Actor, b buckets.Bucket, key string, manual bool) (any, any, error) {
	return s.accept(ctx, a, b, key, uuid.Nil, manual || b.Auto, manual)
}
func (s *Service) accept(ctx context.Context, a Actor, b buckets.Bucket, key string, id uuid.UUID, want, strict bool) (any, any, error) {
	head, e := s.Root.Head(ctx, b.Physical, key)
	if e != nil {
		return nil, nil, missing
	}
	if head.Size > a.MaxFileSizeBytes {
		return nil, nil, buckets.Fault(413, "FILE_TOO_LARGE", "File too large")
	}
	data, e := s.Root.Sample(ctx, b.Physical, key)
	if e != nil {
		return nil, nil, offline
	}
	kind, mime := detect(data)
	if kind == "" || strict && id == uuid.Nil && kind != "video" {
		if strict {
			return nil, nil, invalid
		}
		return nil, nil, nil
	}
	want = want && kind == "video"
	if want && !a.AllowVideoHls {
		if strict {
			return nil, nil, forbidden
		}
		want = false
	}
	if want {
		if e = s.B.Check(ctx, true); e != nil {
			return nil, nil, e
		}
	}
	var job any
	e = pgx.BeginFunc(ctx, s.B.Pool, func(tx pgx.Tx) error {
		var used, cap, maxVideo int64
		if e := tx.QueryRow(ctx, `SELECT w.used_bytes+w.reserved_bytes,coalesce(w.custom_storage_bytes,p.max_storage_bytes),coalesce(p.max_video_transcode_bytes,0) FROM workspaces w JOIN plans p ON p.id=w.plan_id WHERE w.id=$1 AND w.status='active' FOR UPDATE OF w`, a.WorkspaceID).Scan(&used, &cap, &maxVideo); e != nil {
			return e
		}
		var old uuid.UUID
		var etag *string
		e := tx.QueryRow(ctx, "SELECT id,source_etag FROM media_assets WHERE bucket_id=$1 AND object_key=$2 AND deleted_at IS NULL AND superseded_at IS NULL AND upload_complete FOR UPDATE", b.ID, key).Scan(&old, &etag)
		if e != nil && e != pgx.ErrNoRows {
			return e
		}
		if old != uuid.Nil && id == uuid.Nil && etag != nil && head.ETag != nil && *etag == *head.ETag {
			id = old
		}
		if old != uuid.Nil && old != id {
			if _, e = tx.Exec(ctx, "UPDATE media_assets SET superseded_at=now() WHERE id=$1", old); e != nil {
				return e
			}
			if _, e = tx.Exec(ctx, "UPDATE media_jobs SET status='cancelled' WHERE asset_id=$1 AND status IN ('pending','processing')", old); e != nil {
				return e
			}
			if e = worker.Enqueue(ctx, tx, a.WorkspaceID, old, "derived_cleanup", 1); e != nil {
				return e
			}
		}
		if id == uuid.Nil {
			id, e = uuid.NewV7()
			if e != nil {
				return e
			}
			_, e = tx.Exec(ctx, `INSERT INTO media_assets(id,workspace_id,bucket_id,object_key,kind,source_size_bytes,source_etag,mime_detected,derived_bucket,derived_prefix,upload_complete) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true)`, id, a.WorkspaceID, b.ID, key, kind, head.Size, head.ETag, mime, s.Derived, base(a, b, id))
			if e != nil {
				return e
			}
		} else if id != old {
			tag, e := tx.Exec(ctx, "UPDATE media_assets SET upload_complete=true,mime_detected=$1,source_etag=$2,kind=$3 WHERE id=$4 AND workspace_id=$5 AND source_size_bytes=$6 AND deleted_at IS NULL AND superseded_at IS NULL", mime, head.ETag, kind, id, a.WorkspaceID, head.Size)
			if e != nil {
				return e
			}
			if tag.RowsAffected() != 1 {
				return conflict
			}
		}
		if want {
			if head.Size > maxVideo {
				return forbidden
			}
			var jid uuid.UUID
			e = tx.QueryRow(ctx, "SELECT id FROM media_jobs WHERE asset_id=$1 AND status IN ('pending','processing','completed') ORDER BY created_at DESC LIMIT 1", id).Scan(&jid)
			if e == nil {
				job = jid
				return nil
			}
			if e != pgx.ErrNoRows {
				return e
			}
			if head.Size > cap-used {
				return buckets.Fault(403, "QUOTA_EXCEEDED", "Derived storage limit")
			}
			jid, e = uuid.NewV7()
			if e != nil {
				return e
			}
			job = jid
			_, e = tx.Exec(ctx, "INSERT INTO media_jobs(id,workspace_id,bucket_id,asset_id,job_type,reserved_bytes) VALUES($1,$2,$3,$4,'video_hls',$5)", jid, a.WorkspaceID, b.ID, id, head.Size)
			if e != nil {
				return e
			}
			_, e = tx.Exec(ctx, "UPDATE media_assets SET hls_status='pending' WHERE id=$1", id)
			if e != nil {
				return e
			}
		}
		return buckets.Recount(ctx, tx, a.WorkspaceID)
	})
	return id, job, e
}
