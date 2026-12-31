package main

import (
	"context"
	"crypto/hmac"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5"
	"net/mail"
	"os"
	"time"
	"zeno.local/api/db"
	"zeno.local/api/internal/config"
	ws "zeno.local/api/internal/modules/workspaces"
	"zeno.local/api/internal/security"
)

func seed(ctx context.Context) error {
	cfg, err := config.Read(os.Getenv)
	if err != nil {
		return err
	}
	dsn, password, email := os.Getenv("SEED_DATABASE_URL"), os.Getenv("SUPER_ADMIN_PASSWORD"), os.Getenv("SUPER_ADMIN_EMAIL")
	addr, err := mail.ParseAddress(email)
	if err != nil || addr.Address != email || dsn == "" || len(password) < 12 || len(password) > 128 || password == "ChangeMe123!" {
		return errors.New("invalid seed settings")
	}
	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		return err
	}
	defer conn.Close(ctx)
	fp, err := db.Fingerprint(cfg.Secrets["ENCRYPTION_MASTER_KEY"])
	if err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, conn, func(tx pgx.Tx) error {
		var actual string
		if e := tx.QueryRow(ctx, "SELECT master_key_fingerprint FROM system_settings WHERE name='master' AND key_version=1 AND (SELECT max(version_id) FROM goose_db_version WHERE is_applied)=1 FOR SHARE").Scan(&actual); e != nil || !hmac.Equal([]byte(actual), []byte(fp)) {
			return errors.New("key or schema mismatch")
		}
		_, e := ws.Seed(ctx, tx, ws.Input{Email: email, Hash: security.HashPassword(password), Name: os.Getenv("SUPER_ADMIN_NAME")}, cfg.Budget, 0)
		return e
	})
}
func main() {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	if seed(ctx) != nil {
		fmt.Fprintln(os.Stderr, "seed failed")
		os.Exit(1)
	}
}
