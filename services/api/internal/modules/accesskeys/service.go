package accesskeys

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"strings"
	"time"
	"zeno.local/api/internal/modules/buckets"
	"zeno.local/api/internal/storage"
)

type Service struct{ B *buckets.Service }
type Input struct {
	Name, Scope string
	BucketID    *uuid.UUID
	ExpiresAt   *time.Time
}
type Key struct {
	ID                     uuid.UUID  `json:"id"`
	User                   uuid.UUID  `json:"userId"`
	Bucket                 *uuid.UUID `json:"bucketId"`
	Name                   string     `json:"name"`
	Access                 string     `json:"accessKeyId"`
	Scope                  string     `json:"scope"`
	Status                 string     `json:"status"`
	Expires, Last, Revoked *time.Time `json:"-"`
	Created                time.Time  `json:"createdAt"`
}

func (k Key) dto() gin.H {
	return gin.H{"id": k.ID, "userId": k.User, "bucketId": k.Bucket, "name": k.Name, "accessKeyId": k.Access, "scope": k.Scope, "status": k.Status, "expiresAt": k.Expires, "lastUsedAt": k.Last, "revokedAt": k.Revoked, "createdAt": k.Created}
}
func random(n int) string { b := make([]byte, n); rand.Read(b); return hex.EncodeToString(b) }

var invalid = buckets.Fault(400, "VALIDATION_ERROR", "Validation failed")
var pending = buckets.Fault(503, "STORAGE_UNAVAILABLE", "Key synchronization pending")
var duplicate = buckets.Fault(409, "CONFLICT", "Request already processed")

func audit(ctx context.Context, tx pgx.Tx, w, id uuid.UUID, action string) error {
	aid, e := uuid.NewV7()
	if e != nil {
		return e
	}
	_, e = tx.Exec(ctx, `INSERT INTO audit_logs(id,workspace_id,action,resource_type,resource_id) VALUES($1,$2,$3,'access_key',$4)`, aid, w, action, id.String())
	return e
}
func (s *Service) Create(ctx context.Context, a buckets.Actor, in Input, idem string) (gin.H, error) {
	in.Name = strings.TrimSpace(in.Name)
	idem = strings.TrimSpace(idem)
	if in.Scope == "" {
		in.Scope = "read_write"
	}
	if in.Name == "" || len([]rune(in.Name)) > 100 || len(idem) > 128 || in.ExpiresAt != nil && !in.ExpiresAt.After(time.Now()) {
		return nil, invalid
	}
	if e := s.B.Check(ctx, false); e != nil {
		return nil, e
	}
	var req []byte
	if idem != "" {
		h := sha256.Sum256([]byte(idem))
		req = h[:]
	}
	id, e := uuid.NewV7()
	if e != nil {
		return nil, e
	}
	k := Key{ID: id, User: a.UserID, Bucket: in.BucketID, Name: in.Name, Access: "RFSK_" + strings.ToUpper(random(16)), Scope: in.Scope, Expires: in.ExpiresAt, Status: "active"}
	var i storage.Identity
	var bucket string
	e = pgx.BeginFunc(ctx, s.B.Pool, func(tx pgx.Tx) error {
		var max, n int
		e := tx.QueryRow(ctx, `SELECT w.rustfs_iam_user,w.storage_prefix,p.max_access_keys FROM workspaces w JOIN plans p ON p.id=w.plan_id WHERE w.id=$1 AND w.iam_provisioned_at IS NOT NULL AND w.status='active' AND w.deleted_at IS NULL FOR UPDATE OF w`, a.WorkspaceID).Scan(&i.ID, &i.Prefix, &max)
		if e != nil {
			return pending
		}
		if in.BucketID != nil {
			if e = tx.QueryRow(ctx, "SELECT rustfs_bucket_name FROM buckets WHERE id=$1 AND workspace_id=$2 AND state='active' AND storage_mode='s3_native' FOR UPDATE", *in.BucketID, a.WorkspaceID).Scan(&bucket); e != nil {
				return invalid
			}
		}
		if _, e = storage.Scope(i.Prefix, bucket, in.Scope); e != nil {
			return invalid
		}
		var seen bool
		if e = tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM access_keys WHERE workspace_id=$1 AND request_id=$2)", a.WorkspaceID, req).Scan(&seen); e != nil {
			return e
		}
		if seen {
			return duplicate
		}
		if e = tx.QueryRow(ctx, `SELECT count(*) FROM access_keys WHERE workspace_id=$1 AND status IN ('active','pending','revoking') AND (expires_at IS NULL OR expires_at>now())`, a.WorkspaceID).Scan(&n); e != nil {
			return e
		}
		if n >= max {
			return buckets.Fault(403, "ACCESS_KEY_LIMIT_REACHED", "Maximum access key limit reached")
		}
		e = tx.QueryRow(ctx, `INSERT INTO access_keys(id,workspace_id,bucket_id,name,access_key_id,scope,expires_at,request_id,created_by_user_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING created_at`, id, a.WorkspaceID, in.BucketID, k.Name, k.Access, k.Scope, k.Expires, req, a.UserID).Scan(&k.Created)
		var pg *pgconn.PgError
		if errors.As(e, &pg) && pg.Code == "23505" {
			return duplicate
		}
		return e
	})
	if e != nil {
		return nil, e
	}
	child := storage.Identity{ID: k.Access, Secret: random(20)}
	e = s.B.Admin.Issue(ctx, i, child, bucket, k.Scope, k.Expires)
	if e == nil {
		e = pgx.BeginFunc(ctx, s.B.Pool, func(tx pgx.Tx) error {
			tag, e := tx.Exec(ctx, `UPDATE access_keys SET status='active' WHERE id=$1 AND status='pending' AND EXISTS(SELECT FROM workspaces WHERE id=$2 AND status='active') AND (bucket_id IS NULL OR EXISTS(SELECT FROM buckets b WHERE b.id=access_keys.bucket_id AND state='active'))`, id, a.WorkspaceID)
			if e != nil {
				return e
			}
			if tag.RowsAffected() != 1 {
				return pending
			}
			return audit(ctx, tx, a.WorkspaceID, id, "access_key_created")
		})
	}
	if e != nil {
		clean, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		if err := s.Revoke(clean, a.WorkspaceID, id); err != nil {
			_ = s.B.Admin.Delete(clean, k.Access)
		}
		return nil, pending
	}
	return gin.H{"key": k.dto(), "secretAccessKey": child.Secret}, nil
}
func (s *Service) List(ctx context.Context, a buckets.Actor) (gin.H, error) {
	rows, e := s.B.Pool.Query(ctx, `SELECT id,bucket_id,name,access_key_id,scope,CASE WHEN expires_at<=now() THEN 'expired' ELSE status END,expires_at,last_used_at,revoked_at,created_at FROM access_keys WHERE workspace_id=$1 AND status IN ('active','expired','revoked') ORDER BY created_at DESC,id DESC`, a.WorkspaceID)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	data := []gin.H{}
	for rows.Next() {
		k := Key{User: a.UserID}
		if e = rows.Scan(&k.ID, &k.Bucket, &k.Name, &k.Access, &k.Scope, &k.Status, &k.Expires, &k.Last, &k.Revoked, &k.Created); e != nil {
			return nil, e
		}
		data = append(data, k.dto())
	}
	return gin.H{"data": data, "nextCursor": nil}, rows.Err()
}
