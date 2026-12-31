package main

import (
	"github.com/google/uuid"
	"testing"
	"zeno.local/api/internal/testdb"
	"zeno.local/api/internal/worker"
)

func TestOps(t *testing.T) {
	ctx := t.Context()
	p := testdb.Open(t)
	id := uuid.New()
	_, e := p.Exec(ctx, "INSERT INTO outbox_jobs(id,aggregate_id,generation,topic,dedupe_key,payload,status) VALUES($1,gen_random_uuid(),2,'key_revoke','test','{}','dead')", id)
	if e != nil {
		t.Fatal(e)
	}
	if status(ctx, p) != nil || worker.Housekeeping(ctx, p) != nil {
		t.Fatal("status")
	}
	for _, args := range [][]string{nil, {"--approved-job", id.String(), "1"}} {
		if repair(ctx, p, args) == nil {
			t.Fatal("authorization")
		}
	}
	args := []string{"--approved-job", id.String(), "2"}
	if e = repair(ctx, p, args); e != nil {
		t.Fatal(e)
	}
	if repair(ctx, p, args) == nil {
		t.Fatal("already pending")
	}
}
