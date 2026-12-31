//go:build !ee

package edition

import "context"

type CommunityHooks struct{}

func (CommunityHooks) Check(ctx context.Context, _ Event) error       { return ctx.Err() }
func (CommunityHooks) AfterCommit(ctx context.Context, _ Event) error { return ctx.Err() }

var _ Hooks = CommunityHooks{}
