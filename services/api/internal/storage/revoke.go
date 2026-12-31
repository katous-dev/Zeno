package storage

import (
	"context"
	"errors"
	"net/url"
)

func (a *Admin) Delete(ctx context.Context, id string) error {
	err := a.call(ctx, "DELETE", "delete-service-account", url.Values{"accessKey": {id}}, nil, nil)
	if err == Missing {
		return nil
	}
	return err
}
func (a *Admin) Suspend(ctx context.Context, i Identity, children []string) error {
	if !prefixPattern.MatchString(i.Prefix) || i.ID == "" {
		return Invalid
	}
	err := a.policy(ctx, i, true)
	err = errors.Join(err, a.call(ctx, "PUT", "set-user-status", url.Values{"accessKey": {i.ID}, "status": {"disabled"}}, nil, nil))
	for _, id := range children {
		err = errors.Join(err, a.Delete(ctx, id))
	}
	return err
}
