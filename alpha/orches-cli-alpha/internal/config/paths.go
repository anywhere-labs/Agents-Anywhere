package config

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

const (
	OrchesConfigFile    = "orches-config.json"
	OrchesMcpAuthFile   = "orches-mcp-auth.json"
	OrchesCacheFile     = "orches-cache.json"
	OrchesCacheLockFile = OrchesCacheFile + ".lock"
	LocalMcpFile        = "local-mcp.json"
	LocalAdminFile      = "local-admin.json"
)

// ResolveHomeDir returns explicit home override or the OS user home directory.
func ResolveHomeDir(override string) string {
	if strings.TrimSpace(override) != "" {
		return override
	}
	if h, err := os.UserHomeDir(); err == nil && h != "" {
		return h
	}
	if h := os.Getenv("HOME"); h != "" {
		return h
	}
	return "."
}

func lookupEnvBool(envLookup func(string) string) func(string) (string, bool) {
	if envLookup == nil {
		return nil
	}
	return func(key string) (string, bool) {
		v := envLookup(key)
		if strings.TrimSpace(v) == "" {
			return "", false
		}
		return v, true
	}
}

// ResolveDataDir resolves the Connector data directory for the active channel
// (~/.agents-anywhere/connector-v3 in release, ~/.agents-anywhere-alpha/connector-v3 in alpha).
func ResolveDataDir(flagOverride string, envLookup func(string) string, homeDir string) string {
	ch := ResolveChannel(false, lookupEnvBool(envLookup))
	return ResolveDataDirForChannel(flagOverride, ch, envLookup, homeDir)
}

func sameCleanPath(a, b string) bool {
	ca := filepath.Clean(a)
	cb := filepath.Clean(b)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(ca, cb)
	}
	return ca == cb
}

// ResolveDataDirForChannel resolves the Connector data directory for an explicit channel.
func ResolveDataDirForChannel(flagOverride string, channel string, envLookup func(string) string, homeDir string) string {
	if v := strings.TrimSpace(flagOverride); v != "" {
		return ExpandHome(v, homeDir)
	}
	ch := strings.TrimSpace(channel)
	if ch == "" {
		ch = ResolveChannel(false, lookupEnvBool(envLookup))
	}
	home := ResolveHomeDir(homeDir)
	if envLookup != nil {
		if ch == "alpha" {
			if v := strings.TrimSpace(envLookup("AA_ALPHA_CONNECTOR_DATA_DIR")); v != "" {
				return ExpandHome(v, homeDir)
			}
		}
		if v := strings.TrimSpace(envLookup("AA_CONNECTOR_DATA_DIR")); v != "" {
			expanded := ExpandHome(v, homeDir)
			opposite := "alpha"
			if ch == "alpha" {
				opposite = "release"
			}
			oppositeDefault := filepath.Join(home, DotDirName(opposite), "connector-v3")
			if !sameCleanPath(expanded, oppositeDefault) {
				return expanded
			}
		}
	}
	return filepath.Join(home, DotDirName(ch), "connector-v3")
}

// ExpandHome replaces a leading ~ or ~/ with homeDir.
func ExpandHome(p string, homeDir string) string {
	if p == "~" {
		return ResolveHomeDir(homeDir)
	}
	if strings.HasPrefix(p, "~/") || strings.HasPrefix(p, "~\\") {
		return filepath.Join(ResolveHomeDir(homeDir), p[2:])
	}
	return p
}

// TildePath replaces a leading homeDir prefix with ~ for concise display.
func TildePath(p string, homeDir string) string {
	if p == "" {
		return p
	}
	home := strings.TrimRight(ResolveHomeDir(homeDir), "/\\")
	if home == "" {
		return p
	}
	if p == home {
		return "~"
	}
	if strings.HasPrefix(p, home+"/") || strings.HasPrefix(p, home+"\\") {
		return "~" + p[len(home):]
	}
	return p
}

// CanonicalizeServerURL trims trailing slashes and normalizes whitespace.
func CanonicalizeServerURL(raw string) string {
	s := strings.TrimSpace(raw)
	for strings.HasSuffix(s, "/") {
		s = strings.TrimSuffix(s, "/")
	}
	return s
}

// WriteAtomicFile writes data atomically via a temp file in the same directory with given permissions.
func WriteAtomicFile(targetPath string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	tmpPath := filepath.Join(dir, fmt.Sprintf(".%s.%s.tmp", filepath.Base(targetPath), hex.EncodeToString(rnd[:])))
	if err := os.WriteFile(tmpPath, data, perm); err != nil {
		return err
	}
	if runtime.GOOS != "windows" {
		_ = os.Chmod(tmpPath, perm)
	}
	if err := os.Rename(tmpPath, targetPath); err != nil {
		if runtime.GOOS == "windows" {
			_ = os.Remove(targetPath)
			if err2 := os.Rename(tmpPath, targetPath); err2 == nil {
				return nil
			}
		}
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}
