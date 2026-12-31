package objects

import (
	"context"
	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"strings"
	"zeno.local/api/internal/modules/buckets"
	"zeno.local/api/internal/storage"
	"zeno.local/api/internal/worker"
)

func (s *Service) Delete(ctx context.Context, a Actor, b Bucket, c *storage.S3, in Input) (gin.H, error) {
	if (len(in.Keys) == 0) == (in.FolderPrefix == "") || len(in.Keys) > 1000 {
		return nil, invalid
	}
	if in.FolderPrefix != "" && (!ValidKey(in.FolderPrefix) || !strings.HasSuffix(in.FolderPrefix, "/")) {
		return nil, invalid
	}
	count := 0
	for {
		keys := in.Keys
		if in.FolderPrefix != "" {
			page, e := c.List(ctx, b.Physical, in.FolderPrefix, "", 1000, true)
			if e != nil {
				return nil, e
			}
			for _, item := range page.Objects {
				if !strings.HasPrefix(item.Key, in.FolderPrefix) {
					return nil, invalid
				}
				keys = append(keys, item.Key)
			}
		}
		if len(keys) == 0 {
			break
		}
		for _, k := range keys {
			if !ValidKey(k) {
				return nil, invalid
			}
		}
		if e := c.DeleteKeys(ctx, b.Physical, keys); e != nil {
			return nil, e
		}
		e := pgx.BeginFunc(ctx, s.B.Pool, func(tx pgx.Tx) error {
			for _, k := range keys {
				if e := buckets.Retire(ctx, tx, a.WorkspaceID, b.ID, &k); e != nil {
					return e
				}
			}
			return nil
		})
		if e != nil {
			return nil, e
		}
		// Keep the durable job for retries, but acknowledge deletion only after
		// the derived objects have disappeared from the storage backend.
		if cleanup := s.B.Queue.Handlers["derived_cleanup"]; cleanup != nil {
			rows, err := s.B.Pool.Query(ctx, `SELECT j.id,j.workspace_id,j.aggregate_id,j.generation
                FROM outbox_jobs j JOIN media_assets m ON m.id=j.aggregate_id AND m.workspace_id=j.workspace_id
                WHERE j.workspace_id=$1 AND m.bucket_id=$2 AND m.object_key=ANY($3::text[])
                AND m.deleted_at IS NOT NULL AND j.topic='derived_cleanup' AND j.finished_at IS NULL`, a.WorkspaceID, b.ID, keys)
			if err != nil {
				return nil, err
			}
			jobs, err := pgx.CollectRows(rows, pgx.RowToStructByNameLax[worker.Job])
			if err != nil {
				return nil, err
			}
			for _, job := range jobs {
				if err = cleanup.Apply(ctx, job); err != nil {
					s.B.Queue.Notify()
					return nil, err
				}
			}
		}
		count += len(keys)
		if in.FolderPrefix == "" {
			break
		}
	}
	s.B.Queue.Notify()
	if e := s.B.Sync(ctx, a); e != nil {
		return nil, e
	}
	return gin.H{"ok": true, "deletedCount": count}, nil
}
