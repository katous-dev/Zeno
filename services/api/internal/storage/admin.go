package storage

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/aws/signer/v4"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type Admin struct {
	endpoint, region string
	cred             aws.Credentials
	client           *http.Client
}

func NewAdmin(endpoint, region string, auth Identity) *Admin {
	return &Admin{strings.TrimRight(endpoint, "/"), region, aws.Credentials{AccessKeyID: auth.ID, SecretAccessKey: auth.Secret}, &http.Client{Timeout: 8 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
}
func (a *Admin) call(ctx context.Context, method, path string, q url.Values, input, output any) error {
	var data []byte
	var err error
	if input != nil {
		data, err = json.Marshal(input)
		if err != nil {
			return Invalid
		}
	}
	target := a.endpoint + "/rustfs/admin/v3/" + path
	if len(q) > 0 {
		target += "?" + q.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, method, target, bytes.NewReader(data))
	if err != nil {
		return Invalid
	}
	hash := fmt.Sprintf("%x", sha256.Sum256(data))
	req.Header.Set("X-Amz-Content-Sha256", hash)
	if input != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if err = v4.NewSigner().SignHTTP(ctx, a.cred, req, hash, "s3", a.region, time.Now().UTC()); err != nil {
		return Unavailable
	}
	res, err := a.client.Do(req)
	if err != nil {
		return Unavailable
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case 401, 403:
		return Denied
	case 404:
		return Missing
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		if path == "delete-service-account" {
			body, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
			if strings.Contains(strings.ToLower(string(body)), "service account not exist") {
				return Missing
			}
		}
		return Unavailable
	}
	if output != nil && json.NewDecoder(io.LimitReader(res.Body, 8<<20)).Decode(output) != nil {
		return Unavailable
	}
	return nil
}
func (a *Admin) Healthy(ctx context.Context) error {
	var reply struct{ Info struct{ Mode string } }
	if err := a.call(ctx, "GET", "info", nil, nil, &reply); err != nil {
		return err
	}
	if reply.Info.Mode != "online" {
		return Unavailable
	}
	return nil
}
func (a *Admin) policy(ctx context.Context, i Identity, deny bool) error {
	doc, e := Tenant(i.Prefix, deny)
	if e != nil {
		return e
	}
	name := "zeno-" + i.Prefix + "policy"
	if e = a.call(ctx, "PUT", "add-canned-policy", url.Values{"name": {name}}, doc, nil); e != nil {
		return e
	}
	return a.call(ctx, "PUT", "set-user-or-group-policy", url.Values{"policyName": {name}, "userOrGroup": {i.ID}, "isGroup": {"false"}}, nil, nil)
}
func (a *Admin) Issue(ctx context.Context, parent, child Identity, bucket, scope string, expiry *time.Time) error {
	p, e := Scope(parent.Prefix, bucket, scope)
	if e != nil {
		return e
	}
	raw, e := json.Marshal(p)
	if e != nil {
		return Invalid
	}
	body := map[string]string{"targetUser": parent.ID, "accessKey": child.ID, "secretKey": child.Secret, "name": "sa-" + child.ID[:min(28, len(child.ID))], "policy": string(raw)}
	if expiry != nil {
		body["expiration"] = expiry.UTC().Format(time.RFC3339)
	}
	return a.call(ctx, "PUT", "add-service-account", nil, body, nil)
}
