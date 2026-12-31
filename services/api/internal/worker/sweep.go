package worker

import (
	"context"
	"errors"
	"github.com/jackc/pgx/v5"
	"time"
)

func (q *Queue) Notify() {
	select {
	case q.Wake <- struct{}{}:
	default:
	}
}
func (q *Queue) Run(ctx context.Context, report func(error)) {
	tick := time.NewTicker(30 * time.Second)
	defer tick.Stop()
	q.Notify()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		case <-q.Wake:
		}
		for ctx.Err() == nil {
			j, e := q.Claim(ctx)
			if errors.Is(e, pgx.ErrNoRows) {
				break
			}
			if e == nil {
				e = q.Dispatch(ctx, j)
			}
			if e != nil {
				report(e)
				break
			}
		}
	}
}
