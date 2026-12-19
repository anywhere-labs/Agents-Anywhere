package cli

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAlphaFlagIsolatesOrchesConfigAndHelp(t *testing.T) {
	home := t.TempDir()

	// Help output with --alpha references orches-alpha and .agents-anywhere-alpha
	var out, errBuf bytes.Buffer
	code := Run(context.Background(), []string{"--alpha", "--help"}, IO{
		Stdout:    &out,
		Stderr:    &errBuf,
		Stdin:     strings.NewReader(""),
		EnvLookup: func(string) string { return "" },
		HomeDir:   home,
	})
	if code != 0 {
		t.Fatalf("expected exit 0, got %d (stderr=%s)", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "orches-alpha") || !strings.Contains(out.String(), ".agents-anywhere-alpha/connector-v3") {
		t.Fatalf("expected alpha help text, got:\n%s", out.String())
	}

	// `use` with --alpha writes exclusively into .agents-anywhere-alpha
	out.Reset()
	errBuf.Reset()
	code = Run(context.Background(), []string{"--alpha", "use", "dev-alpha-1"}, IO{
		Stdout:    &out,
		Stderr:    &errBuf,
		Stdin:     strings.NewReader(""),
		EnvLookup: func(string) string { return "" },
		HomeDir:   home,
	})
	if code != 0 {
		t.Fatalf("expected exit 0 for --alpha use, got %d (stderr=%s)", code, errBuf.String())
	}
	alphaCfg := filepath.Join(home, ".agents-anywhere-alpha", "connector-v3", "orches-config.json")
	releaseCfg := filepath.Join(home, ".agents-anywhere", "connector-v3", "orches-config.json")
	if _, err := os.Stat(alphaCfg); err != nil {
		t.Fatalf("expected alpha config file at %s: %v", alphaCfg, err)
	}
	if _, err := os.Stat(releaseCfg); !os.IsNotExist(err) {
		t.Fatalf("expected release config file NOT to exist at %s", releaseCfg)
	}
}
