package main

import (
	"context"
	"errors"
	"fmt"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"os"
	"zeno.local/api/internal/worker"
)

func outbox(ctx context.Context, args []string) error {
	dsn := os.Getenv("OPS_DATABASE_URL")
	if dsn == "" {
		return errors.New("missing ops role")
	}
	p, e := pgxpool.New(ctx, dsn)
	if e != nil {
		return e
	}
	defer p.Close()
	var allowed bool
	if e = p.QueryRow(ctx, "SELECT pg_has_role(current_user,'zeno_ops','member')").Scan(&allowed); e != nil || !allowed {
		return errors.New("not ops")
	}
	if len(args) == 2 && args[0] == "replay" {
		id, e := uuid.Parse(args[1])
		if e != nil {
			return e
		}
		return worker.Replay(ctx, p, id)
	}
	if len(args) != 1 || args[0] != "list" {
		return errors.New("list or replay required")
	}
	b, e := worker.Status(ctx, p)
	if e != nil {
		return e
	}
	fmt.Printf("pending=%d dead=%d oldest_seconds=%d\n", b.Pending, b.Dead, b.OldestSeconds)
	rows, e := p.Query(ctx, "SELECT id,status,attempts FROM outbox_jobs WHERE status IN ('pending','running','retry','dead') ORDER BY created_at LIMIT 100")
	if e != nil {
		return e
	}
	defer rows.Close()
	for rows.Next() {
		var id uuid.UUID
		var status string
		var attempts int
		if e = rows.Scan(&id, &status, &attempts); e != nil {
			return e
		}
		fmt.Println(id, status, attempts)
	}
	return rows.Err()
}
