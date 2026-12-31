package buckets

import (
	"context"
	"github.com/google/uuid"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
	"zeno.local/api/internal/queries"
	"zeno.local/api/internal/storage"
	"zeno.local/api/internal/testdb"
	"zeno.local/api/internal/worker"
)

type broken struct{ Driver }

func (b broken) Scan(context.Context, string) (int64, int64, error) { return 0, 0, offline }
func (b broken) Lifecycle(context.Context, string) error            { return offline }
func TestLifecycle(t *testing.T) {
	ctx := t.Context()
	ep := os.Getenv("TEST_RUSTFS_URL")
	if ep == "" {
		t.Skip("requires RustFS")
	}
	p := testdb.Open(t)
	var id uuid.UUID
	if e := p.QueryRow(ctx, "SELECT id FROM users").Scan(&id); e != nil {
		t.Fatal(e)
	}
	a, e := queries.New(p).Personal(ctx, id)
	if e != nil {
		t.Fatal(e)
	}
	cred := storage.Identity{ID: "zenotest", Secret: os.Getenv("TEST_RUSTFS_SECRET")}
	d := storage.NewS3(ep, ep, "us-east-1", cred)
	q := worker.New(p)
	free := 100
	invalidated := 0
	s := &Service{Pool: p, Driver: d, Admin: storage.NewAdmin(ep, "us-east-1", cred), Origin: "http://localhost:3000", Queue: q, Free: func(context.Context) int { return free }, Invalidate: func(context.Context, string) error { invalidated++; return nil }}
	q.Handlers["bucket_cleanup"] = Cleanup{s}
	must := func(e error) {
		t.Helper()
		if e != nil {
			t.Fatal(e)
		}
	}
	for _, n := range []string{"a", "bad--name", "abc*", "abc/", "Bad"} {
		if valid(a, Input{DisplayName: n, QuotaBytes: 10}) {
			t.Fatal(n)
		}
	}
	if _, e = origins([]string{"*"}, false); e == nil {
		t.Fatal("wildcard")
	}
	if _, e = origins([]string{"https://app/path"}, false); e == nil {
		t.Fatal("path")
	}
	free = 14
	if s.Check(ctx, true) == nil || s.Check(ctx, false) != nil {
		t.Fatal("15%")
	}
	free = 7
	if s.Check(ctx, false) == nil {
		t.Fatal("8%")
	}
	free = 100
	s.Driver = broken{d}
	v := Input{DisplayName: "retry", QuotaBytes: 2 << 20}
	if _, e = s.Create(ctx, a, v); e == nil {
		t.Fatal("incomplete")
	}
	if _, e = s.Create(ctx, a, v); e == nil {
		t.Fatal("name reused")
	}
	j, e := q.Claim(ctx)
	must(e)
	must(q.Dispatch(ctx, j))
	s.Driver = d
	b, e := s.Create(ctx, a, v)
	must(e)
	if b.Public || !b.Block || b.Synced == nil {
		t.Fatal("private")
	}
	if _, e = s.Overview(ctx, a); e != nil {
		t.Fatal(e)
	}
	other := a
	other.WorkspaceID = uuid.New()
	if _, e = s.Find(ctx, other, b.ID); e == nil {
		t.Fatal("cross-tenant")
	}
	if e = s.settings(ctx, a, b, Input{UploadCorsOrigins: []string{"https://app.test"}, CdnCorsOrigins: []string{"*"}}); e != nil {
		t.Fatal(e)
	}
	public := true
	must(s.public(ctx, a, b, &public))
	public = false
	must(s.public(ctx, a, b, &public))
	if invalidated != 3 {
		t.Fatal("cache")
	}
	put, e := d.Put(ctx, b.Physical, "file", 3, time.Minute)
	must(e)
	req, _ := http.NewRequest("PUT", put.URL, strings.NewReader("abc"))
	res, e := http.DefaultClient.Do(req)
	if e != nil {
		t.Fatal("put")
	}
	res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatal(res.StatusCode)
	}
	must(s.Sync(ctx, a))
	b, e = s.Find(ctx, a, b.ID)
	must(e)
	if b.Count != 1 || b.Used != 3 {
		t.Fatal("snapshot")
	}
	s.Driver = broken{d}
	if s.Sync(ctx, a) == nil {
		t.Fatal("broken sync")
	}
	after, e := s.Find(ctx, a, b.ID)
	must(e)
	if !after.Synced.Equal(*b.Synced) || after.Used != 3 {
		t.Fatal("lost baseline")
	}
	s.Driver = d
	if s.resize(ctx, a, b, 2) == nil {
		t.Fatal("below usage")
	}
	if s.erase(ctx, a, b, Input{}, true) == nil {
		t.Fatal("not empty")
	}
	free = 5
	must(s.erase(ctx, a, b, Input{ConfirmName: b.Physical}, false))
	must(s.erase(ctx, a, b, Input{}, true))
	if ok, e := d.Absent(ctx, b.Physical); !ok || e != nil {
		t.Fatal("still present")
	}
	free = 100
	ch := make(chan error, 2)
	for _, n := range []string{"first", "second"} {
		go func() { _, e := s.Create(ctx, a, Input{DisplayName: n, QuotaBytes: 60 << 30}); ch <- e }()
	}
	if (<-ch == nil) == (<-ch == nil) {
		t.Fatal("budget concurrency")
	}
}
