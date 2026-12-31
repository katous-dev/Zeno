package edition

import "context"

type Event struct{ WorkspaceID, Action string }

// Hooks may veto a validated operation. Core enforces mandatory rules before calling Check.
type Hooks interface {
	Check(context.Context, Event) error
	AfterCommit(context.Context, Event) error
}
