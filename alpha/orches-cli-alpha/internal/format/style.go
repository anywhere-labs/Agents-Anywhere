package format

import (
	"fmt"
	"math"
	"strings"
	"time"
)

// Style controls optional TTY colorization (strictly disabled when piped or NO_COLOR is set).
type Style struct {
	Color   bool
	HomeDir string
}

func ResolveStyle(isTTY bool, envLookup func(string) string, homeDir string) Style {
	if !isTTY {
		return Style{Color: false, HomeDir: homeDir}
	}
	if envLookup != nil {
		if v := envLookup("NO_COLOR"); v != "" {
			return Style{Color: false, HomeDir: homeDir}
		}
		if envLookup("TERM") == "dumb" {
			return Style{Color: false, HomeDir: homeDir}
		}
	}
	return Style{Color: true, HomeDir: homeDir}
}

func (s Style) ansi(code, text string) string {
	if !s.Color || text == "" {
		return text
	}
	return "\x1b[" + code + "m" + text + "\x1b[0m"
}

func (s Style) Bold(t string) string   { return s.ansi("1", t) }
func (s Style) Dim(t string) string    { return s.ansi("2", t) }
func (s Style) Red(t string) string    { return s.ansi("31", t) }
func (s Style) Green(t string) string  { return s.ansi("32", t) }
func (s Style) Yellow(t string) string { return s.ansi("33", t) }
func (s Style) Cyan(t string) string   { return s.ansi("36", t) }

func (s Style) Status(state string) string {
	switch strings.ToLower(state) {
	case "online", "ready", "idle", "cloud", "installed", "up_to_date", "completed", "authenticated":
		return s.Green(state)
	case "running", "waiting", "local", "updated", "outdated", "starting":
		return s.Yellow(state)
	case "error", "offline", "unconfigured", "failed", "read_only":
		return s.Red(state)
	default:
		return s.Dim(state)
	}
}

func FormatBytes(n int64) string {
	if n < 0 {
		return "-"
	}
	if n < 1024 {
		return fmt.Sprintf("%d B", n)
	}
	if n < 1024*1024 {
		return fmt.Sprintf("%.1f KiB", float64(n)/1024)
	}
	if n < 1024*1024*1024 {
		return fmt.Sprintf("%.1f MiB", float64(n)/(1024*1024))
	}
	return fmt.Sprintf("%.2f GiB", float64(n)/(1024*1024*1024))
}

func FormatShortTime(raw any) string {
	var t time.Time
	switch v := raw.(type) {
	case string:
		v = strings.TrimSpace(v)
		if v == "" {
			return "-"
		}
		var err error
		for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02 15:04:05Z07:00"} {
			if parsed, e := time.Parse(layout, v); e == nil {
				t = parsed
				err = nil
				break
			} else {
				err = e
			}
		}
		if err != nil {
			return v
		}
	case float64:
		if math.IsNaN(v) || v <= 0 {
			return "-"
		}
		t = time.UnixMilli(int64(v))
	case int64:
		if v <= 0 {
			return "-"
		}
		t = time.UnixMilli(v)
	default:
		return "-"
	}

	diff := int64(time.Since(t).Seconds())
	if diff < 0 {
		return t.UTC().Format("2006-01-02 15:04")
	}
	if diff < 60 {
		return fmt.Sprintf("%ds ago", diff)
	}
	if diff < 3600 {
		return fmt.Sprintf("%dm ago", diff/60)
	}
	if diff < 86400 {
		return fmt.Sprintf("%dh ago", diff/3600)
	}
	if diff < 7*86400 {
		return fmt.Sprintf("%dd ago", diff/86400)
	}
	return t.UTC().Format("2006-01-02")
}

func Truncate(text string, maxRunes int) string {
	clean := strings.Join(strings.Fields(text), " ")
	runes := []rune(clean)
	if len(runes) <= maxRunes || maxRunes <= 1 {
		return clean
	}
	return string(runes[:maxRunes-1]) + "…"
}

func ShortID(id string) string {
	if len(id) <= 12 {
		return id
	}
	return id[:8]
}

// ShortSessionID shortens long composite UUID session IDs (`agent:d916ffa1-...` -> `agent:d916ffa1`)
// while preserving short/human IDs (suffix <= 12 chars) verbatim.
func ShortSessionID(id string) string {
	if idx := strings.IndexByte(id, ':'); idx >= 0 {
		prefix := id[:idx+1]
		rest := id[idx+1:]
		if len(rest) <= 12 {
			return id
		}
		return prefix + rest[:8]
	}
	return ShortID(id)
}
