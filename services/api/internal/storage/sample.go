package storage

import (
	"context"
	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"io"
)

func (s *S3) Sample(ctx context.Context, b, k string) ([]byte, error) {
	v, e := s.client.GetObject(ctx, &s3.GetObjectInput{Bucket: &b, Key: &k, Range: aws.String("bytes=0-511")})
	if e != nil {
		return nil, safe(e)
	}
	defer v.Body.Close()
	data, e := io.ReadAll(io.LimitReader(v.Body, 512))
	return data, safe(e)
}
