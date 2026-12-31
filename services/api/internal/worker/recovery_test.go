package worker

import (
	"context"
	"errors"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"testing"
	"time"
	"zeno.local/api/internal/testdb"
)

type fake struct {
	generation int64
	writes     int
	err        error
}

func (f *fake) Current(ctx context.Context, j Job) (bool, error) {
	return f.generation == j.Generation, nil
}
func (f *fake) Check(ctx context.Context, j Job) (bool, error) { return f.writes > 0, nil }
func (f *fake) Apply(ctx context.Context, j Job) error {
	if f.err != nil {
		return f.err
	}
	f.writes++
	return nil
}
func TestRecovery(t *testing.T) {
	ctx := t.Context()
	p := testdb.Open(t)
	a, b := New(p), New(p)
	remote := &fake{generation: 1}
	a.Handlers["policy"] = remote
	b.Handlers["policy"] = remote
	insert := func(rollback bool, g int64) {
		t.Helper()
		e := pgx.BeginFunc(ctx, p, func(tx pgx.Tx) error {
			id := uuid.New()
			for range 2 {
				if e := Enqueue(ctx, tx, uuid.Nil, id, "policy", g); e != nil {
					return e
				}
			}
			if rollback {
				return Busy
			}
			return nil
		})
		if e != nil && !(rollback && errors.Is(e, Busy)) {
			t.Fatal(e)
		}
	}
	insert(true, 1)
	if _, e := a.Claim(ctx); !errors.Is(e, pgx.ErrNoRows) {
		t.Fatal("orphan", e)
	}
	insert(false, 1)
	type result struct {
		q *Queue
		j Job
		e error
	}
	ch := make(chan result, 2)
	for _, q := range []*Queue{a, b} {
		go func() { j, e := q.Claim(ctx); ch <- result{q, j, e} }()
	}
	x, y := <-ch, <-ch
	if x.e != nil {
		x, y = y, x
	}
	if x.e != nil || !errors.Is(y.e, pgx.ErrNoRows) {
		t.Fatal("claim", x.e, y.e)
	}
	if e := x.q.Renew(ctx, x.j); e != nil {
		t.Fatal(e)
	}
	if e := remote.Apply(ctx, x.j); e != nil {
		t.Fatal(e)
	}
	if _, e := p.Exec(ctx, "UPDATE outbox_jobs SET lease_until=now()-interval '1 second'"); e != nil {
		t.Fatal(e)
	}
	j, e := y.q.Claim(ctx)
	if e != nil {
		t.Fatal(e)
	}
	if !errors.Is(x.q.finish(ctx, x.j, "succeeded"), Lost) {
		t.Fatal("stale ACK")
	}
	if e = y.q.Dispatch(ctx, j); e != nil || remote.writes != 1 {
		t.Fatal("duplicated", e)
	}
	insert(false, 2)
	j, e = a.Claim(ctx)
	if e != nil {
		t.Fatal(e)
	}
	if e = a.Dispatch(ctx, j); e != nil {
		t.Fatal(e)
	}
	var state string
	if e = p.QueryRow(ctx, "SELECT status FROM outbox_jobs WHERE id=$1", j.ID).Scan(&state); e != nil || state != "superseded" {
		t.Fatal(state, e)
	}
	remote.err = Permanent
	remote.writes = 0
	insert(false, 1)
	j, e = a.Claim(ctx)
	if e != nil {
		t.Fatal(e)
	}
	var alerted bool
	a.Alert = func(uuid.UUID) { alerted = true }
	if e = a.Dispatch(ctx, j); e != nil || !alerted {
		t.Fatal("dead", e)
	}
	if counts, e := Status(ctx, p); e != nil || counts.Dead != 1 || counts.Pending != 0 {
		t.Fatal(counts, e)
	}
	if delay(1) < 2 || delay(30) > 900 || retry(Job{Attempts: 8, MaxAttempts: 8}, Busy) != "dead" || retry(Job{Attempts: 1, MaxAttempts: 8}, Busy) != "retry" {
		t.Fatal("retry")
	}
	if _, e = p.Exec(ctx, "CREATE ROLE zeno_ops NOLOGIN"); e != nil {
		t.Fatal(e)
	}
	defer p.Exec(ctx, "DROP ROLE zeno_ops")
	if e = Replay(ctx, p, j.ID); e != nil {
		t.Fatal(e)
	}
	var n int
	if e = p.QueryRow(ctx, "SELECT count(*) FROM audit_logs WHERE action='replay'").Scan(&n); e != nil || n != 1 {
		t.Fatal("audit", e)
	}
	remote.err = nil
	run, stop := context.WithCancel(ctx)
	defer stop()
	done := make(chan struct{})
	go func() {
		defer close(done)
		a.Run(run, func(e error) {
			if run.Err() == nil {
				t.Error(e)
			}
		})
	}()
	a.Notify()
	limit := time.After(4 * time.Second)
	for {
		counts, e := Status(ctx, p)
		if e != nil {
			t.Fatal(e)
		}
		if counts.Pending == 0 {
			break
		}
		select {
		case <-limit:
			t.Fatal("not drained")
		case <-time.After(30 * time.Millisecond):
		}
	}
	stop()
	<-done
	if remote.writes != 1 {
		t.Fatal("replay")
	}
	c, cancel := context.WithCancel(ctx)
	e = Cron(c, p, 55, func(context.Context) error {
		if !errors.Is(Cron(ctx, p, 55, func(context.Context) error { return nil }), Busy) {
			t.Fatal("concurrent cron")
		}
		cancel()
		return context.Canceled
	})
	cancel()
	if !errors.Is(e, context.Canceled) || Cron(ctx, p, 55, func(context.Context) error { return nil }) != nil {
		t.Fatal("lock leak")
	}
}
