package main

import (
	"context"
	"os"
	"os/signal"
	"syscall"

	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/cli"
)

func isTerminal(f *os.File) bool {
	st, err := f.Stat()
	if err != nil {
		return false
	}
	return (st.Mode() & os.ModeCharDevice) != 0
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	code := cli.Run(ctx, os.Args[1:], cli.IO{
		Stdout: os.Stdout,
		Stderr: os.Stderr,
		Stdin:  os.Stdin,
		IsTTY:  isTerminal(os.Stdout),
	})
	os.Exit(code)
}
