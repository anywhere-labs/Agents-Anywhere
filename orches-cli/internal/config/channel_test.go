package config

import (
	"path/filepath"
	"testing"
)

func TestResolveChannelPrecedence(t *testing.T) {
	emptyEnv := func(string) (string, bool) { return "", false }
	alphaEnv := func(k string) (string, bool) {
		if k == "AA_CHANNEL" {
			return "alpha", true
		}
		return "", false
	}
	releaseEnv := func(k string) (string, bool) {
		if k == "AA_CHANNEL" {
			return "release", true
		}
		return "", false
	}

	if got := ResolveChannel(false, emptyEnv); got != DefaultChannel {
		t.Fatalf("expected default channel %q, got %q", DefaultChannel, got)
	}
	if got := ResolveChannel(false, alphaEnv); got != "alpha" {
		t.Fatalf("expected AA_CHANNEL=alpha -> alpha, got %q", got)
	}
	if got := ResolveChannel(true, releaseEnv); got != "alpha" {
		t.Fatalf("expected --alpha flag to override AA_CHANNEL=release, got %q", got)
	}
	if got := ResolveChannel(false, releaseEnv); got != "release" {
		t.Fatalf("expected AA_CHANNEL=release -> release, got %q", got)
	}
}

func TestDotDirAndCommandNames(t *testing.T) {
	if got := DotDirName("release"); got != ".agents-anywhere" {
		t.Fatalf("release dot dir: got %q", got)
	}
	if got := DotDirName("alpha"); got != ".agents-anywhere-alpha" {
		t.Fatalf("alpha dot dir: got %q", got)
	}
	if got := CommandName("release"); got != "orches" {
		t.Fatalf("release command: got %q", got)
	}
	if got := CommandName("alpha"); got != "orches-alpha" {
		t.Fatalf("alpha command: got %q", got)
	}
	if got := ConnectorCommandName("alpha"); got != "anywhere-cli-alpha" {
		t.Fatalf("alpha connector command: got %q", got)
	}
}

func TestResolveDataDirIsolation(t *testing.T) {
	home := filepath.Join(t.TempDir(), "home")
	emptyEnv := func(string) string { return "" }
	releaseEnv := func(k string) string {
		if k == "AA_CHANNEL" {
			return "release"
		}
		return ""
	}
	alphaEnv := func(k string) string {
		if k == "AA_CHANNEL" {
			return "alpha"
		}
		return ""
	}
	overrideEnv := func(k string) string {
		switch k {
		case "AA_CHANNEL":
			return "alpha"
		case "AA_CONNECTOR_DATA_DIR":
			return "~/custom-aa-data"
		default:
			return ""
		}
	}

	wantDefault := filepath.Join(home, DotDirName(DefaultChannel), "connector-v3")
	wantRelease := filepath.Join(home, ".agents-anywhere", "connector-v3")
	wantAlpha := filepath.Join(home, ".agents-anywhere-alpha", "connector-v3")

	if got := ResolveDataDir("", emptyEnv, home); got != wantDefault {
		t.Fatalf("default ResolveDataDir: want %q, got %q", wantDefault, got)
	}
	if got := ResolveDataDir("", releaseEnv, home); got != wantRelease {
		t.Fatalf("AA_CHANNEL=release ResolveDataDir: want %q, got %q", wantRelease, got)
	}
	if got := ResolveDataDirForChannel("", "release", emptyEnv, home); got != wantRelease {
		t.Fatalf("ResolveDataDirForChannel(release): want %q, got %q", wantRelease, got)
	}
	if got := ResolveDataDir("", alphaEnv, home); got != wantAlpha {
		t.Fatalf("AA_CHANNEL=alpha ResolveDataDir: want %q, got %q", wantAlpha, got)
	}
	if got := ResolveDataDirForChannel("", "alpha", emptyEnv, home); got != wantAlpha {
		t.Fatalf("ResolveDataDirForChannel(alpha): want %q, got %q", wantAlpha, got)
	}
	if got := ResolveDataDir("~/flag-dir", alphaEnv, home); got != filepath.Join(home, "flag-dir") {
		t.Fatalf("explicit flag override: got %q", got)
	}
	if got := ResolveDataDir("", overrideEnv, home); got != filepath.Join(home, "custom-aa-data") {
		t.Fatalf("AA_CONNECTOR_DATA_DIR override: got %q", got)
	}
	// Inherited opposite-channel default AA_CONNECTOR_DATA_DIR must not contaminate the active channel.
	staleReleaseDirEnv := func(k string) string {
		if k == "AA_CONNECTOR_DATA_DIR" {
			return wantRelease
		}
		return ""
	}
	if got := ResolveDataDirForChannel("", "alpha", staleReleaseDirEnv, home); got != wantAlpha {
		t.Fatalf("alpha must ignore inherited release default AA_CONNECTOR_DATA_DIR: want %q, got %q", wantAlpha, got)
	}
	staleAlphaDirEnv := func(k string) string {
		if k == "AA_CONNECTOR_DATA_DIR" {
			return wantAlpha
		}
		return ""
	}
	if got := ResolveDataDirForChannel("", "release", staleAlphaDirEnv, home); got != wantRelease {
		t.Fatalf("release must ignore inherited alpha default AA_CONNECTOR_DATA_DIR: want %q, got %q", wantRelease, got)
	}
}
