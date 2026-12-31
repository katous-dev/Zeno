package storage

import "strings"

func Scope(prefix, bucket, scope string) (Policy, error) {
	if !prefixPattern.MatchString(prefix) {
		return Policy{}, Invalid
	}
	target := prefix + "*"
	if bucket != "" {
		if !bucketPattern.MatchString(bucket) || !strings.HasPrefix(bucket, prefix) {
			return Policy{}, Invalid
		}
		target = bucket
	}
	arn := "arn:aws:s3:::" + target
	p := Policy{Version: "2012-10-17"}
	if scope != "write_only" {
		p.Statement = append(p.Statement, Statement{"Allow", []string{"s3:ListBucket", "s3:GetBucketLocation"}, []string{arn}})
	}
	var actions []string
	switch scope {
	case "read_only":
		actions = []string{"s3:GetObject"}
	case "read_write":
		actions = []string{"s3:GetObject", "s3:DeleteObject"}
		fallthrough
	case "write_only":
		actions = append(actions, "s3:PutObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts")
	default:
		return Policy{}, Invalid
	}
	p.Statement = append(p.Statement, Statement{"Allow", actions, []string{arn + "/*"}})
	return p, nil
}
