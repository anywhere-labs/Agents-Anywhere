package format

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestOptionalQuestionsDoNotHideFollowUps(t *testing.T) {
	question := map[string]any{"id": "q1", "title": "Which database?", "blocking": false}
	session := map[string]any{"id": "codex:live", "status": "running"}
	snapshot := map[string]any{"session": session, "pending_interactions": []any{question}}
	out := SessionTranscript(snapshot, Style{})
	if strings.Contains(out, "Action required") || !strings.Contains(out, "orches sessions wait codex:live") ||
		!strings.Contains(out, "orches sessions approve codex:live q1") {
		t.Fatalf("expected an optional question and the running hint:\n%s", out)
	}
	session["status"] = "idle"
	if out = SessionTranscript(snapshot, Style{}); !strings.Contains(out, "orches sessions send codex:live") {
		t.Fatalf("expected the idle follow-up hint:\n%s", out)
	}
	snapshot["pending_interactions"] = []any{question, map[string]any{"id": "legacy"}}
	out = SessionTranscript(snapshot, Style{})
	if !strings.Contains(out, "Action required") || !strings.Contains(out, "Which database? (can respond later)") ||
		strings.Contains(out, "orches sessions send codex:live") {
		t.Fatalf("expected only the legacy approval to block:\n%s", out)
	}
}

func TestSessionTranscriptReadOnlyVsTurnRunning(t *testing.T) {
	st := Style{Color: false}

	t.Run("running session with queue and steer is not read-only and shows delivery hint", func(t *testing.T) {
		out := SessionTranscript(map[string]any{
			"session": map[string]any{
				"id":                   "antigravity:sess-1",
				"device_id":            "dev-1",
				"title":                "Live task",
				"agent":                "antigravity",
				"status":               "running",
				"available_deliveries": []any{"queue", "steer"},
			},
			"turns": []any{
				map[string]any{
					"seq":    1,
					"status": "running",
					"items":  []any{map[string]any{"type": "user", "text": "Build project"}},
				},
			},
		}, st)

		if strings.Contains(out, "Read-only") || strings.Contains(out, "Constraint:") {
			t.Fatalf("running session must not show Read-only constraint:\n%s", out)
		}
		if !strings.Contains(out, "--delivery queue|steer") {
			t.Fatalf("expected queue|steer delivery hint for running session:\n%s", out)
		}
		if !strings.Contains(out, "orches sessions wait antigravity:sess-1") {
			t.Fatalf("expected wait hint for running session:\n%s", out)
		}
	})

	t.Run("running ACP session with queue only hints --delivery queue", func(t *testing.T) {
		out := SessionTranscript(map[string]any{
			"session": map[string]any{
				"id":                   "opencode:sess-2",
				"title":                "ACP run",
				"agent":                "opencode",
				"status":               "running",
				"available_deliveries": []any{"queue"},
			},
			"turns": []any{},
		}, st)

		if strings.Contains(out, "Read-only") {
			t.Fatalf("running ACP session must not show Read-only:\n%s", out)
		}
		if !strings.Contains(out, "--delivery queue` while running") {
			t.Fatalf("expected --delivery queue hint:\n%s", out)
		}
	})

	t.Run("legacy server read_only_reason=turn_running is suppressed defensively", func(t *testing.T) {
		out := SessionTranscript(map[string]any{
			"session": map[string]any{
				"id":               "antigravity:legacy-run",
				"title":            "Legacy running",
				"agent":            "antigravity",
				"status":           "running",
				"read_only":        true,
				"read_only_reason": "turn_running",
			},
			"turns": []any{},
		}, st)

		if strings.Contains(out, "Read-only") || strings.Contains(out, "do not send new messages") {
			t.Fatalf("legacy turn_running read_only must be suppressed:\n%s", out)
		}
		if !strings.Contains(out, "orches sessions wait antigravity:legacy-run") {
			t.Fatalf("expected wait hint when running:\n%s", out)
		}
	})

	t.Run("true writer lock still renders Constraint and omits send hint", func(t *testing.T) {
		out := SessionTranscript(map[string]any{
			"session": map[string]any{
				"id":               "codex:locked-1",
				"title":            "Locked thread",
				"agent":            "codex",
				"status":           "idle",
				"read_only":        true,
				"read_only_reason": "locked_by_other_writer",
			},
			"turns": []any{},
		}, st)

		if !strings.Contains(out, "Constraint: Read-only (locked_by_other_writer) — do not send new messages to this session.") {
			t.Fatalf("expected read-only constraint for locked session:\n%s", out)
		}
		if strings.Contains(out, "orches sessions send") {
			t.Fatalf("locked read-only session must not suggest sessions send:\n%s", out)
		}
	})

	t.Run("timed out wait_session includes queue delivery option when available", func(t *testing.T) {
		out := SessionTranscript(map[string]any{
			"session": map[string]any{
				"id":                   "antigravity:sess-timeout",
				"title":                "Long build",
				"agent":                "antigravity",
				"status":               "running",
				"available_deliveries": []any{"queue", "steer"},
			},
			"timed_out":      true,
			"waited_seconds": 30,
			"turns":          []any{},
		}, st)

		if !strings.Contains(out, "Timed out: Still running after waiting 30s.") {
			t.Fatalf("missing timeout banner:\n%s", out)
		}
		if !strings.Contains(out, "--delivery queue") {
			t.Fatalf("expected --delivery queue hint on timeout:\n%s", out)
		}
	})
}

