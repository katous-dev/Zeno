package storage

import (
	"context"
	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
)

type S3 struct {
	client    *s3.Client
	sign      *s3.PresignClient
	principal string
}

func NewS3(internal, public, region string, i Identity) *S3 {
	client := func(endpoint string) *s3.Client {
		return s3.New(s3.Options{Region: region, BaseEndpoint: aws.String(endpoint), UsePathStyle: true, Credentials: credentials.NewStaticCredentialsProvider(i.ID, i.Secret, ""), RequestChecksumCalculation: aws.RequestChecksumCalculationWhenRequired})
	}
	return &S3{client(internal), s3.NewPresignClient(client(public)), i.ID}
}
func (s *S3) Create(ctx context.Context, bucket string) error {
	_, e := s.client.CreateBucket(ctx, &s3.CreateBucketInput{Bucket: &bucket})
	return safe(e)
}
