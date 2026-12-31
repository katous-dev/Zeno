package storage

import (
	"context"
	"encoding/json"
	"time"
)

func (a *Admin) Quota(ctx context.Context, bucket string, n int64) error {
	if !bucketPattern.MatchString(bucket) || n <= 0 {
		return Invalid
	}
	if err := a.call(ctx, "PUT", "quota/"+bucket, nil, map[string]any{"quota": n, "quota_type": "HARD"}, nil); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	for {
		var data struct {
			Buckets   map[string]json.RawMessage `json:"buckets_usage"`
			Converged *bool                      `json:"usage_snapshot_converged"`
		}
		err := a.call(ctx, "GET", "datausageinfo", nil, nil, &data)
		if err == Denied {
			return err
		}
		if err == nil && len(data.Buckets[bucket]) > 0 && (data.Converged == nil || *data.Converged) {
			return nil
		}
		select {
		case <-ctx.Done():
			return Unavailable
		case <-time.After(500 * time.Millisecond):
		}
	}
}
