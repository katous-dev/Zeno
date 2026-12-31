package main

import (
	"context"
	"errors"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"strconv"
)

func repair(ctx context.Context, p *pgxpool.Pool, args []string) error {
	if len(args) != 3 || args[0] != "--approved-job" {
		return errors.New("expected --approved-job UUID generation")
	}
	id, e := uuid.Parse(args[1])
	if e != nil {
		return e
	}
	generation, e := strconv.ParseInt(args[2], 10, 64)
	if e != nil {
		return e
	}
	return pgx.BeginFunc(ctx, p, func(tx pgx.Tx) error {
		tag, e := tx.Exec(ctx, `UPDATE outbox_jobs j SET status='pending',attempts=0,run_at=now(),finished_at=NULL,last_error=NULL WHERE j.id=$1 AND j.generation=$2 AND j.status='dead' AND (j.topic='key_revoke' OR (j.topic='tenant_access' AND EXISTS(SELECT FROM workspaces w WHERE w.id=j.workspace_id AND w.policy_version=j.generation AND w.status='suspended' AND w.infra_sync_status='pending')) OR (j.topic='bucket_cleanup' AND EXISTS(SELECT FROM buckets b WHERE b.id=j.aggregate_id AND b.generation=j.generation AND b.state='cleanup')))`, id, generation)
		if e != nil {
			return e
		}
		if tag.RowsAffected() == 0 {
			return errors.New("repair refused")
		}
		aid, e := uuid.NewV7()
		if e != nil {
			return e
		}
		_, e = tx.Exec(ctx, "INSERT INTO audit_logs(id,action,resource_type,resource_id,metadata) VALUES($1,'repair','outbox',$2,jsonb_build_object('operator',session_user,'generation',$3::bigint))", aid, id.String(), generation)
		return e
	})
}
