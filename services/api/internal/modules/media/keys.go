package media

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"slices"
	"strings"
	"time"
	"zeno.local/api/internal/modules/buckets"
	"zeno.local/api/internal/modules/objects"
	"zeno.local/api/internal/platform/crypto"
	"zeno.local/api/internal/queries"
	"zeno.local/api/internal/storage"
)

type Service struct {
	B                *buckets.Service
	Objects          *objects.Service
	Root             *storage.S3
	Master           crypto.Master
	CDNKey, Internal string
	Derived          string
}
type Actor = buckets.Actor
type Key struct {
	ID      uuid.UUID  `json:"id"`
	User    uuid.UUID  `json:"userId"`
	Bucket  *uuid.UUID `json:"bucketId"`
	Name    string     `json:"name"`
	Prefix  string     `json:"keyPrefix"`
	Scopes  []string   `json:"scopes"`
	Status  string     `json:"status"`
	Last    *time.Time `json:"lastUsedAt"`
	Created time.Time  `json:"createdAt"`
}

var invalid = buckets.Fault(400, "VALIDATION_ERROR", "Validation failed")
var forbidden = buckets.Fault(403, "FORBIDDEN", "Access denied")
var missing = buckets.Fault(404, "NOT_FOUND", "Media not found")
var conflict = buckets.Fault(409, "CONFLICT", "Media state changed")
var offline = buckets.Fault(503, "STORAGE_UNAVAILABLE", "Storage unavailable")

func random(n int) string { b := make([]byte, n); rand.Read(b); return hex.EncodeToString(b) }
func (s *Service) createKey(ctx context.Context, a Actor, k Key) (gin.H, error) {
	k.Name = strings.TrimSpace(k.Name)
	if k.Scopes == nil {
		k.Scopes = []string{"upload", "sign_url", "read_jobs"}
	}
	if len(k.Scopes) == 0 || len(k.Scopes) > 3 || len([]rune(k.Name)) > 100 || k.Name == "" {
		return nil, invalid
	}
	for _, v := range k.Scopes {
		if v != "upload" && v != "sign_url" && v != "read_jobs" {
			return nil, invalid
		}
	}
	if k.Bucket != nil {
		if _, e := s.B.Find(ctx, a, *k.Bucket); e != nil {
			return nil, forbidden
		}
	}
	raw := "zeno_mk_" + random(24)
	digest := sha256.Sum256([]byte(raw))
	secret := random(32)
	sealed, e := s.Master.Seal([]byte(secret))
	if e != nil {
		return nil, e
	}
	k.ID, e = uuid.NewV7()
	if e != nil {
		return nil, e
	}
	k.Prefix = raw[:16]
	k.User = a.UserID
	k.Status = "active"
	k.Last = nil
	e = s.B.Pool.QueryRow(ctx, `INSERT INTO media_api_keys(id,workspace_id,bucket_id,name,key_prefix,key_hash,webhook_secret_encrypted,scopes,created_by_user_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING created_at`, k.ID, a.WorkspaceID, k.Bucket, k.Name, k.Prefix, digest[:], sealed, k.Scopes, a.UserID).Scan(&k.Created)
	return gin.H{"key": k, "apiKey": raw, "webhookSecret": secret}, e
}
func (s *Service) listKeys(ctx context.Context, a Actor) ([]Key, error) {
	rows, e := s.B.Pool.Query(ctx, `SELECT id,bucket_id,name,key_prefix,scopes,status,last_used_at,created_at FROM media_api_keys WHERE workspace_id=$1 ORDER BY created_at DESC,id DESC`, a.WorkspaceID)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	data := []Key{}
	for rows.Next() {
		k := Key{User: a.UserID}
		if e = rows.Scan(&k.ID, &k.Bucket, &k.Name, &k.Prefix, &k.Scopes, &k.Status, &k.Last, &k.Created); e != nil {
			return nil, e
		}
		data = append(data, k)
	}
	return data, rows.Err()
}
func (s *Service) alterKey(ctx context.Context, a Actor, id uuid.UUID, rotate bool) (gin.H, error) {
	raw := random(32)
	sealed, e := s.Master.Seal([]byte(raw))
	if e != nil {
		return nil, e
	}
	tag, e := s.B.Pool.Exec(ctx, `UPDATE media_api_keys SET webhook_secret_encrypted=CASE WHEN $1 THEN $2 ELSE webhook_secret_encrypted END,revoked_at=CASE WHEN $1 THEN NULL ELSE now() END,status=CASE WHEN $1 THEN 'active' ELSE 'revoked' END WHERE workspace_id=$3 AND id=$4 AND status='active'`, rotate, sealed, a.WorkspaceID, id)
	if e != nil {
		return nil, e
	}
	if tag.RowsAffected() != 1 {
		return nil, missing
	}
	if rotate {
		return gin.H{"keyId": id, "webhookSecret": raw}, nil
	}
	return gin.H{"ok": true}, nil
}
func (s *Service) authenticate(ctx context.Context, header, scope string) (Actor, Key, error) {
	var a Actor
	var k Key
	raw, ok := strings.CutPrefix(header, "Bearer ")
	unauth := buckets.Fault(401, "UNAUTHORIZED", "Invalid media key")
	if !ok || !strings.HasPrefix(raw, "zeno_mk_") {
		return a, k, unauth
	}
	hash := sha256.Sum256([]byte(raw))
	e := s.B.Pool.QueryRow(ctx, `SELECT k.id,k.bucket_id,k.scopes,w.personal_user_id FROM media_api_keys k JOIN workspaces w ON w.id=k.workspace_id WHERE k.key_hash=$1 AND k.status='active' AND k.revoked_at IS NULL`, hash[:]).Scan(&k.ID, &k.Bucket, &k.Scopes, &k.User)
	if e != nil {
		return a, k, unauth
	}
	if !slices.Contains(k.Scopes, scope) {
		return a, k, forbidden
	}
	a, e = queries.New(s.B.Pool).Personal(ctx, k.User)
	if e != nil {
		return a, k, forbidden
	}
	_, e = s.B.Pool.Exec(ctx, "UPDATE media_api_keys SET last_used_at=now() WHERE id=$1 AND status='active'", k.ID)
	return a, k, e
}
