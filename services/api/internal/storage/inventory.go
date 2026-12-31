package storage

import (
	"context"
	"net/url"
	"reflect"
	"strings"
)

type Principal struct{ Status, PolicyName string }

func (a *Admin) Principals(ctx context.Context) (map[string]Principal, error) {
	var users map[string]Principal
	err := a.call(ctx, "GET", "list-users", nil, nil, &users)
	return users, err
}

// Matches tests the named policy and active service accounts without returning credentials.
func (a *Admin) Matches(ctx context.Context, user, prefix string, disabled bool, keys map[string]bool, remote Principal) (bool, bool, error) {
	expected, err := Tenant(prefix, disabled)
	if err != nil {
		return false, false, err
	}
	name := "zeno-" + prefix + "policy"
	status := "enabled"
	if disabled {
		status = "disabled"
	}
	var policy struct{ Policy Policy }
	if err = a.call(ctx, "GET", "info-canned-policy", url.Values{"name": {name}}, nil, &policy); err != nil {
		return false, false, err
	}
	var list struct {
		Accounts []struct{ ParentUser, AccountStatus, AccessKey string }
	}
	if err = a.call(ctx, "GET", "list-service-accounts", url.Values{"user": {user}}, nil, &list); err != nil {
		return false, false, err
	}
	found := map[string]bool{}
	for _, k := range list.Accounts {
		if k.ParentUser != user || k.AccessKey == "" {
			return false, false, Invalid
		}
		found[k.AccessKey] = k.AccountStatus == "on"
	}
	return remote.Status == status && remote.PolicyName == name && reflect.DeepEqual(expected, policy.Policy), reflect.DeepEqual(found, keys), nil
}

func (a *Admin) MatchesQuota(ctx context.Context, bucket string, limit int64) (bool, error) {
	if !bucketPattern.MatchString(bucket) {
		return false, Invalid
	}
	var q struct {
		Quota     int64
		QuotaType string `json:"quota_type"`
	}
	err := a.call(ctx, "GET", "quota/"+bucket, nil, nil, &q)
	return q.Quota == limit && strings.EqualFold(q.QuotaType, "hard"), err
}
