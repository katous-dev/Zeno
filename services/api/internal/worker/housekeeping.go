package worker

import (
	"context"
	"github.com/jackc/pgx/v5/pgxpool"
	"time"
)

func Housekeeping(ctx context.Context, p *pgxpool.Pool) error {
	return Cron(ctx, p, 11008, func(ctx context.Context) error {
		for _, q := range []string{
			"DELETE FROM session_history WHERE expires_at<now()-interval '1 day'",
			"DELETE FROM auth_tokens WHERE expires_at<now()-interval '1 day'",
			"DELETE FROM auth_sessions WHERE expires_at<now()-interval '1 day'",
		} {
			if _, e := p.Exec(ctx, q); e != nil {
				return e
			}
		}
		return nil
	})
}
func (q *Queue) Maintain(ctx context.Context, report func()) {
	tick := time.NewTicker(5 * time.Minute)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			if e := Housekeeping(ctx, q.Pool); e != nil {
				report()
			}
			b, e := Status(ctx, q.Pool)
			if e != nil || b.Dead > 0 || b.OldestSeconds > 900 {
				report()
			}
		}
	}
}
