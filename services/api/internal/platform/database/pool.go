package database

import (
	"context"
	"errors"
	"github.com/jackc/pgx/v5/pgxpool"
)

func Open(ctx context.Context, dsn string, max int) (*pgxpool.Pool, error) {
	if max < 1 || max > 15 {
		return nil, errors.New("invalid pool size")
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, errors.New("invalid DSN")
	}
	cfg.MaxConns = int32(max)
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	var ddl bool
	if err = pool.QueryRow(ctx, "SELECT has_schema_privilege(current_user,'public','CREATE') OR has_database_privilege(current_user,current_database(),'CREATE')").Scan(&ddl); err != nil || ddl {
		pool.Close()
		return nil, errors.New("runtime role check failed")
	}
	return pool, nil
}
