package main

import (
	"context"
	"fmt"
	"os"
	"time"
	"zeno.local/api/db"
)

func main() {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	if len(os.Args) > 1 && os.Args[1] == "outbox" {
		if outbox(ctx, os.Args[2:]) != nil {
			fmt.Fprintln(os.Stderr, "outbox command failed")
			os.Exit(1)
		}
		return
	}
	if len(os.Args) > 1 && os.Args[1] != "migrate" {
		if operate(ctx, os.Args[1:]) != nil {
			fmt.Fprintln(os.Stderr, "operation refused or failed")
			os.Exit(1)
		}
		return
	}
	if len(os.Args) != 2 || os.Args[1] != "migrate" || os.Getenv("MIGRATOR_DATABASE_URL") == "" || db.Migrate(ctx, os.Getenv("MIGRATOR_DATABASE_URL"), os.Getenv("ENCRYPTION_MASTER_KEY")) != nil {
		fmt.Fprintln(os.Stderr, "migration refused or failed")
		os.Exit(1)
	}
}
