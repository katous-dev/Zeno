package storage

import (
	"context"
	"net/url"
	"time"
)

func (a *Admin) Provision(ctx context.Context, i Identity) error {
	if !prefixPattern.MatchString(i.Prefix) || i.ID == "" || i.Secret == "" {
		return Invalid
	}
	var e error
	for attempt := 0; attempt < 3; attempt++ {
		e = a.call(ctx, "PUT", "add-user", url.Values{"accessKey": {i.ID}}, map[string]string{"secretKey": i.Secret, "status": "enabled"}, nil)
		if e == nil {
			e = a.policy(ctx, i, false)
		}
		if e != Unavailable {
			return e
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Duration(attempt+1) * 100 * time.Millisecond):
		}
	}
	return e
}
