package testdb

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
	"zeno.local/api/db"
	ws "zeno.local/api/internal/modules/workspaces"
)

func Open(t *testing.T) *pgxpool.Pool {
	t.Helper()
	raw := os.Getenv("TEST_DATABASE_URL")
	if raw == "" {
		t.Skip("requires PostgreSQL")
	}
	u, e := url.Parse(raw)
	if e != nil || u.Path != "/postgres" {
		t.Fatal("invalid test DSN")
	}
	ctx := t.Context()
	admin, e := pgx.Connect(ctx, raw)
	if e != nil {
		t.Fatal("postgres unavailable")
	}
	name := "test_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	if _, e = admin.Exec(ctx, "CREATE DATABASE "+name); e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() {
		clean, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		defer admin.Close(clean)
		if _, e := admin.Exec(clean, "DROP DATABASE "+name); e != nil {
			t.Error(e)
		}
	})
	u.Path = "/" + name
	key := make([]byte, 32)
	rand.Read(key)
	if e = db.Migrate(ctx, u.String(), base64.StdEncoding.EncodeToString(key)); e != nil {
		t.Fatal(e)
	}
	p, e := pgxpool.New(ctx, u.String())
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(p.Close)
	if e = pgx.BeginFunc(ctx, p, func(tx pgx.Tx) error {
		_, e := ws.Seed(ctx, tx, ws.Input{Email: "admin@local.test", Name: "Admin", Hash: "disabled"}, 120<<30, 0)
		return e
	}); e != nil {
		t.Fatal(e)
	}
	return p
}
