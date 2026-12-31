package accesskeys

import (
	"context"
	"encoding/json"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"os"
	"strings"
	"testing"
	"zeno.local/api/internal/modules/buckets"
	"zeno.local/api/internal/queries"
	"zeno.local/api/internal/storage"
	"zeno.local/api/internal/testdb"
	"zeno.local/api/internal/worker"
)

func TestKeys(t *testing.T) {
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
	var i storage.Identity
	i.Secret = random(16)
	must(p.QueryRow(ctx, "UPDATE workspaces SET iam_provisioned_at=now() RETURNING personal_user_id,rustfs_iam_user,storage_prefix").Scan(&id, &i.ID, &i.Prefix))
	a, e := queries.New(p).Personal(ctx, id)
	must(e)
	root := storage.Identity{ID: "zenotest", Secret: os.Getenv("TEST_RUSTFS_SECRET")}
	admin := storage.NewAdmin(ep, "us-east-1", root)
	must(admin.Provision(ctx, i))
	d := storage.NewS3(ep, ep, "us-east-1", root)
	bs := &buckets.Service{Pool: p, Queue: worker.New(p), Admin: admin, Driver: d, Endpoint: ep, AdminEndpoint: ep, Region: "us-east-1", Origin: "http://localhost:3000", Free: func(context.Context) int { return 100 }}
	s := &Service{B: bs}
	bs.Queue.Handlers["key_revoke"] = s
	b, e := bs.Create(ctx, a, buckets.Input{DisplayName: "sdk", QuotaBytes: 30 << 20})
	must(e)
	other := uuid.New()
	if _, e = s.Create(ctx, a, Input{Name: "bad", BucketID: &other}, ""); e == nil {
		t.Fatal("outside workspace")
	}
	_, e = p.Exec(ctx, "UPDATE plans SET max_access_keys=1")
	must(e)
	in := Input{Name: "Test", BucketID: &b.ID}
	type result struct {
		v gin.H
		e error
	}
	ch := make(chan result, 2)
	for range 2 {
		go func() { v, e := s.Create(ctx, a, in, "once"); ch <- result{v, e} }()
	}
	x, y := <-ch, <-ch
	if x.e != nil {
		x, y = y, x
	}
	must(x.e)
	if y.e == nil {
		t.Fatal("duplicate")
	}
	if _, e = s.Create(ctx, a, in, "once"); e == nil {
		t.Fatal("replayed")
	}
	if _, e = s.Create(ctx, a, in, "different"); e == nil {
		t.Fatal("limit")
	}
	key := x.v["key"].(gin.H)
	secret := x.v["secretAccessKey"].(string)
	list, e := s.List(ctx, a)
	must(e)
	body, _ := json.Marshal(list)
	if strings.Contains(string(body), secret) || strings.Contains(string(body), "secretAccessKey") {
		t.Fatal("leak")
	}
	sdk := storage.NewS3(ep, ep, "us-east-1", storage.Identity{ID: key["accessKeyId"].(string), Secret: secret})
	must(sdk.Folder(ctx, b.Physical, "ok/"))
	must(sdk.DeleteKeys(ctx, b.Physical, []string{"ok/"}))
	upload, e := sdk.Init(ctx, b.Physical, "video", "video/mp4")
	must(e)
	must(sdk.Abort(ctx, b.Physical, "video", upload))
	must(s.Revoke(ctx, a.WorkspaceID, key["id"].(uuid.UUID)))
	if e = sdk.Folder(ctx, b.Physical, "bad/"); e == nil {
		t.Fatal("revoked key works")
	}
	v, e := s.Create(ctx, a, in, "new")
	must(e)
	_, e = p.Exec(ctx, "UPDATE access_keys SET expires_at=now()-interval '1 minute' WHERE id=$1", v["key"].(gin.H)["id"])
	must(e)
	must(s.Sweep(ctx))
	var n int
	must(p.QueryRow(ctx, "SELECT count(*) FROM access_keys WHERE revoked_at IS NULL").Scan(&n))
	if n != 0 {
		t.Fatal("expiry")
	}
	_, e = p.Exec(ctx, "UPDATE access_keys SET status='pending',created_at=now()-interval '6 minutes',revoked_at=NULL WHERE id=$1", v["key"].(gin.H)["id"])
	must(e)
	must(s.Sweep(ctx))
}
