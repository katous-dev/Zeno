package db

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"embed"
	"encoding/base64"
	"errors"
	_ "github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/pressly/goose/v3/lock"
	"io/fs"
)

//go:embed migrations/*.sql
var migrations embed.FS

func Fingerprint(s string) (string, error) {
	key, err := base64.StdEncoding.Strict().DecodeString(s)
	if err != nil || len(key) != 32 {
		return "", errors.New("invalid master key")
	}
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte("zeno/master-key/check/v1"))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil)), nil
}
func Migrate(ctx context.Context, dsn, key string) error {
	fp, err := Fingerprint(key)
	if err != nil {
		return err
	}
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		return err
	}
	defer db.Close()
	db.SetMaxOpenConns(3)
	conn, err := db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	if _, err = conn.ExecContext(ctx, "SELECT pg_advisory_lock(48110671)"); err != nil {
		return err
	}
	// Dedicated pool is closed on return, including after cancellation.
	var legacy, versioned, occupied bool
	if err = conn.QueryRowContext(ctx, `SELECT to_regnamespace('drizzle') IS NOT NULL OR to_regclass('public.__drizzle_migrations') IS NOT NULL,
 to_regclass('public.goose_db_version') IS NOT NULL, EXISTS(SELECT FROM pg_tables WHERE schemaname='public')`).Scan(&legacy, &versioned, &occupied); err != nil {
		return err
	}
	if legacy || occupied && !versioned {
		return errors.New("not a clean M1 database")
	}
	if versioned {
		var version int
		var actual string
		if err = conn.QueryRowContext(ctx, "SELECT version_id FROM goose_db_version WHERE is_applied ORDER BY id DESC LIMIT 1").Scan(&version); err != nil || version != 1 {
			return errors.New("wrong schema version")
		}
		if err = conn.QueryRowContext(ctx, "SELECT master_key_fingerprint FROM system_settings WHERE name='master' AND key_version=1").Scan(&actual); err != nil || !hmac.Equal([]byte(fp), []byte(actual)) {
			return errors.New("master key mismatch")
		}
		return nil
	}
	if _, err = conn.ExecContext(ctx, "SELECT set_config('zeno.fingerprint',$1,false)", fp); err != nil {
		return err
	}
	// Give Goose a single dedicated connection with the same session setting.
	if err = conn.Close(); err != nil {
		return err
	}
	db.SetMaxOpenConns(1)
	files, err := fs.Sub(migrations, "migrations")
	if err != nil {
		return err
	}
	locker, err := lock.NewPostgresSessionLocker()
	if err != nil {
		return err
	}
	provider, err := goose.NewProvider(goose.DialectPostgres, db, files, goose.WithSessionLocker(locker))
	if err != nil {
		return err
	}
	_, err = provider.Up(ctx)
	return err
}
