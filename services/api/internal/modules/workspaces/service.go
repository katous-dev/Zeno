package workspaces

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"strings"
	"zeno.local/api/internal/queries"
)

type Actor struct {
	UserID       uuid.UUID `json:"userId"`
	Email        string    `json:"email"`
	Role         string    `json:"role"`
	BucketPrefix string    `json:"bucketPrefix"`
}

func ActorFor(p queries.PersonalRow) Actor { return Actor{p.UserID, p.Email, p.Role, p.BucketPrefix} }

type Input struct{ Email, Hash, Name string }

func Register(ctx context.Context, tx pgx.Tx, in Input) (uuid.UUID, error) {
	return create(ctx, tx, in, false)
}
func create(ctx context.Context, tx pgx.Tx, in Input, admin bool) (uuid.UUID, error) {
	id, err := uuid.NewV7()
	if err != nil {
		return uuid.Nil, err
	}
	wid, err := uuid.NewV7()
	if err != nil {
		return uuid.Nil, err
	}
	plan, role, status := "free", "user", "pending"
	if admin {
		plan, role, status = "pro", "super_admin", "active"
	}
	var poolID, planID uuid.UUID
	var amount int64
	err = tx.QueryRow(ctx, `SELECT s.id,p.id,p.max_storage_bytes FROM storage_pools s JOIN plans p ON p.code=$1 AND p.active WHERE s.code='rustfs' FOR UPDATE OF s`, plan).Scan(&poolID, &planID, &amount)
	if err != nil {
		return uuid.Nil, err
	}
	email := strings.ToLower(strings.TrimSpace(in.Email))
	tag, err := tx.Exec(ctx, `INSERT INTO users(id,email,password_hash,full_name,role,status,verified_at) VALUES($1,$2,$3,$4,$5,$6,CASE WHEN $6='active' THEN now() END) ON CONFLICT(email) DO NOTHING`, id, email, in.Hash, in.Name, role, status)
	if err != nil {
		return uuid.Nil, err
	}
	if tag.RowsAffected() == 0 {
		if !admin {
			return uuid.Nil, Exists
		}
		err = tx.QueryRow(ctx, "SELECT id FROM users WHERE email=$1 AND role='super_admin'", email).Scan(&id)
		return id, err
	}
	tag, err = tx.Exec(ctx, `UPDATE storage_pools SET allocated_bytes=allocated_bytes+$1 WHERE id=$2 AND budget_bytes-reserve_bytes-allocated_bytes >= $1`, amount, poolID)
	if err != nil {
		return uuid.Nil, err
	}
	if tag.RowsAffected() != 1 {
		return uuid.Nil, Exhausted
	}
	for range 8 {
		var b [4]byte
		rand.Read(b[:])
		prefix := "u" + hex.EncodeToString(b[:]) + "-"
		tag, err = tx.Exec(ctx, `INSERT INTO workspaces(id,personal_user_id,pool_id,plan_id,storage_prefix,rustfs_iam_user) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(storage_prefix) DO NOTHING`, wid, id, poolID, planID, prefix, "zeno-"+wid.String())
		if err != nil {
			return uuid.Nil, err
		}
		if tag.RowsAffected() == 1 {
			_, err = tx.Exec(ctx, `INSERT INTO workspace_members(workspace_id,user_id,role,status) VALUES($1,$2,'owner','active')`, wid, id)
			return id, err
		}
	}
	return uuid.Nil, errors.New("prefix collision")
}
func Seed(ctx context.Context, tx pgx.Tx, in Input, budget, reserve int64) (uuid.UUID, error) {
	for _, p := range []struct {
		code, name    string
		size, file    int64
		buckets, keys int
		video         bool
	}{{"free", "Free", 5 << 30, 100 << 20, 3, 2, false}, {"pro", "Pro", 100 << 30, 5 << 30, 20, 10, true}} {
		id, e := uuid.NewV7()
		if e != nil {
			return uuid.Nil, e
		}
		_, e = tx.Exec(ctx, `INSERT INTO plans(id,code,name,max_storage_bytes,max_file_size_bytes,max_buckets,max_access_keys,allow_video_hls,max_video_transcode_bytes,max_video_duration_sec) VALUES($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $8 THEN 1073741824 END,CASE WHEN $8 THEN 1800 END) ON CONFLICT(code) DO NOTHING`, id, p.code, p.name, p.size, p.file, p.buckets, p.keys, p.video)
		if e != nil {
			return uuid.Nil, e
		}
	}
	pool, e := uuid.NewV7()
	if e != nil {
		return uuid.Nil, e
	}
	_, e = tx.Exec(ctx, `INSERT INTO storage_pools(id,code,budget_bytes,reserve_bytes) VALUES($1,'rustfs',$2,$3) ON CONFLICT(code) DO NOTHING`, pool, budget, reserve)
	if e != nil {
		return uuid.Nil, e
	}
	return create(ctx, tx, in, true)
}

var Exists = errors.New("account exists")
var Exhausted = errors.New("storage budget exhausted")
