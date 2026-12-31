package storage

import (
	"context"
	"time"
)

type Identity struct{ ID, Prefix, Secret string }

func (Identity) String() string   { return "[identity]" }
func (Identity) GoString() string { return "[identity]" }

type Signed struct{ URL, Principal string }

func (Signed) String() string   { return "[presigned]" }
func (Signed) GoString() string { return "[presigned]" }

type ObjectStorageDriver interface {
	Create(context.Context, string) error
	Get(context.Context, string, string, time.Duration) (Signed, error)
	Put(context.Context, string, string, int64, time.Duration) (Signed, error)
	Part(context.Context, string, string, string, int32, int64, time.Duration) (Signed, error)
}
type StorageIAMAdminDriver interface {
	Healthy(context.Context) error
	Provision(context.Context, Identity) error
	Suspend(context.Context, Identity, []string) error
	Quota(context.Context, string, int64) error
	Issue(context.Context, Identity, Identity, string, string, *time.Time) error
	Delete(context.Context, string) error
}

var _ ObjectStorageDriver = (*S3)(nil)
var _ StorageIAMAdminDriver = (*Admin)(nil)
