package objects

import (
	"context"
	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"strings"
	"zeno.local/api/internal/modules/buckets"
	"zeno.local/api/internal/storage"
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
