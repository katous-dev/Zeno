//go:build !ee

package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"syscall"
	"zeno.local/api/internal/config"
	"zeno.local/api/pkg/bootstrap"
	"zeno.local/api/pkg/edition"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	cfg, err := config.Read(os.Getenv)
	if err == nil {
		err = bootstrap.Run(ctx, cfg, edition.CommunityHooks{})
	}
	stop()
	if err != nil {
		fmt.Fprintln(os.Stderr, "API startup or shutdown failed")
		os.Exit(1)
	}
}
