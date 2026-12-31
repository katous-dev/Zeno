package worker

import (
	"context"
	"errors"
	"github.com/jackc/pgx/v5/pgtype"
	"zeno.local/api/internal/queries"
)

var Lost = errors.New("lease lost")

func owned(n int64, e error) error {
	if e != nil {
		return e
	}
	if n != 1 {
		return Lost
	}
	return nil
}
func (q *Queue) Renew(ctx context.Context, j Job) error {
	if q.Owner != j.LeaseOwner.String {
		return Lost
	}
	return owned(queries.New(q.Pool).Renew(ctx, queries.RenewParams{ID: j.ID, LeaseOwner: j.LeaseOwner, Attempts: j.Attempts, Generation: j.Generation}))
}
func (q *Queue) finish(ctx context.Context, j Job, state string) error {
	if q.Owner != j.LeaseOwner.String {
		return Lost
	}
	p := queries.FinishParams{ID: j.ID, Owner: j.LeaseOwner, Attempt: j.Attempts, Generation: j.Generation, State: state}
	if state == "retry" || state == "dead" {
		p.Reason = pgtype.Text{String: "reconciliation failed", Valid: true}
		p.DelaySeconds = delay(j.Attempts)
	}
	e := owned(queries.New(q.Pool).Finish(ctx, p))
	if e == nil && state == "dead" && q.Alert != nil {
		q.Alert(j.ID)
	}
	return e
}