func TestShortSessionIDAndSlimTranscript(t *testing.T) {
	if got := ShortSessionID("antigravity:d916ffa1-e0f3-46f2-8df5-4aa01d95b54e"); got != "antigravity:d916ffa1" {
		t.Fatalf("expected 8-char prefix after ':', got %q", got)
	}
	if got := ShortSessionID("codex:live"); got != "codex:live" {
		t.Fatalf("expected short composite ID unchanged, got %q", got)
	}
	if got := ShortSessionID("antigravity:sess-local-1"); got != "antigravity:sess-local-1" {
		t.Fatalf("expected 12-char suffix unchanged, got %q", got)
	}

	out := SessionTranscript(map[string]any{
		"session": map[string]any{
			"id":          "antigravity:d916ffa1-e0f3-46f2-8df5-4aa01d95b54e",
			"device_id":   "11111111-1111-4111-8111-111111111111",
			"device_name": "mac",
			"handle":      "s1",
			"title":       "aa 全站",
			"agent":       "antigravity",
			"status":      "idle",
		},
		"turns": []any{},
	}, Style{Color: false})

	lines := strings.Split(out, "\n")
	if len(lines) < 2 {
		t.Fatalf("expected header + Link line:\n%s", out)
	}
	if !strings.Contains(lines[0], "session: s1 (antigravity:d916ffa1), device: mac") {
		t.Fatalf("expected slim header with handle and device name:\n%s", out)
	}
	if strings.Contains(lines[0], "d916ffa1-e0f3-46f2") {
		t.Fatalf("header line should not echo full UUID:\n%s", lines[0])
	}
	wantLink := "Link: aa://sessions/11111111-1111-4111-8111-111111111111/antigravity%3Ad916ffa1-e0f3-46f2-8df5-4aa01d95b54e"
	if lines[1] != wantLink {
		t.Fatalf("expected canonical Link line %q, got %q", wantLink, lines[1])
	}
	if !strings.Contains(out, "`orches sessions send s1 \"<message>\" --wait`") {
		t.Fatalf("expected Next hint to use short handle s1:\n%s", out)
	}
}

func TestNavLinkHelpersAndFormatting(t *testing.T) {
	// Verify byte-for-byte parity against shared SSOT encoding vectors (`contracts/aa-v3/nav-links.json`).
	rawContract, err := os.ReadFile(filepath.Join("..", "..", "..", "contracts", "aa-v3", "nav-links.json"))
	if err != nil {
		t.Fatalf("read shared nav-links.json contract: %v", err)
	}
	var contract struct {
		Vectors struct {
			SessionEncoding []struct {
				DeviceID  string  `json:"deviceId"`
				SessionID string  `json:"sessionId"`
				Expected  *string `json:"expected"`
			} `json:"sessionEncoding"`
		} `json:"vectors"`
	}
	if err := json.Unmarshal(rawContract, &contract); err != nil {
		t.Fatalf("parse shared nav-links.json contract: %v", err)
	}
	if len(contract.Vectors.SessionEncoding) < 8 {
		t.Fatalf("expected >=8 shared sessionEncoding vectors, got %d", len(contract.Vectors.SessionEncoding))
	}
	for _, vec := range contract.Vectors.SessionEncoding {
		got := SessionNavLink(vec.DeviceID, vec.SessionID)
		want := ""
		if vec.Expected != nil {
			want = *vec.Expected
		}
		if got != want {
			t.Fatalf("SessionNavLink(%q, %q) = %q, want %q", vec.DeviceID, vec.SessionID, got, want)
		}
	}

	if got := SessionNavLink("dev-1", "codex:01a289"); got != "aa://sessions/dev-1/codex%3A01a289" {
		t.Fatalf("unexpected SessionNavLink: %q", got)
	}
	if got := DeviceNavLink("dev-1"); got != "aa://devices/dev-1" {
		t.Fatalf("unexpected DeviceNavLink: %q", got)
	}
	if got := SessionNavLink("..", "codex:1"); got != "" {
		t.Fatalf("expected traversal deviceID rejected, got %q", got)
	}
	if got := SessionNavLink("dev-1", "bad/id"); got != "" {
		t.Fatalf("expected slash sessionID rejected, got %q", got)
	}

	devOut := Devices(map[string]any{
		"devices": []any{
			map[string]any{"id": "dev-mac", "name": "MacBook", "platform": "macos", "presence": "online"},
		},
	}, Style{Color: false})
	if !strings.Contains(devOut, "aa://devices/dev-mac") {
		t.Fatalf("expected Devices output to include aa://devices link:\n%s", devOut)
	}

	sessOut := Sessions(map[string]any{
		"sessions": []any{
			map[string]any{
				"id":          "codex:01a289",
				"device_id":   "dev-mac",
				"device_name": "MacBook",
				"handle":      "s1",
				"title":       "aa 审查",
				"agent":       "codex",
				"state":       "idle",
			},
		},
	}, Style{Color: false})
	if !strings.Contains(sessOut, "aa://sessions/dev-mac/codex%3A01a289") {
		t.Fatalf("expected Sessions output to include aa://sessions link:\n%s", sessOut)
	}
}
