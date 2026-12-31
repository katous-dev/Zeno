package worker

import (
	"context"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Backlog struct{ Pending, Dead, OldestSeconds int64 }

func Status(ctx context.Context, p *pgxpool.Pool) (Backlog, error) {
	var b Backlog
	e := p.QueryRow(ctx, `SELECT count(*) FILTER(WHERE status!='dead'),count(*) FILTER(WHERE status='dead'),coalesce(extract(epoch FROM now()-min(created_at)),0)::bigint FROM outbox_jobs WHERE status IN ('pending','running','retry','dead')`).Scan(&b.Pending, &b.Dead, &b.OldestSeconds)
	return b, e
}
func Replay(ctx context.Context, p *pgxpool.Pool, id uuid.UUID) error {
	return pgx.BeginFunc(ctx, p, func(tx pgx.Tx) error {
		tag, e := tx.Exec(ctx, `UPDATE outbox_jobs SET status='pending',attempts=0,run_at=now(),finished_at=NULL,last_error=NULL WHERE id=$1 AND status='dead' AND pg_has_role(current_user,'zeno_ops','member')`, id)
		if e = owned(tag.RowsAffected(), e); e != nil {
			return e
		}
		aid, e := uuid.NewV7()
		if e != nil {
			return e
		}
		_, e = tx.Exec(ctx, `INSERT INTO audit_logs(id,action,resource_type,resource_id,metadata) VALUES($1,'replay','outbox',$2,jsonb_build_object('operator',session_user))`, aid, id.String())
		return e
	})
}
