package storage

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/smithy-go"
	"net/http"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
)

func random(n int) string { b := make([]byte, n); rand.Read(b); return hex.EncodeToString(b) }
func TestPolicies(t *testing.T) {
	for _, prefix := range []string{"", "u12345678-*", "u12345678?", "u1234567-", "u1234567A-"} {
		if _, e := Tenant(prefix, false); e == nil {
			t.Fatal("prefix")
		}
	}
	for _, b := range []string{"u12345678-*", "u12345678-a?", "u12345678-abc/x", "u00000000-private", "derived"} {
		if _, e := Scope("u12345678-", b, "read_only"); e == nil {
			t.Fatal("bucket")
		}
	}
	for _, scope := range []string{"read_only", "write_only", "read_write"} {
		p, e := Scope("u12345678-", "u12345678-test", scope)
		if e != nil {
			t.Fatal(e)
		}
		raw, _ := json.Marshal(p)
		s := string(raw)
		if strings.Contains(s, "CreateBucket") || strings.Contains(s, "ListAllMyBuckets") || strings.Contains(s, "GetObject") != (scope != "write_only") || strings.Contains(s, "PutObject") != (scope != "read_only") {
			t.Fatal(scope)
		}
	}
	if safe(&smithy.GenericAPIError{Code: "Unknown", Message: "canary"}).Error() != "STORAGE_UNAVAILABLE" {
		t.Fatal("unsafe")
	}
	i := Identity{ID: "test", Secret: "secret"}
	v, e := NewS3("http://internal:9000", "https://public.test", "us-east-1", i).Get(t.Context(), "bucket", "path", time.Minute)
	if e != nil || !strings.HasPrefix(v.URL, "https://public.test/bucket/path?") || strings.Contains(v.URL, "internal") {
		t.Fatal("endpoint")
	}
}
func TestRustFS(t *testing.T) {
	endpoint := os.Getenv("TEST_RUSTFS_URL")
	if endpoint == "" {
		t.Skip("requires isolated RustFS")
	}
	ctx := t.Context()
	root := Identity{ID: "zenotest", Secret: os.Getenv("TEST_RUSTFS_SECRET")}
	admin := NewAdmin(endpoint, "us-east-1", root)
	sdk := func(i Identity) *S3 { return NewS3(endpoint, endpoint, "us-east-1", i) }
	must := func(label string, e error) {
		t.Helper()
		if e != nil {
			t.Fatal(label, e)
		}
	}
	must("health", admin.Healthy(ctx))
	i := Identity{ID: "zeno-" + random(7), Secret: random(16), Prefix: "u" + random(4) + "-"}
	child := Identity{ID: "key" + random(7), Secret: random(16)}
	b, k := i.Prefix+"demo", "object"
	must("provision", admin.Provision(ctx, i))
	must("retry", admin.Provision(ctx, i))
	must("bucket", sdk(root).Create(ctx, b))
	must("quota", admin.Quota(ctx, b, 1<<20))
	must("issue", admin.Issue(ctx, i, child, b, "read_write", nil))
	{
		users, err := admin.Principals(ctx)
		must("inventory", err)
		policyOK, keysOK, err := admin.Matches(ctx, i.ID, i.Prefix, false, map[string]bool{child.ID: true}, users[i.ID])
		must("read IAM", err)
		quotaOK, err := admin.MatchesQuota(ctx, b, 1<<20)
		must("read quota", err)
		if !policyOK || !keysOK || !quotaOK {
			t.Fatalf("policy=%t keys=%t quota=%t", policyOK, keysOK, quotaOK)
		}
		_, keysOK, err = admin.Matches(ctx, i.ID, i.Prefix, false, map[string]bool{}, users[i.ID])
		must("drift", err)
		if keysOK {
			t.Fatal("untracked key missed")
		}
	}
	sign := sdk(i)
	put, e := sign.Put(ctx, b, k, 3, time.Minute)
	must("put", e)
	get, e := sign.Get(ctx, b, k, time.Minute)
	must("get", e)
	childGet, e := sdk(child).Get(ctx, b, k, time.Minute)
	must("child", e)
	request := func(label, method string, v Signed, want int) {
		t.Helper()
		u, e := url.Parse(v.URL)
		if e != nil || !strings.HasPrefix(u.Query().Get("X-Amz-Credential"), v.Principal+"/") {
			t.Fatal("wrong principal")
		}
		body := ""
		if method == "PUT" {
			body = "abc"
		}
		req, e := http.NewRequestWithContext(ctx, method, v.URL, strings.NewReader(body))
		if e != nil {
			t.Fatal("request")
		}
		res, e := http.DefaultClient.Do(req)
		if e != nil {
			t.Fatal("transport")
		}
		defer res.Body.Close()
		t.Log(label, res.StatusCode)
		if res.StatusCode != want {
			t.Errorf("%s expected %d", label, want)
		}
	}
	request("before PUT", "PUT", put, 200)
	request("before GET", "GET", get, 200)
	request("child GET", "GET", childGet, 200)
	foreign := "u" + random(4) + "-other"
	must("other bucket", sdk(root).Create(ctx, foreign))
	foreignPut, e := sdk(child).Put(ctx, foreign, k, 3, time.Minute)
	must("sign foreign", e)
	request("foreign PUT", "PUT", foreignPut, 403)
	derived := "zeno-derived-" + random(4)
	must("derived", sdk(root).Create(ctx, derived))
	derivedPut, e := sdk(child).Put(ctx, derived, k, 3, time.Minute)
	must("sign derived", e)
	request("derived PUT", "PUT", derivedPut, 403)
	for _, scope := range []string{"read_only", "write_only"} {
		ci := Identity{ID: "key" + random(7), Secret: random(16)}
		must(scope, admin.Issue(ctx, i, ci, b, scope, nil))
		g, e := sdk(ci).Get(ctx, b, k, time.Minute)
		must(scope, e)
		p, e := sdk(ci).Put(ctx, b, k, 3, time.Minute)
		must(scope, e)
		read, write := 200, 403
		if scope == "write_only" {
			read, write = 403, 200
		}
		request(scope+" GET", "GET", g, read)
		request(scope+" PUT", "PUT", p, write)
		must("revoke", admin.Delete(ctx, ci.ID))
	}
	tooLarge := strings.NewReader(strings.Repeat("x", 2<<20))
	large := "over"
	_, err := sdk(child).client.PutObject(ctx, &s3.PutObjectInput{Bucket: &b, Key: &large, Body: tooLarge})
	var api smithy.APIError
	if !errors.As(err, &api) {
		t.Fatal("hard quota not confirmed")
	}
	t.Log("hard quota", api.ErrorCode())
	if safe(err) != QuotaExceeded {
		t.Error("unexpected hard quota code")
	}
	upload, e := sign.client.CreateMultipartUpload(ctx, &s3.CreateMultipartUploadInput{Bucket: &b, Key: &k})
	must("init", safe(e))
	part, e := sign.Part(ctx, b, k, *upload.UploadId, 1, 3, time.Minute)
	must("part", e)
	for _, signed := range []Signed{put, part} {
		u, _ := url.Parse(signed.URL)
		t.Log("signed", u.Query().Get("X-Amz-SignedHeaders"))
		req, _ := http.NewRequest("PUT", signed.URL, strings.NewReader("incorrect"))
		res, e := http.DefaultClient.Do(req)
		if e != nil {
			t.Fatal("transport")
		}
		res.Body.Close()
		if res.StatusCode/100 == 2 {
			t.Error("size mismatch accepted")
		}
	}
	request("before part", "PUT", part, 200)
	must("suspend", admin.Suspend(ctx, i, []string{child.ID}))
	request("after GET", "GET", get, 403)
	request("after PUT", "PUT", put, 403)
	request("after part", "PUT", part, 403)
	request("after child", "GET", childGet, 403)
}
func TestBucket(t *testing.T) {
	ep := os.Getenv("TEST_RUSTFS_URL")
	if ep == "" {
		t.Skip("requires RustFS")
	}
	s := NewS3(ep, ep, "us-east-1", Identity{ID: "zenotest", Secret: os.Getenv("TEST_RUSTFS_SECRET")})
	b := "u" + random(4) + "-test"
	ctx := t.Context()
	if absent, e := s.Absent(ctx, b); e != nil || !absent {
		t.Fatal("head", e)
	}
	for _, v := range []struct {
		name string
		do   func() error
	}{
		{"create", func() error { return s.Create(ctx, b) }},
		{"private", func() error { return s.Access(ctx, b, false) }},
		{"cors", func() error { return s.CORS(ctx, b, []string{"http://localhost:3000"}) }},
		{"lifecycle", func() error { return s.Lifecycle(ctx, b) }},
		{"public", func() error { return s.Access(ctx, b, true) }},
		{"block", func() error { return s.Access(ctx, b, false) }},
		{"empty", func() error { return s.Empty(ctx, b) }},
		{"remove", func() error { return s.Remove(ctx, b) }},
	} {
		if e := v.do(); e != nil {
			t.Fatal(v.name, e)
		}
	}
}
