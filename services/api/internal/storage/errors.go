package storage

import (
	"errors"
	"github.com/aws/smithy-go"
	"strings"
)

var (
	QuotaExceeded = errors.New("QUOTA_EXCEEDED")
	Unavailable   = errors.New("STORAGE_UNAVAILABLE")
	Denied        = errors.New("FORBIDDEN")
	Invalid       = errors.New("VALIDATION_ERROR")
	Missing       = errors.New("NOT_FOUND")
)

func safe(err error) error {
	if err == nil {
		return nil
	}
	var api smithy.APIError
	if errors.As(err, &api) {
		if api.ErrorCode() == "InvalidRequest" && strings.HasPrefix(api.ErrorMessage(), "Bucket quota exceeded") {
			return QuotaExceeded
		}
		switch api.ErrorCode() {
		case "AccessDenied", "InvalidAccessKeyId", "SignatureDoesNotMatch":
			return Denied
		case "NotFound", "NoSuchKey", "NoSuchBucket", "NoSuchUpload":
			return Missing
		}
	}
	return Unavailable
}
