package storage

import (
	"context"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"time"
)

func expires(ttl time.Duration) func(*s3.PresignOptions) {
	return func(o *s3.PresignOptions) { o.Expires = ttl }
}
func (s *S3) Get(ctx context.Context, b, k string, ttl time.Duration) (Signed, error) {
	if ttl <= 0 {
		return Signed{}, Invalid
	}
	v, e := s.sign.PresignGetObject(ctx, &s3.GetObjectInput{Bucket: &b, Key: &k}, expires(ttl))
	if e != nil {
		return Signed{}, safe(e)
	}
	return Signed{v.URL, s.principal}, nil
}
func (s *S3) Put(ctx context.Context, b, k string, n int64, ttl time.Duration) (Signed, error) {
	if n < 0 || ttl <= 0 {
		return Signed{}, Invalid
	}
	v, e := s.sign.PresignPutObject(ctx, &s3.PutObjectInput{Bucket: &b, Key: &k, ContentLength: &n}, expires(ttl))
	if e != nil {
		return Signed{}, safe(e)
	}
	return Signed{v.URL, s.principal}, nil
}
func (s *S3) Part(ctx context.Context, b, k, id string, n int32, length int64, ttl time.Duration) (Signed, error) {
	if length <= 0 || id == "" || n < 1 || n > 10000 || ttl <= 0 {
		return Signed{}, Invalid
	}
	v, e := s.sign.PresignUploadPart(ctx, &s3.UploadPartInput{Bucket: &b, Key: &k, UploadId: &id, PartNumber: &n, ContentLength: &length}, expires(ttl))
	if e != nil {
		return Signed{}, safe(e)
	}
	return Signed{v.URL, s.principal}, nil
}
