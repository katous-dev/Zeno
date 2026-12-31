package storage

import (
	"context"
	"encoding/json"
	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
)

func (s *S3) Access(ctx context.Context, b string, public bool) error {
	block := !public
	_, e := s.client.PutPublicAccessBlock(ctx, &s3.PutPublicAccessBlockInput{Bucket: &b, PublicAccessBlockConfiguration: &types.PublicAccessBlockConfiguration{BlockPublicAcls: aws.Bool(true), IgnorePublicAcls: aws.Bool(true), BlockPublicPolicy: &block, RestrictPublicBuckets: &block}})
	if e != nil {
		return safe(e)
	}
	if public {
		doc, _ := json.Marshal(map[string]any{"Version": "2012-10-17", "Statement": []any{map[string]any{"Effect": "Allow", "Principal": "*", "Action": []string{"s3:GetObject"}, "Resource": []string{"arn:aws:s3:::" + b + "/*"}}}})
		_, e = s.client.PutBucketPolicy(ctx, &s3.PutBucketPolicyInput{Bucket: &b, Policy: aws.String(string(doc))})
	} else {
		_, e = s.client.DeleteBucketPolicy(ctx, &s3.DeleteBucketPolicyInput{Bucket: &b})
	}
	return safe(e)
}
func (s *S3) CORS(ctx context.Context, b string, origins []string) error {
	_, e := s.client.PutBucketCors(ctx, &s3.PutBucketCorsInput{Bucket: &b, CORSConfiguration: &types.CORSConfiguration{CORSRules: []types.CORSRule{{AllowedMethods: []string{"GET", "PUT", "HEAD"}, AllowedOrigins: origins, AllowedHeaders: []string{"*"}, ExposeHeaders: []string{"ETag"}, MaxAgeSeconds: aws.Int32(3600)}}}})
	return safe(e)
}
func (s *S3) Lifecycle(ctx context.Context, b string) error {
	_, e := s.client.PutBucketLifecycleConfiguration(ctx, &s3.PutBucketLifecycleConfigurationInput{Bucket: &b, LifecycleConfiguration: &types.BucketLifecycleConfiguration{Rules: []types.LifecycleRule{{ID: aws.String("abort-incomplete"), Filter: &types.LifecycleRuleFilter{Prefix: aws.String("")}, Status: types.ExpirationStatusEnabled, AbortIncompleteMultipartUpload: &types.AbortIncompleteMultipartUpload{DaysAfterInitiation: aws.Int32(1)}}}}})
	return safe(e)
}
func (s *S3) Absent(ctx context.Context, b string) (bool, error) {
	_, err := s.client.HeadBucket(ctx, &s3.HeadBucketInput{Bucket: &b})
	if safe(err) == Missing {
		return true, nil
	}
	return false, safe(err)
}
func (s *S3) Remove(ctx context.Context, b string) error {
	_, e := s.client.DeleteBucket(ctx, &s3.DeleteBucketInput{Bucket: &b})
	if safe(e) == Missing {
		return nil
	}
	return safe(e)
}
func (s *S3) Scan(ctx context.Context, b string) (int64, int64, error) {
	pages := s3.NewListObjectsV2Paginator(s.client, &s3.ListObjectsV2Input{Bucket: &b})
	var total, count int64
	for pages.HasMorePages() {
		page, e := pages.NextPage(ctx)
		if e != nil {
			return 0, 0, safe(e)
		}
		for _, o := range page.Contents {
			if o.Size == nil || *o.Size < 0 {
				return 0, 0, Unavailable
			}
			total += *o.Size
			count++
		}
	}
	return total, count, nil
}
func (s *S3) Empty(ctx context.Context, b string) error {
	for {
		res, e := s.client.ListMultipartUploads(ctx, &s3.ListMultipartUploadsInput{Bucket: &b})
		if e != nil {
			return safe(e)
		}
		if len(res.Uploads) == 0 {
			break
		}
		for _, u := range res.Uploads {
			_, e = s.client.AbortMultipartUpload(ctx, &s3.AbortMultipartUploadInput{Bucket: &b, Key: u.Key, UploadId: u.UploadId})
			if e != nil && safe(e) != Missing {
				return safe(e)
			}
		}
	}
	for {
		page, e := s.client.ListObjectsV2(ctx, &s3.ListObjectsV2Input{Bucket: &b, MaxKeys: aws.Int32(1000)})
		if e != nil {
			return safe(e)
		}
		if len(page.Contents) == 0 {
			return nil
		}
		keys := make([]types.ObjectIdentifier, 0, len(page.Contents))
		for _, o := range page.Contents {
			keys = append(keys, types.ObjectIdentifier{Key: o.Key})
		}
		out, e := s.client.DeleteObjects(ctx, &s3.DeleteObjectsInput{Bucket: &b, Delete: &types.Delete{Objects: keys}})
		if e != nil {
			return safe(e)
		}
		if len(out.Errors) > 0 {
			return Unavailable
		}
	}
}
