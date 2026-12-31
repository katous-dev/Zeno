//go:build !ee

package edition

import (
	"context"
	"testing"
)

func TestCommunity(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	h := CommunityHooks{}
	if h.Check(ctx, Event{}) != nil || h.AfterCommit(ctx, Event{}) != nil {
		t.Fatal("community denied")
	}
	cancel()
	if h.Check(ctx, Event{}) == nil || h.AfterCommit(ctx, Event{}) == nil {
		t.Fatal("lost cancellation")
	}
}
