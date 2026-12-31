package admin

import (
	"context"
	"errors"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
	transport "zeno.local/api/internal/http"
	"zeno.local/api/internal/modules/auditlogs"
	"zeno.local/api/internal/modules/buckets"
	ws "zeno.local/api/internal/modules/workspaces"
	"zeno.local/api/internal/queries"
	"zeno.local/api/internal/storage"
	"zeno.local/api/internal/testdb"
	"zeno.local/api/internal/worker"
)

type offline struct{ storage.StorageIAMAdminDriver }

func (offline) Suspend(context.Context, storage.Identity, []string) error { return storage.Unavailable }
func TestSuspend(t *testing.T) {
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
	var actor, target uuid.UUID
	must(p.QueryRow(ctx, "SELECT id FROM users WHERE role='super_admin'").Scan(&actor))
	must(pgx.BeginFunc(ctx, p, func(tx pgx.Tx) error {
		var e error
		target, e = ws.Register(ctx, tx, ws.Input{Email: "user@example.org", Name: "User", Hash: "fake"})
		return e
	}))
	_, e := p.Exec(ctx, "UPDATE users SET status='active' WHERE id=$1", target)
	must(e)
	var iam string
	must(p.QueryRow(ctx, "UPDATE workspaces SET infra_sync_status='synced',iam_provisioned_at=now() WHERE personal_user_id=$1 RETURNING rustfs_iam_user", target).Scan(&iam))
	a, e := queries.New(p).Personal(ctx, target)
	must(e)
	root := storage.Identity{ID: "zenotest", Secret: os.Getenv("TEST_RUSTFS_SECRET")}
	admin := storage.NewAdmin(ep, "us-east-1", root)
	d := storage.NewS3(ep, ep, "us-east-1", root)
	bs := &buckets.Service{Pool: p, Queue: worker.New(p), Admin: admin, Driver: d, Endpoint: ep, AdminEndpoint: ep, Region: "us-east-1", Origin: "http://localhost:3000", Free: func(context.Context) int { return 100 }, Invalidate: func(context.Context, string) error { return nil }}
	s := &Service{B: bs, IAMKey: []byte(uuid.NewString()), Redis: func(context.Context) bool { return false }}
	bs.Queue.Handlers["tenant_access"] = s
	i := storage.WorkspaceIdentity(s.IAMKey, iam, a.BucketPrefix)
	must(admin.Provision(ctx, i))
	b, e := bs.Create(ctx, a, buckets.Input{DisplayName: "suspend", QuotaBytes: 30 << 20})
	must(e)
	must(d.Access(ctx, b.Physical, true))
	_, e = p.Exec(ctx, "UPDATE buckets SET public_access_block=false,is_public_read=true")
	must(e)
	u := storage.NewS3(ep, ep, "us-east-1", i)
	signed, e := u.Put(ctx, b.Physical, "test", 3, time.Minute)
	must(e)
	put := func(want int) {
		t.Helper()
		req, _ := http.NewRequest("PUT", signed.URL, strings.NewReader("abc"))
		res, e := http.DefaultClient.Do(req)
		if e != nil {
			t.Fatal("put transport")
		}
		res.Body.Close()
		if res.StatusCode != want {
			t.Fatal(want, res.StatusCode)
		}
	}
	put(200)
	if s.change(ctx, actor, actor, true) == nil {
		t.Fatal("self lockout")
	}
	_, e = p.Exec(ctx, "INSERT INTO auth_sessions(id,user_id,current_token_hash,expires_at) VALUES(gen_random_uuid(),$1,'fake',now()+interval '1 day')", target)
	must(e)
	bs.Admin = offline{admin}
	e = s.change(ctx, actor, target, true)
	var f transport.Fault
	if !errors.As(e, &f) || f.Status != 503 {
		t.Fatal("expected pending", e)
	}
	var ok bool
	must(p.QueryRow(ctx, `SELECT u.status='suspended' AND w.status='suspended' AND w.infra_sync_status='pending' AND s.revoked_at IS NOT NULL FROM users u JOIN workspaces w ON w.personal_user_id=u.id JOIN auth_sessions s ON s.user_id=u.id WHERE u.id=$1`, target).Scan(&ok))
	if !ok {
		t.Fatal("rolled back")
	}
	bs.Admin = admin
	j, e := bs.Queue.Claim(ctx)
	must(e)
	must(bs.Queue.Dispatch(ctx, j))
	put(403)
	res, e := http.Get(ep + "/" + b.Physical + "/test")
	if e != nil {
		t.Fatal(e)
	}
	res.Body.Close()
	if res.StatusCode != 403 {
		t.Fatal("public", res.StatusCode)
	}
	bs.ScanUsage(ctx, func() { t.Fatal("suspended scan failed") })
	must(p.QueryRow(ctx, "SELECT synced_used_bytes>0 FROM buckets WHERE id=$1", b.ID).Scan(&ok))
	if !ok {
		t.Fatal("suspended usage not reconciled")
	}
	put(403)
	must(s.change(ctx, actor, target, false))
	put(403)
	if current, e := s.Current(ctx, j); e != nil || current {
		t.Fatal("stale")
	}
	page, e := s.list(ctx, 1, "", "")
	must(e)
	_, e = s.list(ctx, 1, page["nextCursor"].(string), "")
	must(e)
	_, e = s.one(ctx, target)
	must(e)
	_, e = s.system(ctx)
	must(e)
	_, e = auditlogs.List(ctx, p, 10, "", "", target.String())
	must(e)
	must(s.quota(ctx, actor, target, QuotaInput{CustomStorageBytes: []byte("10485760"), AutoRebalance: true}))
	var cap int64
	must(p.QueryRow(ctx, "SELECT quota_bytes FROM buckets WHERE id=$1", b.ID).Scan(&cap))
	if cap != 10485760 {
		t.Fatal(cap)
	}
}
