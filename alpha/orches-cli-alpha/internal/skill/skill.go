package skill

import (
	_ "embed"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/config"
	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/format"
)

const SkillName = "agents-anywhere"

//go:embed assets/SKILL.md
var SkillMarkdown string

//go:embed assets/references/tools.md
var ToolsMarkdown string

type TargetDef struct {
	ID            string
	Label         string
	DetectDir     func(home string) string
	SkillDir      func(home string) string
	AlwaysInstall bool
}

var Targets = []TargetDef{
	{
		ID:            "agents",
		Label:         "Universal Agent Skills (~/.agents/skills)",
		DetectDir:     func(h string) string { return filepath.Join(h, ".agents") },
		SkillDir:      func(h string) string { return filepath.Join(h, ".agents", "skills", SkillName) },
		AlwaysInstall: true,
	},
	{
		ID:            "claude",
		Label:         "Claude Code (~/.claude/skills)",
		DetectDir:     func(h string) string { return filepath.Join(h, ".claude") },
		SkillDir:      func(h string) string { return filepath.Join(h, ".claude", "skills", SkillName) },
		AlwaysInstall: false,
	},
	{
		ID:            "codex",
		Label:         "Codex CLI (~/.codex/skills)",
		DetectDir:     func(h string) string { return filepath.Join(h, ".codex") },
		SkillDir:      func(h string) string { return filepath.Join(h, ".codex", "skills", SkillName) },
		AlwaysInstall: false,
	},
	{
		ID:            "cursor",
		Label:         "Cursor (~/.cursor/skills)",
		DetectDir:     func(h string) string { return filepath.Join(h, ".cursor") },
		SkillDir:      func(h string) string { return filepath.Join(h, ".cursor", "skills", SkillName) },
		AlwaysInstall: false,
	},
	{
		ID:            "opencode",
		Label:         "OpenCode (~/.config/opencode/skills)",
		DetectDir:     func(h string) string { return filepath.Join(h, ".config", "opencode") },
		SkillDir:      func(h string) string { return filepath.Join(h, ".config", "opencode", "skills", SkillName) },
		AlwaysInstall: false,
	},
	{
		ID:            "gemini",
		Label:         "Gemini CLI & Antigravity (~/.gemini/skills)",
		DetectDir:     func(h string) string { return filepath.Join(h, ".gemini") },
		SkillDir:      func(h string) string { return filepath.Join(h, ".gemini", "skills", SkillName) },
		AlwaysInstall: false,
	},
	{
		ID:            "qwen",
		Label:         "Qwen Code (~/.qwen/skills)",
		DetectDir:     func(h string) string { return filepath.Join(h, ".qwen") },
		SkillDir:      func(h string) string { return filepath.Join(h, ".qwen", "skills", SkillName) },
		AlwaysInstall: false,
	},
	{
		ID:            "workbuddy",
		Label:         "WorkBuddy (~/.workbuddy/skills)",
		DetectDir:     func(h string) string { return filepath.Join(h, ".workbuddy") },
		SkillDir:      func(h string) string { return filepath.Join(h, ".workbuddy", "skills", SkillName) },
		AlwaysInstall: false,
	},
	{
		ID:            "codebuddy",
		Label:         "CodeBuddy (~/.codebuddy/skills)",
		DetectDir:     func(h string) string { return filepath.Join(h, ".codebuddy") },
		SkillDir:      func(h string) string { return filepath.Join(h, ".codebuddy", "skills", SkillName) },
		AlwaysInstall: false,
	},
	{
		ID:            "pi",
		Label:         "Pi (~/.pi/agent/skills)",
		DetectDir:     func(h string) string { return filepath.Join(h, ".pi", "agent") },
		SkillDir:      func(h string) string { return filepath.Join(h, ".pi", "agent", "skills", SkillName) },
		AlwaysInstall: false,
	},
	{
		ID:            "omp",
		Label:         "Oh My Pi (~/.omp/agent/skills)",
		DetectDir:     func(h string) string { return filepath.Join(h, ".omp") },
		SkillDir:      func(h string) string { return filepath.Join(h, ".omp", "agent", "skills", SkillName) },
		AlwaysInstall: false,
	},
	{
		ID:            "kimi",
		Label:         "Kimi Code (~/.kimi-code/skills)",
		DetectDir:     func(h string) string { return filepath.Join(h, ".kimi-code") },
		SkillDir:      func(h string) string { return filepath.Join(h, ".kimi-code", "skills", SkillName) },
		AlwaysInstall: false,
	},
	{
		ID:            "copilot",
		Label:         "GitHub Copilot CLI (~/.copilot/skills)",
		DetectDir:     func(h string) string { return filepath.Join(h, ".copilot") },
		SkillDir:      func(h string) string { return filepath.Join(h, ".copilot", "skills", SkillName) },
		AlwaysInstall: false,
	},
}

type TargetStatus struct {
	ID        string `json:"id"`
	Label     string `json:"label"`
	Dir       string `json:"dir"`
	Detected  bool   `json:"detected"`
	Installed bool   `json:"installed"`
	UpToDate  bool   `json:"up_to_date"`
}

