package skill

import (
	_ "embed"
	"fmt"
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

func readFileString(p string) (string, bool) {
	b, err := os.ReadFile(p)
	if err != nil {
		return "", false
	}
	return string(b), true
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
		curSkill, hasSkill := readFileString(filepath.Join(dir, "SKILL.md"))
		curTools, _ := readFileString(filepath.Join(dir, "references", "tools.md"))
		out = append(out, TargetStatus{
			ID:        t.ID,
			Label:     t.Label,
			Dir:       dir,
			Detected:  detected,
			Installed: hasSkill,
			UpToDate:  hasSkill && curSkill == SkillMarkdown && curTools == ToolsMarkdown,
		})
	}
	return out
}

func writeSkillDir(id, label, dir string, dryRun bool) (InstallEntry, error) {
	skillFile := filepath.Join(dir, "SKILL.md")
	refsDir := filepath.Join(dir, "references")
	toolsFile := filepath.Join(refsDir, "tools.md")

	prevSkill, hasSkill := readFileString(skillFile)
	prevTools, hasTools := readFileString(toolsFile)
	if hasSkill && prevSkill == SkillMarkdown && hasTools && prevTools == ToolsMarkdown {
		return InstallEntry{ID: id, Label: label, Dir: dir, Status: "unchanged"}, nil
	}
	existed := hasSkill || hasTools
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
	if err := os.WriteFile(skillFile, []byte(SkillMarkdown), 0o644); err != nil {
		return InstallEntry{}, err
	}
	if err := os.WriteFile(toolsFile, []byte(ToolsMarkdown), 0o644); err != nil {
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

	addTarget := func(id, label, dir string) error {
		abs, err := filepath.Abs(dir)
		if err != nil {
			abs = dir
		}
		if seen[abs] {
			return nil
		}
		seen[abs] = true
		entry, err := writeSkillDir(id, label, abs, dryRun)
		if err != nil {
			return err
		}
		entries = append(entries, entry)
		return nil
	}

	if len(targetArgs) == 0 && len(customDirs) == 0 {
		for _, t := range Targets {
			if t.AlwaysInstall || dirExists(t.DetectDir(home)) {
				if err := addTarget(t.ID, t.Label, t.SkillDir(home)); err != nil {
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
						if err := addTarget(t.ID, t.Label, t.SkillDir(home)); err != nil {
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
					return nil, fmt.Errorf("unknown skill target %q (expected all, agents, claude, codex, cursor, or opencode)", id)
				}
				if err := addTarget(found.ID, found.Label, found.SkillDir(home)); err != nil {
					return nil, err
				}
			}
		}
		for _, d := range customDirs {
			if strings.TrimSpace(d) == "" {
				continue
			}
			expanded := config.ExpandHome(d, home)
			if err := addTarget("custom", expanded, expanded); err != nil {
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
