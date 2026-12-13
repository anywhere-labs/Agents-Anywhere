package format

import (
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