type InstallEntry struct {
	ID     string `json:"id"`
	Label  string `json:"label"`
	Dir    string `json:"dir"`
	Status string `json:"status"` // installed | updated | unchanged | would_install | would_update
}

type InstallResult struct {
	SkillName string         `json:"skill_name"`
	DryRun    bool           `json:"dry_run"`
	Entries   []InstallEntry `json:"entries"`
}

type safeSkillFileCheck struct {
	exists  bool
	matches bool
}

// inspectSafeSkillFile checks ancestor safety, regular-file mode, and exact byte length
// before reading so FIFOs, devices, symlinks, or oversized files never block or OOM.
func inspectSafeSkillFile(trustedRoot, filePath, expectedContent string) safeSkillFileCheck {
	if err := assertSafeDirectoryChain(trustedRoot, filepath.Dir(filePath)); err != nil {
		return safeSkillFileCheck{}
	}
	info, err := os.Lstat(filePath)
	if err != nil {
		return safeSkillFileCheck{}
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return safeSkillFileCheck{}
	}
	expectedLen := int64(len(expectedContent))
	if info.Size() != expectedLen {
		return safeSkillFileCheck{exists: true, matches: false}
	}
	f, err := os.Open(filePath)
	if err != nil {
		return safeSkillFileCheck{}
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() || fi.Size() != expectedLen {
		return safeSkillFileCheck{exists: err == nil && fi.Mode().IsRegular(), matches: false}
	}
	buf, err := io.ReadAll(io.LimitReader(f, expectedLen+1))
	if err != nil || int64(len(buf)) != expectedLen {
		return safeSkillFileCheck{exists: true, matches: false}
	}
	return safeSkillFileCheck{exists: true, matches: string(buf) == expectedContent}
}

func dirExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}

func Status(homeDir string) []TargetStatus {
	home := config.ResolveHomeDir(homeDir)
	out := make([]TargetStatus, 0, len(Targets))
	for _, t := range Targets {
		dir := t.SkillDir(home)
		detected := t.AlwaysInstall || dirExists(t.DetectDir(home))
		skillCheck := inspectSafeSkillFile(home, filepath.Join(dir, "SKILL.md"), SkillMarkdown)
		toolsCheck := inspectSafeSkillFile(home, filepath.Join(dir, "references", "tools.md"), ToolsMarkdown)
		out = append(out, TargetStatus{
			ID:        t.ID,
			Label:     t.Label,
			Dir:       dir,
			Detected:  detected,
			Installed: skillCheck.exists,
			UpToDate:  skillCheck.matches && toolsCheck.matches,
		})
	}
	return out
}

func assertSafeSkillPath(targetPath string, expectDir bool) error {
	info, err := os.Lstat(targetPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("refusing to write through symbolic link: %s", targetPath)
	}
	if expectDir && !info.IsDir() {
		return fmt.Errorf("expected directory at skill target path: %s", targetPath)
	}
	if !expectDir && !info.Mode().IsRegular() {
		return fmt.Errorf("expected regular file at skill target path: %s", targetPath)
	}
	return nil
}

func assertSafeDirectoryChain(trustedRoot, targetDir string) error {
	rootAbs, err := filepath.Abs(trustedRoot)
	if err != nil {
		rootAbs = trustedRoot
	}
	targetAbs, err := filepath.Abs(targetDir)
	if err != nil {
		targetAbs = targetDir
	}
	rel, err := filepath.Rel(rootAbs, targetAbs)
	if err != nil || rel == "." || rel == "" || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
		if err := assertSafeSkillPath(filepath.Dir(targetAbs), true); err != nil {
			return err
		}
		return assertSafeSkillPath(targetAbs, true)
	}
	cursor := rootAbs
	for _, seg := range strings.Split(rel, string(filepath.Separator)) {
		if seg == "" || seg == "." {
			continue
		}
		cursor = filepath.Join(cursor, seg)
		if err := assertSafeSkillPath(cursor, true); err != nil {
			return err
		}
	}
	return nil
}

