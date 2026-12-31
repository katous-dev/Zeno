package main

import (
	"context"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5/pgxpool"
	"os"
	"zeno.local/api/internal/worker"
)

func operate(ctx context.Context, args []string) error {
	if len(args) < 1 || os.Getenv("OPS_DATABASE_URL") == "" {
		return errors.New("ops database required")
	}
	p, e := pgxpool.New(ctx, os.Getenv("OPS_DATABASE_URL"))
	if e != nil {
		return e
	}
	defer p.Close()
	var allowed bool
	if e = p.QueryRow(ctx, "SELECT pg_has_role(current_user,'zeno_ops','member')").Scan(&allowed); e != nil || !allowed {
		return errors.New("ops role required")
	}
	switch args[0] {
	case "status":
		return status(ctx, p)
	case "reconcile":
		return reconcile(ctx, p)
	case "repair":
		return repair(ctx, p, args[1:])
	}
	return errors.New("invalid operation")
}
func status(ctx context.Context, p *pgxpool.Pool) error {
	jobs, e := worker.Status(ctx, p)
	if e != nil {
		return e
	}
	var suspended, pending, age, expired, media, uploads int64
	e = p.QueryRow(ctx, `SELECT count(*) FILTER(WHERE status='suspended'),count(*) FILTER(WHERE infra_sync_status!='synced'),
(SELECT coalesce(extract(epoch FROM now()-min(usage_synced_at)),0)::bigint FROM buckets WHERE state='active'),
(SELECT count(*) FROM outbox_jobs WHERE status='running' AND lease_until<now()),
(SELECT count(*) FROM media_jobs WHERE status='processing' AND locked_until<now()),
(SELECT count(*) FROM upload_reservations WHERE status IN ('active','reconciling','finalizing') AND expires_at<now()) FROM workspaces`).Scan(&suspended, &pending, &age, &expired, &media, &uploads)
	if e != nil {
		return e
	}
	fmt.Printf("suspended=%d infra_pending=%d outbox_pending=%d dead=%d oldest_seconds=%d scan_age=%d expired_leases=%d stale_media=%d expired_uploads=%d degraded=%t\n", suspended, pending, jobs.Pending, jobs.Dead, jobs.OldestSeconds, age, expired, media, uploads, pending+jobs.Dead+expired+media+uploads > 0 || age > 900)
	return nil
}
