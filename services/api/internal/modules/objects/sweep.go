package objects

import (
	"context"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"time"
	"zeno.local/api/internal/queries"
	"zeno.local/api/internal/worker"
)

func (s *Service) Sweep(ctx context.Context) error {
	return worker.Cron(ctx, s.B.Pool, 80301, func(ctx context.Context) error {
		rows, e := s.B.Pool.Query(ctx, `SELECT r.id,w.personal_user_id,r.bucket_id,r.object_key,coalesce(r.upload_id,'') FROM upload_reservations r JOIN workspaces w ON w.id=r.workspace_id WHERE r.status IN ('active','reconciling','finalizing') AND r.expires_at<now()-interval '1 minute' ORDER BY r.expires_at LIMIT 100`)
		if e != nil {
			return e
		}
		type entry struct {
			ID, User, Bucket uuid.UUID
			Key, Upload      string
		}
		items, e := pgx.CollectRows(rows, pgx.RowToStructByPos[entry])
		if e != nil {
			return e
		}
		for _, item := range items {
			a, e := queries.New(s.B.Pool).Personal(ctx, item.User)
			if e != nil {
				continue
			}
			b, e := s.B.Find(ctx, a, item.Bucket)
			if e != nil {
				continue
			}
			tag, e := s.B.Pool.Exec(ctx, "UPDATE upload_reservations SET status='reconciling' WHERE id=$1 AND status IN ('active','finalizing','reconciling')", item.ID)
			if e != nil {
				return e
			}
			if tag.RowsAffected() != 1 {
				continue
			}
			if item.Upload != "" {
				c, e := s.Client(ctx, a)
				if e != nil {
					return e
				}
				if e = c.Abort(ctx, b.Physical, item.Key, item.Upload); e != nil {
					return e
				}
			}
			if e = s.B.Sync(ctx, a); e != nil {
				return e
			}
			if e = s.settle(ctx, a, b, reservation{ID: item.ID}, "expired", nil); e != nil {
				return e
			}
		}
		return nil
	})
}
func (s *Service) Run(ctx context.Context, report func()) {
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			if s.Sweep(ctx) != nil {
				report()
			}
		}
	}
}
