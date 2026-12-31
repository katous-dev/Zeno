package worker

import (
	"context"
	"time"
)

func (q *Queue) Dispatch(ctx context.Context, j Job) error {
	a := q.Handlers[j.Topic]
	if a == nil {
		return Permanent
	}
	if e := q.Renew(ctx, j); e != nil {
		return e
	}
	work, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	end := make(chan struct{})
	go func() {
		defer close(end)
		tick := time.NewTicker(20 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-work.Done():
				return
			case <-tick.C:
				if q.Renew(work, j) != nil {
					cancel()
					return
				}
			}
		}
	}()
	state := reconcile(work, a, j)
	cancel()
	<-end
	return q.finish(ctx, j, state)
}
