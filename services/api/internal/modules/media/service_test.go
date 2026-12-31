package media

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"net/http"
	"net/netip"
	"os"
	"strings"
	"testing"
	"time"
	"zeno.local/api/internal/modules/buckets"
	"zeno.local/api/internal/modules/objects"
	"zeno.local/api/internal/platform/crypto"
	"zeno.local/api/internal/queries"
	"zeno.local/api/internal/storage"
	"zeno.local/api/internal/testdb"
	"zeno.local/api/internal/worker"
)

type dns struct{ answers []netip.Addr }

func (d *dns) LookupNetIP(context.Context, string, string) ([]netip.Addr, error) {
	return d.answers, nil
}
func TestSign(t *testing.T) {
	if signature("fixture-only", "s:1900000000:e30:demo:ảnh/đẹp 1.png") != "sqYjahjtlUlw6hQp8ElaVfQ6-SbB25chfsmcfKHJdks" {
		t.Fatal("image")
	}
	if signature("fixture-only", "vs:1900000000:00000000-0000-4000-8000-000000000001") != "iawJvKIiLf4tMBWuaQW0wjpFJdhMpwfqamy77zNtwRI" {
		t.Fatal("video")
	}
	if webhookSignature([]byte("fixture-only"), "1900000000", []byte(`{"ok":true}`)) != "sha256=580fe2e841dff672f98424bbc3efb2491bf00efb7986c0ab2f51ced1a8124b5a" {
		t.Fatal("webhook")
	}
	d := &dns{[]netip.Addr{netip.MustParseAddr("8.8.8.8")}}
	if addr, e := endpoint(t.Context(), d, "site.example:443"); e != nil || addr != "8.8.8.8:443" {
		t.Fatal("dial")
	}
	for _, ip := range []string{"::1", "::ffff:10.0.0.1", "169.254.169.254", "fe80::1", "100.64.0.1", "192.168.1.1", "127.0.0.1", "2001:db8::1"} {
		d.answers = []netip.Addr{netip.MustParseAddr(ip)}
		if _, e := endpoint(t.Context(), d, "site.example:443"); e == nil {
			t.Fatal("rebind", ip)
		}
	}
	if validWebhook("http://example.org") || validWebhook("https://127.0.0.1") || webhookClient(d).CheckRedirect(nil, nil) != http.ErrUseLastResponse {
		t.Fatal("outbound")
	}
}
func TestMedia(t *testing.T) {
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
	bs := &buckets.Service{Pool: p, Queue: worker.New(p), Admin: admin, Driver: d, Endpoint: ep, AdminEndpoint: ep, Region: "us-east-1", Origin: "http://localhost:3000", CDN: "https://cdn.test", Free: func(context.Context) int { return 100 }}
	o := &objects.Service{B: bs, IAMKey: []byte(uuid.NewString()), Available: func(context.Context) int64 { return 1 << 40 }}
	must(admin.Provision(ctx, storage.WorkspaceIdentity(o.IAMKey, iam, a.BucketPrefix)))
	b, e := bs.Create(ctx, a, buckets.Input{DisplayName: "media", QuotaBytes: 30 << 20})
	must(e)
	key, e := crypto.Load(base64.StdEncoding.EncodeToString([]byte(random(16))))
	must(e)
	s := &Service{B: bs, Objects: o, Root: d, Master: key, Derived: "derived-" + random(5), CDNKey: "fixture-only"}
	must(d.Create(ctx, s.Derived))
	creds, e := s.createKey(ctx, a, Key{Name: "test", Bucket: &b.ID})
	must(e)
	auth := "Bearer " + creds["apiKey"].(string)
	_, k, e := s.authenticate(ctx, auth, "upload")
	must(e)
	list, e := s.listKeys(ctx, a)
	must(e)
	raw, _ := json.Marshal(list)
	if strings.Contains(string(raw), creds["apiKey"].(string)) || strings.Contains(string(raw), creds["webhookSecret"].(string)) {
		t.Fatal("leak")
	}
	rotated, e := s.alterKey(ctx, a, k.ID, true)
	must(e)
	if rotated["webhookSecret"] == creds["webhookSecret"] {
		t.Fatal("rotate")
	}
	other := uuid.New()
	if _, e = s.init(ctx, a, k, Upload{BucketID: other}); e == nil {
		t.Fatal("scope")
	}
	data := []byte{0, 0, 0, 20, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm', 0, 0, 0, 0, 'i', 's', 'o', 'm'}
	yes := true
	v, e := s.init(ctx, a, k, Upload{BucketID: b.ID, Key: "fixture.mp4", ContentType: "video/mp4", DeclaredSize: int64(len(data)), TranscodeVideo: &yes, WebhookURL: "https://site.example/hook"})
	must(e)
	asset := v["assetId"].(uuid.UUID)
	req, _ := http.NewRequest("PUT", v["uploadSession"].(gin.H)["uploadUrl"].(string), bytes.NewReader(data))
	res, e := http.DefaultClient.Do(req)
	if e != nil {
		t.Fatal("transport")
	}
	res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatal("put", res.StatusCode)
	}
	out, e := s.complete(ctx, a, k, asset, Upload{})
	must(e)
	jid := out["jobId"].(uuid.UUID)
	retry, e := s.complete(ctx, a, k, asset, Upload{})
	must(e)
	if retry["jobId"] != jid {
		t.Fatal("repeat")
	}
	fake := k
	fake.ID = uuid.New()
	if _, e = s.get(ctx, a, fake, asset); e == nil {
		t.Fatal("key crossover")
	}
	_, e = p.Exec(ctx, "UPDATE media_jobs SET status='processing',attempts=2,locked_until=now()+interval '90 seconds',locked_by='worker'")
	must(e)
	result := Result{Status: "completed", Attempt: 1, DerivedBytes: 8, HlsRenditions: json.RawMessage(`[{"height":360}]`)}
	if _, e = s.callback(ctx, jid, result); e == nil {
		t.Fatal("stale")
	}
	master := "#EXTM3U\n"
	signed, e := d.Put(ctx, s.Derived, base(a, b, asset)+"hls/master.m3u8", int64(len(master)), time.Minute)
	must(e)
	req, _ = http.NewRequest("PUT", signed.URL, strings.NewReader(master))
	res, e = http.DefaultClient.Do(req)
	if e != nil {
		t.Fatal("master upload")
	}
	res.Body.Close()
	result.Attempt = 2
	_, e = s.callback(ctx, jid, result)
	must(e)
	_, e = s.callback(ctx, jid, result)
	must(e)
	var n, used int64
	must(p.QueryRow(ctx, "SELECT count(*) FROM outbox_jobs WHERE topic='media_webhook'").Scan(&n))
	must(p.QueryRow(ctx, "SELECT used_bytes FROM workspaces").Scan(&used))
	if n != 1 || used != 28 {
		t.Fatal(n, used)
	}
	_, e = s.sign(ctx, a, k, SignInput{AssetID: asset})
	must(e)
	_, e = s.alterKey(ctx, a, k.ID, false)
	must(e)
	if _, _, e = s.authenticate(ctx, auth, "read_jobs"); e == nil {
		t.Fatal("revoked")
	}
}
