package main

import (
	"context"
	"errors"
	"fmt"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"os"
	"zeno.local/api/internal/storage"
)

func reconcile(ctx context.Context, p *pgxpool.Pool) error {
	if e := status(ctx, p); e != nil {
		return e
	}
	endpoint := os.Getenv("RUSTFS_INTERNAL_ENDPOINT")
	if endpoint == "" || os.Getenv("RUSTFS_ACCESS_KEY") == "" || os.Getenv("RUSTFS_SECRET_KEY") == "" {
		return errors.New("missing storage configuration")
	}
	s := storage.NewS3(endpoint, endpoint, os.Getenv("RUSTFS_REGION"), storage.Identity{ID: os.Getenv("RUSTFS_ACCESS_KEY"), Secret: os.Getenv("RUSTFS_SECRET_KEY")})
	rows, e := p.Query(ctx, "SELECT id,rustfs_bucket_name,quota_bytes,synced_used_bytes,generation FROM buckets WHERE deleted_at IS NULL AND state='active'")
	if e != nil {
		return e
	}
	type bucket struct {
		ID                    uuid.UUID
		Name                  string
		Cap, Used, Generation int64
	}
	items, e := pgx.CollectRows(rows, pgx.RowToStructByPos[bucket])
	if e != nil {
		return e
	}
	var drift int
	for _, v := range items {
		used, _, err := s.Scan(ctx, v.Name)
		if err != nil || used != v.Used || used > v.Cap {
			drift++
			fmt.Printf("bucket=%s generation=%d unavailable=%t usage_mismatch=%t over_limit=%t\n", v.ID, v.Generation, err != nil, used != v.Used, used > v.Cap)
		}
	}
	var keys, iam int
	if e = p.QueryRow(ctx, `SELECT (SELECT count(*) FROM access_keys k JOIN workspaces w ON w.id=k.workspace_id WHERE k.revoked_at IS NULL AND (k.expires_at<now() OR w.status='suspended' OR k.status!='active')),count(*) FILTER(WHERE infra_sync_status!='synced' OR iam_provisioned_at IS NULL) FROM workspaces`).Scan(&keys, &iam); e != nil {
		return e
	}
	fmt.Printf("read_only=true bucket_drift=%d key_review=%d iam_review=%d\n", drift, keys, iam)
	return nil
}
