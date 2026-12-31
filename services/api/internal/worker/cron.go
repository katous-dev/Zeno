package worker

import (
	"context"
	"errors"
	"github.com/jackc/pgx/v5/pgxpool"
	"time"
)

var Busy = errors.New("cron busy")

func Cron(ctx context.Context, p *pgxpool.Pool, key int64, fn func(context.Context) error) error {
	c, e := p.Acquire(ctx)
	if e != nil {
		return e
	}
	var ok bool
	if e = c.QueryRow(ctx, "SELECT pg_try_advisory_lock($1)", key).Scan(&ok); e != nil {
		c.Hijack().Close(context.Background())
		return e
	}
	if !ok {
		c.Release()
		return Busy
	}
	defer func() {
		clean, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		var unlocked bool
		if e := c.QueryRow(clean, "SELECT pg_advisory_unlock($1)", key).Scan(&unlocked); e != nil || !unlocked {
			c.Hijack().Close(clean)
			return
		}
		c.Release()
	}()
	return fn(ctx)
}
