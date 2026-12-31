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
	admin := storage.NewAdmin(endpoint, os.Getenv("RUSTFS_REGION"), storage.Identity{ID: os.Getenv("RUSTFS_ACCESS_KEY"), Secret: os.Getenv("RUSTFS_SECRET_KEY")})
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
		quotaOK, quotaErr := admin.MatchesQuota(ctx, v.Name, v.Cap)
		if quotaErr != nil || !quotaOK || err != nil || used != v.Used || used > v.Cap {
			drift++
			fmt.Printf("bucket=%s generation=%d unavailable=%t usage_mismatch=%t over_limit=%t quota_match=%t\n", v.ID, v.Generation, err != nil, used != v.Used, used > v.Cap, quotaOK)
		}
	}
	var keys, iam int
	if e = p.QueryRow(ctx, `SELECT (SELECT count(*) FROM access_keys k JOIN workspaces w ON w.id=k.workspace_id WHERE k.revoked_at IS NULL AND (k.expires_at<now() OR w.status='suspended' OR k.status!='active')),count(*) FILTER(WHERE infra_sync_status!='synced' OR iam_provisioned_at IS NULL) FROM workspaces`).Scan(&keys, &iam); e != nil {
		return e
	}

	users, e := admin.Principals(ctx)
	if e != nil {
		return e
	}
	rows, e = p.Query(ctx, `SELECT w.id,w.rustfs_iam_user,w.storage_prefix,w.status='suspended',
      ARRAY(SELECT k.access_key_id FROM access_keys k WHERE k.workspace_id=w.id AND k.revoked_at IS NULL AND k.status='active' AND (k.expires_at IS NULL OR k.expires_at>now()) AND w.status='active')
      FROM workspaces w WHERE w.iam_provisioned_at IS NOT NULL`)
	if e != nil {
		return e
	}
	type workspace struct {
		ID           uuid.UUID
		User, Prefix string
		Disabled     bool
		Keys         []string
	}
	work, e := pgx.CollectRows(rows, pgx.RowToStructByPos[workspace])
	if e != nil {
		return e
	}
	incomplete := false
	for _, w := range work {
		expected := map[string]bool{}
		for _, id := range w.Keys {
			expected[id] = true
		}
		remote, ok := users[w.User]
		delete(users, w.User)
		if !ok {
			iam++
			keys += len(expected)
			continue
		}
		policyOK, keysOK, err := admin.Matches(ctx, w.User, w.Prefix, w.Disabled, expected, remote)
		if err != nil {
			incomplete = true
		}
		if !policyOK {
			iam++
		}
		if !keysOK {
			keys++
		}
	}
	rows, e = p.Query(ctx, `SELECT derived_bucket,derived_prefix FROM media_assets WHERE hls_status='ready' AND deleted_at IS NULL AND superseded_at IS NULL`)
	if e != nil {
		return e
	}
	type video struct{ Bucket, Prefix string }
	videos, e := pgx.CollectRows(rows, pgx.RowToStructByPos[video])
	if e != nil {
		return e
	}
	missing := 0
	for _, v := range videos {
		if _, err := s.Head(ctx, v.Bucket, v.Prefix+"hls/master.m3u8"); err != nil {
			missing++
		}
	}
	fmt.Printf("read_only=true bucket_drift=%d key_review=%d iam_review=%d unmanaged_users=%d media_review=%d incomplete=%t\n", drift, keys, iam, len(users), missing, incomplete)
	if incomplete {
		return errors.New("IAM inventory incomplete")
	}
	return nil
}