func writeSkillFileAtomically(filePath string, content string) error {
	if err := assertSafeSkillPath(filePath, false); err != nil {
		return err
	}
	dir := filepath.Dir(filePath)
	base := filepath.Base(filePath)
	tmpFile, err := os.CreateTemp(dir, "."+base+".aa-tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmpFile.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmpFile.WriteString(content); err != nil {
		_ = tmpFile.Close()
		return err
	}
	if err := tmpFile.Chmod(0o644); err != nil {
		_ = tmpFile.Close()
		return err
	}
	if err := tmpFile.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, filePath); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func writeSkillDir(id, label, dir, trustedRoot string, dryRun bool) (InstallEntry, error) {
	skillFile := filepath.Join(dir, "SKILL.md")
	refsDir := filepath.Join(dir, "references")
	toolsFile := filepath.Join(refsDir, "tools.md")

	if err := assertSafeDirectoryChain(trustedRoot, refsDir); err != nil {
		return InstallEntry{}, err
	}
	if err := assertSafeSkillPath(skillFile, false); err != nil {
		return InstallEntry{}, err
	}
	if err := assertSafeSkillPath(toolsFile, false); err != nil {
		return InstallEntry{}, err
	}

	skillCheck := inspectSafeSkillFile(trustedRoot, skillFile, SkillMarkdown)
	toolsCheck := inspectSafeSkillFile(trustedRoot, toolsFile, ToolsMarkdown)
	if skillCheck.matches && toolsCheck.matches {
		return InstallEntry{ID: id, Label: label, Dir: dir, Status: "unchanged"}, nil
	}
	existed := skillCheck.exists || toolsCheck.exists
	if dryRun {
		st := "would_install"
		if existed {
			st = "would_update"
		}
		return InstallEntry{ID: id, Label: label, Dir: dir, Status: st}, nil
	}
	if err := os.MkdirAll(refsDir, 0o755); err != nil {
		return InstallEntry{}, err
	}
	if err := assertSafeDirectoryChain(trustedRoot, refsDir); err != nil {
		return InstallEntry{}, err
	}
	if err := writeSkillFileAtomically(skillFile, SkillMarkdown); err != nil {
		return InstallEntry{}, err
	}
	if err := writeSkillFileAtomically(toolsFile, ToolsMarkdown); err != nil {
		return InstallEntry{}, err
	}
	st := "installed"
	if existed {
		st = "updated"
	}
	return InstallEntry{ID: id, Label: label, Dir: dir, Status: st}, nil
}

func Install(homeDir string, targetArgs []string, customDirs []string, dryRun bool) (*InstallResult, error) {
	home := config.ResolveHomeDir(homeDir)
	seen := map[string]bool{}
	entries := make([]InstallEntry, 0)

	addTarget := func(id, label, dir, trustedRoot string) error {
		abs, err := filepath.Abs(dir)
		if err != nil {
			abs = dir
		}
		if seen[abs] {
			return nil
		}
		seen[abs] = true
		entry, err := writeSkillDir(id, label, abs, trustedRoot, dryRun)
		if err != nil {
			return err
		}
		entries = append(entries, entry)
		return nil
	}

	if len(targetArgs) == 0 && len(customDirs) == 0 {
		for _, t := range Targets {
			if t.AlwaysInstall || dirExists(t.DetectDir(home)) {
				if err := addTarget(t.ID, t.Label, t.SkillDir(home), home); err != nil {
					return nil, err
				}
			}
		}
	} else {
		for _, raw := range targetArgs {
			for _, part := range strings.Split(raw, ",") {
				id := strings.ToLower(strings.TrimSpace(part))
				if id == "" {
					continue
				}
				if id == "all" {
					for _, t := range Targets {
						if err := addTarget(t.ID, t.Label, t.SkillDir(home), home); err != nil {
							return nil, err
						}
					}
					continue
				}
				var found *TargetDef
				for i := range Targets {
					if Targets[i].ID == id {
						found = &Targets[i]
						break
					}
				}
				if found == nil {
					names := make([]string, 0, len(Targets)+1)
					names = append(names, "all")
					for _, t := range Targets {
						names = append(names, t.ID)
					}
					return nil, fmt.Errorf("unknown skill target %q (expected %s)", id, strings.Join(names, ", "))
				}
				if err := addTarget(found.ID, found.Label, found.SkillDir(home), home); err != nil {
					return nil, err
				}
			}
		}
		for _, d := range customDirs {
			if strings.TrimSpace(d) == "" {
				continue
			}
			expanded := config.ExpandHome(d, home)
			if err := addTarget("custom", expanded, expanded, filepath.Dir(expanded)); err != nil {
				return nil, err
			}
		}
	}

	return &InstallResult{
		SkillName: SkillName,
		DryRun:    dryRun,
		Entries:   entries,
	}, nil
}

func FormatStatus(items []TargetStatus, st format.Style) string {
	var b strings.Builder
	b.WriteString("Agents Anywhere skill installation status:\n")
	for i, t := range items {
		state := "not installed"
		if t.Installed {
			if t.UpToDate {
				state = "up_to_date"
			} else {
				state = "outdated"
			}
		}
		det := ""
		if !t.Detected {
			det = " (agent not detected)"
		}
		fmt.Fprintf(&b, "%d. %s [%s]%s — %s\n", i+1, st.Bold(t.ID), st.Status(state), st.Dim(det), config.TildePath(t.Dir, st.HomeDir))
	}
	b.WriteString("Next: `orches skill install` to install or update for all detected agents.\n")
	return b.String()
}

func FormatInstall(res *InstallResult, st format.Style) string {
	var b strings.Builder
	verb := "Installed/checked"
	if res.DryRun {
		verb = "Dry-run for"
	}
	fmt.Fprintf(&b, "%s skill %q across %d target(s):\n", verb, res.SkillName, len(res.Entries))
	for i, e := range res.Entries {
		fmt.Fprintf(&b, "%d. %s [%s] — %s\n", i+1, st.Bold(e.ID), st.Status(e.Status), config.TildePath(e.Dir, st.HomeDir))
	}
	return b.String()
}
