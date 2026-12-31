package buckets

import (
	"context"
	"errors"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

func (s *Service) Create(ctx context.Context, a Actor, v Input) (Bucket, error) {
	if !valid(a, v) {
		return Bucket{}, invalid
	}
	if e := s.Check(ctx, false); e != nil {
		return Bucket{}, e
	}
	id, e := uuid.NewV7()
	if e != nil {
		return Bucket{}, e
	}
	b := a.BucketPrefix + v.DisplayName
	e = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if e := Allocate(ctx, tx, a, uuid.Nil, v.QuotaBytes); e != nil {
			return e
		}
		_, e := tx.Exec(ctx, `INSERT INTO buckets(id,workspace_id,display_name,rustfs_bucket_name,quota_bytes,state) VALUES($1,$2,$3,$4,$5,'provisioning')`, id, a.WorkspaceID, v.DisplayName, b, v.QuotaBytes)
		var pg *pgconn.PgError
		if errors.As(e, &pg) && pg.Code == "23505" {
			return Fault(409, "BUCKET_ALREADY_EXISTS", "Bucket already exists")
		}
		return e
	})
	if e != nil {
		return Bucket{}, e
	}
	absent, e := s.Driver.Absent(ctx, b)
	if e != nil || !absent || s.Driver.Create(ctx, b) != nil {
		s.compensate(ctx, a, id, false)
		return Bucket{}, offline
	}
	if s.Driver.Access(ctx, b, false) != nil || s.Admin.Quota(ctx, b, v.QuotaBytes) != nil || s.Driver.Lifecycle(ctx, b) != nil || s.Driver.CORS(ctx, b, []string{s.Origin}) != nil {
		s.compensate(ctx, a, id, true)
		return Bucket{}, offline
	}
	tag, e := s.Pool.Exec(ctx, `UPDATE buckets SET state='active',last_sync_started_at=now(),usage_synced_at=now() WHERE id=$1 AND workspace_id=$2 AND state='provisioning' AND generation=1 AND EXISTS(SELECT FROM workspaces WHERE id=$2 AND status='active')`, id, a.WorkspaceID)
	if e != nil || tag.RowsAffected() != 1 {
		s.compensate(ctx, a, id, true)
		return Bucket{}, offline
	}
	return s.Find(ctx, a, id)
}
