package media

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"net/url"
	"slices"
	"strings"
	"time"
	"zeno.local/api/internal/modules/objects"
)

type Ops struct {
	W   *int   `json:"w,omitempty"`
	H   *int   `json:"h,omitempty"`
	Fit string `json:"fit,omitempty"`
	Q   *int   `json:"q,omitempty"`
	F   string `json:"f,omitempty"`
}
type SignInput struct {
	Type              string
	BucketID, AssetID uuid.UUID
	Key               string
	Ops               Ops
	ExpiresInSec      int
}

func signature(secret, msg string) string {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte(msg))
	return base64.RawURLEncoding.EncodeToString(m.Sum(nil))
}
func (s *Service) sign(ctx context.Context, a Actor, k Key, in SignInput) (gin.H, error) {
	ttl := in.ExpiresInSec
	if ttl == 0 {
		ttl = 3600
	}
	if ttl < 60 || ttl > 604800 {
		return nil, invalid
	}
	exp := time.Now().Unix() + int64(ttl)
	base := strings.TrimSuffix(s.B.CDN, "/")
	var link string
	if in.AssetID != uuid.Nil {
		asset, e := s.get(ctx, a, k, in.AssetID)
		if e != nil {
			return nil, e
		}
		if asset["hlsStatus"] != "ready" {
			return nil, conflict
		}
		sig := signature(s.CDNKey, fmt.Sprintf("vs:%d:%s", exp, in.AssetID))
		link = fmt.Sprintf("%s/vs/%s/%d/%s/hls/master.m3u8", base, sig, exp, in.AssetID)
	} else {
		if k.Bucket != nil && *k.Bucket != in.BucketID {
			return nil, forbidden
		}
		if !objects.ValidKey(in.Key) || in.Type != "" && in.Type != "image" {
			return nil, invalid
		}
		b, e := s.B.Find(ctx, a, in.BucketID)
		if e != nil {
			return nil, e
		}
		o := in.Ops
		for _, dim := range []*int{o.W, o.H} {
			if dim != nil && (*dim < 1 || *dim > 4096) {
				return nil, invalid
			}
		}
		if o.Q != nil && (*o.Q < 1 || *o.Q > 95) || !slices.Contains([]string{"", "cover", "contain", "inside"}, o.Fit) || !slices.Contains([]string{"", "webp", "avif", "jpeg", "png", "orig"}, o.F) {
			return nil, invalid
		}
		raw, _ := json.Marshal(o)
		ops := base64.RawURLEncoding.EncodeToString(raw)
		sig := signature(s.CDNKey, fmt.Sprintf("s:%d:%s:%s:%s", exp, ops, b.Physical, in.Key))
		parts := strings.Split(in.Key, "/")
		for i, p := range parts {
			parts[i] = strings.ReplaceAll(url.QueryEscape(p), "+", "%20")
		}
		link = fmt.Sprintf("%s/s/%s/%d/%s/%s/%s", base, sig, exp, ops, b.Physical, strings.Join(parts, "/"))
	}
	return gin.H{"url": link, "expiresAt": time.Unix(exp, 0).UTC(), "expiresInSec": ttl}, nil
}
