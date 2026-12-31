package worker

import "context"

// Current reads desired state and generation from PostgreSQL. Check verifies actual remote state.
type Adapter interface {
	Current(context.Context, Job) (bool, error)
	Check(context.Context, Job) (bool, error)
	Apply(context.Context, Job) error
}

func reconcile(ctx context.Context, a Adapter, j Job) string {
	current, e := a.Current(ctx, j)
	if e != nil {
		return retry(j, e)
	}
	if !current {
		return "superseded"
	}
	done, e := a.Check(ctx, j)
	if e != nil {
		return retry(j, e)
	}
	if !done {
		if j.Attempts > j.MaxAttempts {
			return "dead"
		}
		current, e = a.Current(ctx, j)
		if e != nil {
			return retry(j, e)
		}
		if !current {
			return "superseded"
		}
		if e = a.Apply(ctx, j); e != nil {
			return retry(j, e)
		}
		done, e = a.Check(ctx, j)
		if e != nil || !done {
			return retry(j, e)
		}
	}
	current, e = a.Current(ctx, j)
	if e != nil {
		return retry(j, e)
	}
	if !current {
		return "superseded"
	}
	return "succeeded"
}
