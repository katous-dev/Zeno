package media

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/google/uuid"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
	"zeno.local/api/internal/worker"
)

func validWebhook(raw string) bool {
	u, e := url.Parse(raw)
	if e != nil || len(raw) > 2048 || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.Fragment != "" || u.Port() != "" && u.Port() != "443" {
		return false
	}
	if a, e := netip.ParseAddr(u.Hostname()); e == nil {
		return publicIP(a)
	}
	return !strings.EqualFold(strings.TrimSuffix(u.Hostname(), "."), "localhost")
}
func publicIP(a netip.Addr) bool {
	a = a.Unmap()
	if !a.IsGlobalUnicast() || a.IsPrivate() || a.IsLoopback() || a.Zone() != "" {
		return false
	}
	if a.Is6() && !netip.MustParsePrefix("2000::/3").Contains(a) {
		return false
	}
	for _, s := range []string{"0.0.0.0/8", "100.64.0.0/10", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4", "2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20"} {
		if netip.MustParsePrefix(s).Contains(a) {
			return false
		}
	}
	return true
}

type resolver interface {
	LookupNetIP(context.Context, string, string) ([]netip.Addr, error)
}

func endpoint(ctx context.Context, r resolver, addr string) (string, error) {
	h, p, e := net.SplitHostPort(addr)
	if e != nil || p != "443" {
		return "", worker.Permanent
	}
	ips, e := r.LookupNetIP(ctx, "ip", h)
	if e != nil || len(ips) == 0 {
		return "", offline
	}
	for _, ip := range ips {
		if !publicIP(ip) {
			return "", worker.Permanent
		}
	}
	return net.JoinHostPort(ips[0].String(), p), nil
}
func webhookClient(r resolver) *http.Client {
	return &http.Client{Timeout: 8 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }, Transport: &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
		target, e := endpoint(ctx, r, addr)
		if e != nil {
			return nil, e
		}
		return (&net.Dialer{Timeout: 4 * time.Second}).DialContext(ctx, network, target)
	}}}
}
func webhookSignature(key []byte, ts string, data []byte) string {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(ts + "."))
	m.Write(data)
	return "sha256=" + hex.EncodeToString(m.Sum(nil))
}

type Delivery struct{ S *Service }

func (d Delivery) Current(ctx context.Context, j worker.Job) (bool, error) {
	var v bool
	e := d.S.B.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT FROM media_jobs j JOIN media_assets a ON a.id=j.asset_id JOIN media_api_keys k ON k.id=a.media_api_key_id JOIN workspaces w ON w.id=j.workspace_id WHERE j.id=$1 AND j.workspace_id=$2 AND j.attempts=$3 AND k.status='active' AND w.status='active' AND a.deleted_at IS NULL AND a.superseded_at IS NULL)`, j.AggregateID, j.WorkspaceID, j.Generation).Scan(&v)
	return v, e
}
func (d Delivery) Check(ctx context.Context, j worker.Job) (bool, error) {
	var done bool
	e := d.S.B.Pool.QueryRow(ctx, "SELECT EXISTS(SELECT FROM audit_logs WHERE action='webhook_delivered' AND resource_id=$1)", j.ID.String()).Scan(&done)
	return done, e
}
func (d Delivery) Apply(ctx context.Context, j worker.Job) error {
	var target, encrypted, key, status string
	var asset, bucket uuid.UUID
	e := d.S.B.Pool.QueryRow(ctx, `SELECT a.webhook_url,k.webhook_secret_encrypted,a.object_key,a.hls_status,a.id,a.bucket_id FROM media_jobs j JOIN media_assets a ON a.id=j.asset_id JOIN media_api_keys k ON k.id=a.media_api_key_id WHERE j.id=$1 AND j.workspace_id=$2 AND k.status='active' AND a.deleted_at IS NULL AND a.superseded_at IS NULL`, j.AggregateID, j.WorkspaceID).Scan(&target, &encrypted, &key, &status, &asset, &bucket)
	if e != nil {
		return e
	}
	if !validWebhook(target) {
		return worker.Permanent
	}
	secret, e := d.S.Master.Open(encrypted)
	if e != nil {
		return worker.Permanent
	}
	defer clear(secret)
	event := "media.video." + status
	body, _ := json.Marshal(map[string]any{"event": event, "assetId": asset, "jobId": j.AggregateID, "bucketId": bucket, "objectKey": key, "hlsStatus": status})
	req, e := http.NewRequestWithContext(ctx, "POST", target, bytes.NewReader(body))
	if e != nil {
		return worker.Permanent
	}
	ts := strconv.FormatInt(time.Now().Unix(), 10)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Zeno-Event", event)
	req.Header.Set("X-Zeno-Timestamp", ts)
	req.Header.Set("X-Zeno-Delivery-Id", j.ID.String())
	req.Header.Set("X-Zeno-Signature", webhookSignature(secret, ts, body))
	res, e := webhookClient(net.DefaultResolver).Do(req)
	if errors.Is(e, worker.Permanent) {
		return worker.Permanent
	}
	if e != nil {
		return offline
	}
	defer res.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
	if res.StatusCode >= 500 || res.StatusCode == 429 {
		return offline
	}
	if res.StatusCode/100 != 2 {
		return worker.Permanent
	}
	id, e := uuid.NewV7()
	if e != nil {
		return e
	}
	_, e = d.S.B.Pool.Exec(ctx, "INSERT INTO audit_logs(id,workspace_id,action,resource_type,resource_id) VALUES($1,$2,'webhook_delivered','outbox',$3)", id, j.WorkspaceID, j.ID.String())
	return e
}
