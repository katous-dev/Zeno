package objects

import (
	"context"
	"github.com/google/uuid"
	"net/http"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
	"zeno.local/api/internal/modules/buckets"
	"zeno.local/api/internal/queries"
	"zeno.local/api/internal/storage"
	"zeno.local/api/internal/testdb"
	"zeno.local/api/internal/worker"
)

func TestKeys(t *testing.T) {
	for _, k := range []string{"", "/foo", "a//b", "..", "a/../b", "x\r\n", "a\\b", strings.Repeat("á", 513)} {
		if ValidKey(k) {
			t.Error("unsafe key")
		}
	}
	r := reservation{Size: 17, PartSize: 8, Max: 3}
	if r.length(0) != 0 || r.length(3) != 1 || r.length(4) != 0 {
		t.Fatal("part size")
	}
	p := []storage.Part{{Number: 1, Size: 8, ETag: "1"}, {Number: 2, Size: 8, ETag: "2"}, {Number: 3, Size: 1, ETag: "3"}}
	if r.validate(p, p) != nil || r.validate(p[:2], p) == nil {
		t.Fatal("count")
	}
	p[2].Number = 2
	if r.validate(p, p) == nil {
		t.Fatal("duplicate")
	}
}
func TestLive(t *testing.T) {
	ep := os.Getenv("TEST_RUSTFS_URL")
	if ep == "" {
		t.Skip("requires RustFS")
	}
	ctx := t.Context()
	p := testdb.Open(t)
	must := func(e error) {
		t.Helper()
		if e != nil {
			t.Fatal(e)
		}
	}
	var id uuid.UUID
	var iam string
	must(p.QueryRow(ctx, "UPDATE workspaces SET iam_provisioned_at=now() RETURNING personal_user_id,rustfs_iam_user").Scan(&id, &iam))
	a, e := queries.New(p).Personal(ctx, id)
	must(e)
	root := storage.Identity{ID: "zenotest", Secret: os.Getenv("TEST_RUSTFS_SECRET")}
	admin := storage.NewAdmin(ep, "us-east-1", root)
	d := storage.NewS3(ep, ep, "us-east-1", root)
	bs := &buckets.Service{Pool: p, Queue: worker.New(p), Admin: admin, Driver: d, Endpoint: ep, AdminEndpoint: ep, Region: "us-east-1", Origin: "http://localhost:3000", Free: func(context.Context) int { return 100 }}
	s := &Service{B: bs, IAMKey: []byte(uuid.NewString()), Available: func(context.Context) int64 { return 1 << 40 }}
	must(admin.Provision(ctx, storage.WorkspaceIdentity(s.IAMKey, iam, a.BucketPrefix)))
	b, e := bs.Create(ctx, a, buckets.Input{DisplayName: "uploads", QuotaBytes: 30 << 20})
	must(e)
	c, e := s.Client(ctx, a)
	must(e)
	put := func(raw string, n int) string {
		req, e := http.NewRequest("PUT", raw, strings.NewReader(strings.Repeat("x", n)))
		if e != nil {
			t.Fatal("request")
		}
		res, e := http.DefaultClient.Do(req)
		if e != nil {
			t.Fatal("transport")
		}
		defer res.Body.Close()
		if res.StatusCode != 200 {
			t.Fatal("put", res.StatusCode)
		}
		return res.Header.Get("ETag")
	}
	get, e := c.Download(ctx, b.Physical, "file.svg", false, time.Minute)
	must(e)
	u, _ := url.Parse(get.URL)
	if !strings.HasPrefix(u.Query().Get("response-content-disposition"), "attachment") {
		t.Fatal("unsafe preview")
	}
	in := Input{Key: "folder/a", SizeBytes: 5, ContentType: "text/plain"}
	v, e := s.Start(ctx, a, b, c, in, false)
	must(e)
	put(v["url"].(string), 5)
	_, e = s.Complete(ctx, a, b, c, in)
	must(e)
	_, e = s.Complete(ctx, a, b, c, in)
	must(e)
	must(bs.Sync(ctx, a))
	must(c.Folder(ctx, b.Physical, "folder-2/"))
	v, e = s.Start(ctx, a, b, c, Input{Key: "video", ContentType: "video/mp4", DeclaredSize: 8<<20 + 7}, true)
	must(e)
	upload := v["uploadId"].(string)
	var parts []storage.Part
	for i, n := range []int{8 << 20, 7} {
		x, e := s.Sign(ctx, a, b, c, Input{UploadID: upload, PartNumber: int32(i + 1)})
		must(e)
		if x["expectedContentLength"].(int64) != int64(n) {
			t.Fatal("size")
		}
		parts = append(parts, storage.Part{Number: int32(i + 1), ETag: put(x["url"].(string), n)})
	}
	bad := a
	bad.WorkspaceID = uuid.New()
	if _, e = s.Sign(ctx, bad, b, c, Input{UploadID: upload, PartNumber: 1}); e == nil {
		t.Fatal("cross-tenant")
	}
	if _, e = s.Complete(ctx, a, b, c, Input{UploadID: upload, Parts: parts[:1]}); e == nil {
		t.Fatal("incomplete")
	}
	_, e = s.Complete(ctx, a, b, c, Input{UploadID: upload, Parts: parts})
	must(e)
	_, e = s.Delete(ctx, a, b, c, Input{FolderPrefix: "folder/"})
	must(e)
	if _, e = c.Head(ctx, b.Physical, "folder-2/"); e != nil {
		t.Fatal("sibling")
	}
	v, e = s.Start(ctx, a, b, c, Input{Key: "abort", ContentType: "video/mp4", DeclaredSize: 5 << 20}, true)
	must(e)
	must(s.Abort(ctx, a, b, c, v["uploadId"].(string)))
	_, e = p.Exec(ctx, "UPDATE buckets SET quota_bytes=10,synced_used_bytes=9,last_sync_started_at=now()")
	must(e)
	_, e = p.Exec(ctx, "UPDATE workspaces SET used_bytes=9")
	must(e)
	stamp := time.Now().Add(-time.Hour)
	etag := "fixture"
	old := storage.Item{ETag: &etag, Modified: &stamp, Size: 5}
	s.Available = func(context.Context) int64 { return 4 }
	if _, e = s.reserve(ctx, a, b, in, false, old); e == nil {
		t.Fatal("physical")
	}
	s.Available = func(context.Context) int64 { return 1000 }
	ch := make(chan error, 10)
	for range 10 {
		go func() { _, e := s.reserve(ctx, a, b, in, false, old); ch <- e }()
	}
	ok := 0
	for range 10 {
		if <-ch == nil {
			ok++
		}
	}
	if ok != 1 {
		t.Fatal("concurrent credits", ok)
	}
	var used, held int64
	must(p.QueryRow(ctx, "SELECT used_bytes,reserved_bytes FROM workspaces").Scan(&used, &held))
	if held != 0 || used != 9 {
		t.Fatal("credit", used, held)
	}
	_, e = p.Exec(ctx, "UPDATE upload_reservations SET expires_at=now()-interval '5 minutes' WHERE status='active'")
	must(e)
	must(s.Sweep(ctx))
	_, e = p.Exec(ctx, "UPDATE buckets SET quota_bytes=10,synced_used_bytes=9,last_sync_started_at=now()")
	must(e)
	_, e = p.Exec(ctx, "UPDATE workspaces SET used_bytes=9")
	must(e)
	in.SizeBytes = 3
	r, e := s.reserve(ctx, a, b, in, false, old)
	must(e)
	if r.Credit != 5 {
		t.Fatal("shrink credit")
	}
	_, e = p.Exec(ctx, "UPDATE upload_reservations SET status='finalizing' WHERE id=$1", r.ID)
	must(e)
	must(s.settle(ctx, a, b, r, "committed", []byte("{}")))
	must(p.QueryRow(ctx, "SELECT used_bytes,reserved_bytes FROM workspaces").Scan(&used, &held))
	if used != 9 || held != 0 {
		t.Fatal("negative delta was applied before scan")
	}
	must(bs.Sync(ctx, a))
	must(p.QueryRow(ctx, "SELECT used_bytes FROM workspaces").Scan(&used))
	if used != 8<<20+7 {
		t.Fatal("scan convergence", used)
	}
}
