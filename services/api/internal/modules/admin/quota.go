package admin

import (
	"context"
	"encoding/json"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"zeno.local/api/internal/modules/auditlogs"
	"zeno.local/api/internal/modules/buckets"
	"zeno.local/api/internal/worker"
)

type QuotaInput struct {
	PlanID             *uuid.UUID
	CustomStorageBytes json.RawMessage
	AutoRebalance      bool
}
type QuotaHandler struct{ S *Service }
type allocation struct {
	ID        uuid.UUID
	Bucket    string
	Cap, Used int64
}

func (s *Service) quota(ctx context.Context, actor, target uuid.UUID, in QuotaInput) error {
	if in.PlanID == nil && in.CustomStorageBytes == nil {
		return invalid
	}
	var w uuid.UUID
	var version int64
	e := pgx.BeginFunc(ctx, s.B.Pool, func(tx pgx.Tx) error {
		var pool, plan uuid.UUID
		var old, used, held int64
		var custom *int64
		if e := tx.QueryRow(ctx, "SELECT id FROM storage_pools WHERE id=(SELECT pool_id FROM workspaces WHERE personal_user_id=$1) FOR UPDATE", target).Scan(&pool); e != nil {
			return missing
		}
		if e := tx.QueryRow(ctx, `SELECT w.id,w.plan_id,w.custom_storage_bytes,coalesce(w.custom_storage_bytes,p.max_storage_bytes),w.used_bytes,w.reserved_bytes,w.policy_version FROM workspaces w JOIN plans p ON p.id=w.plan_id WHERE w.personal_user_id=$1 AND w.status='active' AND w.infra_sync_status='synced' AND w.pending_release_bytes=0 FOR UPDATE OF w`, target).Scan(&w, &plan, &custom, &old, &used, &held, &version); e != nil {
			return conflict
		}
		if in.PlanID != nil {
			plan = *in.PlanID
		}
		if in.CustomStorageBytes != nil {
			if e := json.Unmarshal(in.CustomStorageBytes, &custom); e != nil || custom != nil && (*custom < 1 || *custom > 9007199254740991) {
				return invalid
			}
		}
		var limit int64
		if e := tx.QueryRow(ctx, "SELECT coalesce($1::bigint,max_storage_bytes) FROM plans WHERE id=$2 AND active", custom, plan).Scan(&limit); e != nil {
			return invalid
		}
		rows, e := tx.Query(ctx, `SELECT id,rustfs_bucket_name,quota_bytes,greatest(1,synced_used_bytes) FROM buckets WHERE workspace_id=$1 AND deleted_at IS NULL ORDER BY id FOR UPDATE`, w)
		if e != nil {
			return e
		}
		list, e := pgx.CollectRows(rows, pgx.RowToStructByPos[allocation])
		if e != nil {
			return e
		}
		var total, floor int64
		for _, b := range list {
			total += b.Cap
			floor += b.Used
		}
		if held > 0 && limit < old {
			return conflict
		}
		if total > limit && !in.AutoRebalance && used <= limit {
			return conflict
		}
		if limit > old {
			tag, e := tx.Exec(ctx, "UPDATE storage_pools SET allocated_bytes=allocated_bytes+$1 WHERE id=$2 AND budget_bytes-reserve_bytes-allocated_bytes>=$1", limit-old, pool)
			if e != nil {
				return e
			}
			if tag.RowsAffected() == 0 {
				return buckets.Fault(507, "QUOTA_EXCEEDED", "Pool capacity exceeded")
			}
		}
		for _, b := range list {
			n := b.Cap
			if total > limit {
				n = b.Used
				if limit > floor && total > floor {
					n += int64(float64(limit-floor) * (float64(max(int64(0), b.Cap-b.Used)) / float64(total-floor)))
				}
			}
			if _, e = tx.Exec(ctx, "UPDATE buckets SET desired_quota_bytes=$1 WHERE id=$2", n, b.ID); e != nil {
				return e
			}
		}
		version++
		_, e = tx.Exec(ctx, `UPDATE workspaces SET plan_id=$1,custom_storage_bytes=$2,is_over_quota=$3,pending_release_bytes=$4,policy_version=$5 WHERE id=$6`, plan, custom, used > limit, max(int64(0), old-max(floor, limit)), version, w)
		if e != nil {
			return e
		}
		if e = auditlogs.Record(ctx, tx, actor, target, w, "admin.tenant_quota_update"); e != nil {
			return e
		}
		return worker.Enqueue(ctx, tx, w, w, "tenant_quota", version)
	})
	if e != nil {
		return e
	}
	defer s.B.Queue.Notify()
	if e = (QuotaHandler{s}).Apply(ctx, worker.Job{AggregateID: w, Generation: version}); e != nil {
		return pending
	}
	return nil
}
func (h QuotaHandler) Current(ctx context.Context, j worker.Job) (bool, error) {
	return h.S.Current(ctx, j)
}
func (h QuotaHandler) Check(ctx context.Context, j worker.Job) (bool, error) {
	var ok bool
	e := h.S.B.Pool.QueryRow(ctx, "SELECT pending_release_bytes=0 AND NOT EXISTS(SELECT FROM buckets WHERE workspace_id=$1 AND desired_quota_bytes IS NOT NULL) FROM workspaces WHERE id=$1 AND policy_version=$2", j.AggregateID, j.Generation).Scan(&ok)
	return ok, e
}
func (h QuotaHandler) Apply(ctx context.Context, j worker.Job) error {
	p := h.S.B.Pool
	w := j.AggregateID
	rows, e := p.Query(ctx, `SELECT b.id,b.rustfs_bucket_name,b.desired_quota_bytes,b.synced_used_bytes FROM buckets b JOIN workspaces w ON w.id=b.workspace_id WHERE b.workspace_id=$1 AND w.policy_version=$2 AND b.desired_quota_bytes IS NOT NULL ORDER BY b.id`, w, j.Generation)
	if e != nil {
		return e
	}
	list, e := pgx.CollectRows(rows, pgx.RowToStructByPos[allocation])
	if e != nil {
		return e
	}
	for _, b := range list {
		if e = h.S.B.Admin.Quota(ctx, b.Bucket, b.Cap); e != nil {
			return e
		}
	}
	return pgx.BeginFunc(ctx, p, func(tx pgx.Tx) error {
		if _, e := tx.Exec(ctx, "SELECT id FROM storage_pools WHERE id=(SELECT pool_id FROM workspaces WHERE id=$1) FOR UPDATE", w); e != nil {
			return e
		}
		var release int64
		if e := tx.QueryRow(ctx, "SELECT pending_release_bytes FROM workspaces WHERE id=$1 AND policy_version=$2 FOR UPDATE", w, j.Generation).Scan(&release); e != nil {
			return e
		}
		if _, e := tx.Exec(ctx, "UPDATE buckets SET quota_bytes=desired_quota_bytes,desired_quota_bytes=NULL WHERE workspace_id=$1 AND desired_quota_bytes IS NOT NULL", w); e != nil {
			return e
		}
		if _, e := tx.Exec(ctx, "UPDATE storage_pools SET allocated_bytes=allocated_bytes-$1 WHERE id=(SELECT pool_id FROM workspaces WHERE id=$2)", release, w); e != nil {
			return e
		}
		_, e := tx.Exec(ctx, "UPDATE workspaces SET pending_release_bytes=0 WHERE id=$1", w)
		return e
	})
}
