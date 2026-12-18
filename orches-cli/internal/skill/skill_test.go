package skill

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestInstallRejectsSymlinkedAncestorDir(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privileges on Windows")
	}
	root := t.TempDir()
	home := filepath.Join(root, "home")
	outside := filepath.Join(root, "outside")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(home, ".codex")); err != nil {
		t.Fatal(err)
	}

	_, err := Install(home, nil, nil, false)
	if err == nil {
		t.Fatalf("expected symlinked ancestor directory to be rejected")
	}
	if !strings.Contains(strings.ToLower(err.Error()), "symbolic link") {
		t.Fatalf("expected symbolic link error, got: %v", err)
	}
	if _, statErr := os.Stat(filepath.Join(outside, "skills")); !os.IsNotExist(statErr) {
		t.Fatalf("expected outside symlink target to remain untouched")
	}
}

func TestInstallReplacesHardlinkedSkillAtomically(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX hardlink semantics test")
	}
	root := t.TempDir()
	home := filepath.Join(root, "home")
	dest := filepath.Join(home, ".agents", "skills", SkillName)
	if err := os.MkdirAll(dest, 0o755); err != nil {
		t.Fatal(err)
	}

	victim := filepath.Join(root, "victim.txt")
	if err := os.WriteFile(victim, []byte("keep-me-intact"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(victim, filepath.Join(dest, "SKILL.md")); err != nil {
		t.Fatal(err)
	}

	res, err := Install(home, []string{"agents"}, nil, false)
	if err != nil {
		t.Fatalf("expected install to succeed with atomic replacement, got: %v", err)
	}
	if len(res.Entries) != 1 || res.Entries[0].Status != "updated" {
		t.Fatalf("unexpected entries: %+v", res.Entries)
	}

	gotVictim, err := os.ReadFile(victim)
	if err != nil {
		t.Fatal(err)
	}
	if string(gotVictim) != "keep-me-intact" {
		t.Fatalf("hardlink target was mutated! got %q", string(gotVictim))
	}
	gotSkill, err := os.ReadFile(filepath.Join(dest, "SKILL.md"))
	if err != nil {
		t.Fatal(err)
	}
	if string(gotSkill) != SkillMarkdown {
		t.Fatalf("SKILL.md content mismatch after atomic replace")
	}
}

func TestInstallAutoDetectsExpandedAgentSkillTargets(t *testing.T) {
	root := t.TempDir()
	home := filepath.Join(root, "home")
	for _, rel := range []string{".workbuddy", ".qwen", ".gemini", filepath.Join(".pi", "agent"), ".kimi-code", ".copilot"} {
		if err := os.MkdirAll(filepath.Join(home, rel), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	res, err := Install(home, nil, nil, false)
	if err != nil {
		t.Fatalf("auto install failed: %v", err)
	}
	gotIDs := map[string]bool{}
	for _, e := range res.Entries {
		gotIDs[e.ID] = true
	}
	for _, want := range []string{"agents", "workbuddy", "qwen", "gemini", "pi", "kimi", "copilot"} {
		if !gotIDs[want] {
			t.Fatalf("expected auto-detected skill target %q in %+v", want, res.Entries)
		}
	}
	if gotIDs["cursor"] {
		t.Fatalf("unexpected undetected target cursor in %+v", res.Entries)
	}
}
