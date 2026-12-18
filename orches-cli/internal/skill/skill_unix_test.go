//go:build !windows

package skill

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestStatusDoesNotBlockOnFifoSkillFile(t *testing.T) {
	root := t.TempDir()
	home := filepath.Join(root, "home")
	dest := filepath.Join(home, ".agents", "skills", SkillName)
	if err := os.MkdirAll(dest, 0o755); err != nil {
		t.Fatal(err)
	}
	fifoPath := filepath.Join(dest, "SKILL.md")
	if err := syscall.Mkfifo(fifoPath, 0o644); err != nil {
		t.Fatal(err)
	}

	done := make(chan []TargetStatus, 1)
	go func() {
		done <- Status(home)
	}()

	select {
	case statuses := <-done:
		for _, st := range statuses {
			if st.ID == "agents" {
				if st.Installed || st.UpToDate {
					t.Fatalf("FIFO SKILL.md should not report installed/upToDate: %+v", st)
				}
				return
			}
		}
		t.Fatalf("expected agents target in status")
	case <-time.After(1 * time.Second):
		t.Fatalf("Status() blocked on FIFO SKILL.md")
	}
}
