package db_test

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"errors"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"os"
	"strings"
	"sync"
	"testing"
	"zeno.local/api/db"
	ws "zeno.local/api/internal/modules/workspaces"
	"zeno.local/api/internal/queries"
)

func TestBaseline(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("requires disposable PostgreSQL 16")
	}
	ctx := t.Context()
	admin, e := sql.Open("pgx", dsn)
	if e != nil {
		t.Fatal(e)
	}
	defer admin.Close()
	name := "test_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	if _, e = admin.ExecContext(ctx, "CREATE DATABASE "+name); e != nil {
		t.Fatal(e)
	}
	defer func() {
		if _, err := admin.ExecContext(context.Background(), "DROP DATABASE "+name); err != nil {
			t.Error(err)
		}
	}()
	cfg, e := pgxpool.ParseConfig(dsn)
	if e != nil {
		t.Fatal(e)
	}
	cfg.ConnConfig.Database = name
	pool, e := pgxpool.NewWithConfig(ctx, cfg)
	if e != nil {
		t.Fatal(e)
	}
	defer pool.Close()
	exec := func(q string, a ...any) {
		t.Helper()
		if _, e := pool.Exec(ctx, q, a...); e != nil {
			t.Fatal(e)
		}
	}
	reject := func(code, q string, a ...any) {
		t.Helper()
		_, e := pool.Exec(ctx, q, a...)
		var pg *pgconn.PgError
		if !errors.As(e, &pg) || pg.Code != code {
			t.Fatalf("expected %s, got %v", code, e)
		}
	}
	dsn = strings.Replace(dsn, "/postgres?", "/"+name+"?", 1)
	if !strings.Contains(dsn, "/"+name+"?") {
		t.Fatal("expected /postgres? DSN")
	}
	key := make([]byte, 32)
	rand.Read(key)
	secret := base64.StdEncoding.EncodeToString(key)
	exec("CREATE SCHEMA drizzle")
	if db.Migrate(ctx, dsn, secret) == nil {
		t.Fatal("accepted legacy")
	}
	exec("DROP SCHEMA drizzle")
	var group sync.WaitGroup
	for range 2 {
		group.Go(func() {
			if e := db.Migrate(ctx, dsn, secret); e != nil {
				t.Error(e)
			}
		})
	}
	group.Wait()
	if t.Failed() {
		return
	}
	rand.Read(key)
	if db.Migrate(ctx, dsn, base64.StdEncoding.EncodeToString(key)) == nil {
		t.Fatal("wrong key")
	}
	seed := func(hash string, budget int64) error {
		return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
			_, e := ws.Seed(ctx, tx, ws.Input{Email: "admin@local.test", Hash: hash, Name: "Admin"}, budget, 0)
			return e
		})
	}
	if seed("foo", 1) == nil {
		t.Fatal("oversubscription")
	}
	if e = seed("first", 105<<30); e != nil {
		t.Fatal(e)
	}
	exec("UPDATE plans SET max_buckets=42 WHERE code='pro'")
	if e = seed("second", 120<<30); e != nil {
		t.Fatal(e)
	}
	var a, b uuid.UUID
	var hash string
	var count int
	if e = pool.QueryRow(ctx, "SELECT id,password_hash FROM users WHERE role='super_admin'").Scan(&a, &hash); e != nil || hash != "first" || a.Version() != 7 {
		t.Fatal(e, hash)
	}
	q := queries.New(pool)
	owner, e := q.Personal(ctx, a)
	if e != nil || owner.MaxBuckets != 42 || ws.ActorFor(owner).UserID != a {
		t.Fatal(e)
	}
	reg := func(mail string) error {
		return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
			_, e := ws.Register(ctx, tx, ws.Input{Email: mail, Hash: "fake", Name: "Bob"})
			return e
		})
	}
	results := make(chan error, 2)
	for range 2 {
		group.Go(func() { results <- reg("bob@local.test") })
	}
	group.Wait()
	if (<-results == nil) == (<-results == nil) {
		t.Fatal("expected one registration")
	}
	if reg("alice@local.test") == nil {
		t.Fatal("full pool")
	}
	if e = pool.QueryRow(ctx, "SELECT count(*) FROM users").Scan(&count); e != nil || count != 2 {
		t.Fatal(e, count)
	}
	exec("UPDATE users SET status='active' WHERE role='user'")
	if e = pool.QueryRow(ctx, "SELECT id FROM users WHERE role='user'").Scan(&b); e != nil {
		t.Fatal(e)
	}
	other, e := q.Personal(ctx, b)
	if e != nil {
		t.Fatal(e)
	}
	reject("23503", "DELETE FROM workspace_members WHERE user_id=$1", b)
	reject("23505", "INSERT INTO workspace_members SELECT * FROM workspace_members LIMIT 1")
	exec("INSERT INTO auth_tokens(id,user_id,purpose,token_hash,expires_at) VALUES(gen_random_uuid(),$1,'verify_email','hash',now()+interval '1 hour')", b)
	args := queries.ConsumeTokenParams{TokenHash: []byte("hash"), Purpose: "verify_email"}
	if id, e := q.ConsumeToken(ctx, args); e != nil || id != b {
		t.Fatal(e)
	}
	if _, e = q.ConsumeToken(ctx, args); !errors.Is(e, pgx.ErrNoRows) {
		t.Fatal("reuse")
	}
	bucket := uuid.New()
	exec("INSERT INTO buckets(id,workspace_id,quota_bytes,display_name,rustfs_bucket_name) VALUES($1,$2,10,'abc','abc')", bucket, owner.WorkspaceID)
	reject("23514", "UPDATE buckets SET storage_mode='managed_cas'")
	reject("23503", "INSERT INTO access_keys(id,workspace_id,bucket_id,name,access_key_id,scope) VALUES(gen_random_uuid(),$1,$2,'key','fake','read_only')", other.WorkspaceID, bucket)
	credit := "INSERT INTO upload_reservations(id,workspace_id,bucket_id,object_key,kind,declared_bytes,overwrite_credit_bytes,net_reserved_bytes,expires_at,request_hash) VALUES(gen_random_uuid(),$1,$2,'a','put',8,3,5,now(),'abc')"
	exec(credit, owner.WorkspaceID, bucket)
	reject("23505", credit, owner.WorkspaceID, bucket)
	asset := uuid.New()
	exec("INSERT INTO media_assets(id,workspace_id,bucket_id,object_key,kind,source_size_bytes,derived_bucket,derived_prefix) VALUES($1,$2,$3,'a','video',8,'derived','a')", asset, owner.WorkspaceID, bucket)
	job := "INSERT INTO media_jobs(id,workspace_id,bucket_id,asset_id,job_type) VALUES(gen_random_uuid(),$1,$2,$3,'video_hls')"
	exec(job, owner.WorkspaceID, bucket, asset)
	reject("23505", job, owner.WorkspaceID, bucket, asset)
	out := "INSERT INTO outbox_jobs(id,aggregate_id,generation,topic,dedupe_key,payload) VALUES(gen_random_uuid(),gen_random_uuid(),1,'a','once','{}')"
	exec(out)
	reject("23505", out)
	exec("INSERT INTO users(id,email,password_hash,full_name) VALUES(gen_random_uuid(),'temp@local','fake','temp'); INSERT INTO audit_logs(id,actor_user_id,action,resource_type) SELECT gen_random_uuid(),id,'test','test' FROM users WHERE email='temp@local'; DELETE FROM users WHERE email='temp@local'")
	if e = pool.QueryRow(ctx, "SELECT count(*) FROM audit_logs WHERE actor_user_id IS NULL").Scan(&count); e != nil || count != 1 {
		t.Fatal(e)
	}
	roles, err := os.ReadFile("roles.sql")
	if err != nil {
		t.Fatal(err)
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, strings.ReplaceAll(string(roles), "zeno_ops", "zeno_ops_fixture")); err != nil {
		t.Fatal(err)
	}
	for _, role := range []string{"zeno_api", "zeno_worker", "zeno_gateway", "zeno_backup"} {
		var ddl, manage bool
		if err = tx.QueryRow(ctx, "SELECT has_schema_privilege($1::name,'public','CREATE'), has_table_privilege($1::name,'users','UPDATE')", role).Scan(&ddl, &manage); err != nil || ddl || manage != (role == "zeno_api") {
			t.Fatal(role, err)
		}
	}
	if err = tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	exec("INSERT INTO goose_db_version(version_id,is_applied) VALUES(2,true)")
	if db.Migrate(ctx, dsn, secret) == nil {
		t.Fatal("accepted future schema")
	}
}
