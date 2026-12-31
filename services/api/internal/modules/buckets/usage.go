package buckets

import (
	"context"
	"encoding/binary"
	"errors"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"time"

	"zeno.local/api/internal/worker"
)

func Recount(ctx context.Context, tx pgx.Tx, id uuid.UUID) error {
	_, e := tx.Exec(ctx, `WITH totals AS (SELECT
 (SELECT coalesce(sum(synced_used_bytes),0) FROM buckets WHERE workspace_id=$1 AND deleted_at IS NULL)
 +(SELECT coalesce(sum(greatest(actual_net_bytes,0)),0) FROM upload_reservations WHERE workspace_id=$1 AND status='committed')
 +(SELECT coalesce(sum(derived_bytes),0) FROM media_assets WHERE workspace_id=$1) AS used,
 (SELECT coalesce(sum(net_reserved_bytes),0) FROM upload_reservations WHERE workspace_id=$1 AND status IN ('active','finalizing','reconciling')) + (SELECT coalesce(sum(reserved_bytes),0) FROM media_jobs WHERE workspace_id=$1 AND status IN ('pending','processing')) AS reserved)
 UPDATE workspaces w SET used_bytes=t.used,reserved_bytes=t.reserved,is_over_quota=t.used>coalesce(w.custom_storage_bytes,p.max_storage_bytes) FROM totals t,plans p WHERE w.plan_id=p.id AND w.id=$1`, id)
	return e
}
func (s *Service) Sync(ctx context.Context, a Actor) error {
	return worker.Cron(ctx, s.Pool, int64(binary.BigEndian.Uint64(a.WorkspaceID[8:])), func(ctx context.Context) error { return s.scan(ctx, a) })
}
func (s *Service) scan(ctx context.Context, a Actor) error {
	list, e := s.all(ctx, a)
	if e != nil {
		return e
	}
	type result struct {
		b           Bucket
		used, count int64
		at          time.Time
	}
	var scans []result
	for _, b := range list {
		var t time.Time
		if e = s.Pool.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&t); e != nil {
			return e
		}
		n, k, err := s.Driver.Scan(ctx, b.Physical)
		if err != nil {
			return offline
		}
		scans = append(scans, result{b, n, k, t})
	}
	return pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", a.WorkspaceID); err != nil {
			return err
		}
		for _, r := range scans {
			tag, e := tx.Exec(ctx, `UPDATE buckets SET synced_used_bytes=$1,object_count_cached=$2,last_sync_started_at=$3,usage_synced_at=clock_timestamp()
WHERE id=$4 AND workspace_id=$5 AND state='active' AND generation=$6 AND (last_sync_started_at IS NULL OR last_sync_started_at<$3)`, r.used, r.count, r.at, r.b.ID, a.WorkspaceID, r.b.Generation)
			if e != nil {
				return e
			}
			if tag.RowsAffected() != 1 {
				return conflict
			}
			if _, e = tx.Exec(ctx, "UPDATE upload_reservations SET status='settled' WHERE workspace_id=$1 AND bucket_id=$2 AND status='committed' AND committed_at<$3", a.WorkspaceID, r.b.ID, r.at); e != nil {
				return e
			}
		}
		return Recount(ctx, tx, a.WorkspaceID)
	})
}

func (s *Service) Run(ctx context.Context, report func()) {
	tick := time.NewTicker(5 * time.Minute)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			s.ScanUsage(ctx, report)
		}
	}
}

// ScanUsage refreshes storage accounting independently of tenant login status.
func (s *Service) ScanUsage(ctx context.Context, report func()) {
	rows, e := s.Pool.Query(ctx, "SELECT personal_user_id,id FROM workspaces WHERE status IN ('active','suspended') AND deleted_at IS NULL AND is_personal")
	if e != nil {
		report()
		return
	}
	ids, e := pgx.CollectRows(rows, pgx.RowToStructByPos[struct{ User, Workspace uuid.UUID }])
	if e != nil {
		report()
		return
	}
	for _, id := range ids {
		if ctx.Err() != nil {
			return
		}
		a := Actor{UserID: id.User, WorkspaceID: id.Workspace}
		scan, cancel := context.WithTimeout(ctx, 4*time.Minute)
		e = s.Sync(scan, a)
		cancel()
		if e != nil && !errors.Is(e, worker.Busy) {
			report()
		}
	}
}
