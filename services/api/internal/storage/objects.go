package storage

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	"net/url"
	"path"
	"strings"
	"time"
)

func WorkspaceIdentity(key []byte, id, prefix string) Identity {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte("zeno/iam/v1/" + id))
	return Identity{ID: id, Prefix: prefix, Secret: hex.EncodeToString(mac.Sum(nil))[:40]}
}

type Item struct {
	Key      string     `json:"key"`
	Size     int64      `json:"sizeBytes"`
	Modified *time.Time `json:"lastModified"`
	ETag     *string    `json:"etag"`
}
type Listing struct {
	Folders []string `json:"folders"`
	Objects []Item   `json:"objects"`
	Next    *string  `json:"nextCursor"`
}
type Part struct {
	Number int32  `json:"partNumber"`
	ETag   string `json:"etag"`
	Size   int64  `json:"-"`
}

func (s *S3) List(ctx context.Context, b, prefix, cursor string, limit int32, recursive bool) (Listing, error) {
	in := &s3.ListObjectsV2Input{Bucket: &b, Prefix: &prefix, MaxKeys: &limit}
	if !recursive {
		in.Delimiter = aws.String("/")
	}
	if cursor != "" {
		in.ContinuationToken = &cursor
	}
	res, e := s.client.ListObjectsV2(ctx, in)
	if e != nil {
		return Listing{}, safe(e)
	}
	l := Listing{Folders: []string{}, Objects: []Item{}, Next: res.NextContinuationToken}
	for _, p := range res.CommonPrefixes {
		l.Folders = append(l.Folders, aws.ToString(p.Prefix))
	}
	for _, v := range res.Contents {
		k := aws.ToString(v.Key)
		if recursive || k != prefix || !strings.HasSuffix(k, "/") {
			l.Objects = append(l.Objects, Item{k, aws.ToInt64(v.Size), v.LastModified, v.ETag})
		}
	}
	return l, nil
}
func (s *S3) Head(ctx context.Context, b, k string) (Item, error) {
	v, e := s.client.HeadObject(ctx, &s3.HeadObjectInput{Bucket: &b, Key: &k})
	if e != nil {
		return Item{}, safe(e)
	}
	return Item{k, aws.ToInt64(v.ContentLength), v.LastModified, v.ETag}, nil
}
func (s *S3) Folder(ctx context.Context, b, k string) error {
	_, e := s.client.PutObject(ctx, &s3.PutObjectInput{Bucket: &b, Key: &k, ContentType: aws.String("application/x-directory")})
	return safe(e)
}
func (s *S3) DeleteKeys(ctx context.Context, b string, keys []string) error {
	var list []types.ObjectIdentifier
	for _, k := range keys {
		list = append(list, types.ObjectIdentifier{Key: aws.String(k)})
	}
	out, e := s.client.DeleteObjects(ctx, &s3.DeleteObjectsInput{Bucket: &b, Delete: &types.Delete{Objects: list}})
	if e != nil {
		return safe(e)
	}
	if len(out.Errors) != 0 {
		return Unavailable
	}
	return nil
}
func (s *S3) Download(ctx context.Context, b, k string, download bool, ttl time.Duration) (Signed, error) {
	mime := map[string]string{".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif", ".mp4": "video/mp4", ".mp3": "audio/mpeg", ".webm": "video/webm", ".txt": "text/plain"}[strings.ToLower(path.Ext(k))]
	disposition := "inline"
	if mime == "" || download {
		mime = "application/octet-stream"
		disposition = "attachment; filename*=UTF-8''" + url.PathEscape(path.Base(k))
	}
	v, e := s.sign.PresignGetObject(ctx, &s3.GetObjectInput{Bucket: &b, Key: &k, ResponseContentType: &mime, ResponseContentDisposition: &disposition}, expires(ttl))
	if e != nil {
		return Signed{}, safe(e)
	}
	return Signed{v.URL, s.principal}, nil
}
func (s *S3) Init(ctx context.Context, b, k, content string) (string, error) {
	r, e := s.client.CreateMultipartUpload(ctx, &s3.CreateMultipartUploadInput{Bucket: &b, Key: &k, ContentType: &content})
	if e != nil {
		return "", safe(e)
	}
	return aws.ToString(r.UploadId), nil
}
func (s *S3) Parts(ctx context.Context, b, k, id string) ([]Part, error) {
	p := s3.NewListPartsPaginator(s.client, &s3.ListPartsInput{Bucket: &b, Key: &k, UploadId: &id})
	var parts []Part
	for p.HasMorePages() {
		page, e := p.NextPage(ctx)
		if e != nil {
			return nil, safe(e)
		}
		for _, v := range page.Parts {
			parts = append(parts, Part{aws.ToInt32(v.PartNumber), aws.ToString(v.ETag), aws.ToInt64(v.Size)})
		}
	}
	return parts, nil
}
func (s *S3) Complete(ctx context.Context, b, k, id string, parts []Part) error {
	var values []types.CompletedPart
	for _, v := range parts {
		values = append(values, types.CompletedPart{ETag: aws.String(v.ETag), PartNumber: aws.Int32(v.Number)})
	}
	_, e := s.client.CompleteMultipartUpload(ctx, &s3.CompleteMultipartUploadInput{Bucket: &b, Key: &k, UploadId: &id, MultipartUpload: &types.CompletedMultipartUpload{Parts: values}})
	return safe(e)
}
func (s *S3) Abort(ctx context.Context, b, k, id string) error {
	_, e := s.client.AbortMultipartUpload(ctx, &s3.AbortMultipartUploadInput{Bucket: &b, Key: &k, UploadId: &id})
	if safe(e) == Missing {
		return nil
	}
	return safe(e)
}
func (s *S3) HasUploads(ctx context.Context, b string) (bool, error) {
	r, e := s.client.ListMultipartUploads(ctx, &s3.ListMultipartUploadsInput{Bucket: &b, MaxUploads: aws.Int32(1)})
	if e != nil {
		return false, safe(e)
	}
	return len(r.Uploads) > 0, nil
}
