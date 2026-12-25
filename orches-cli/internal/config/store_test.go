package config

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestCrossDeviceSameSessionIDCompositeKeys(t *testing.T) {
	dataDir := t.TempDir()
	devA := "11111111-1111-4111-8111-111111111111"
	devB := "22222222-2222-4222-8222-222222222222"
	sharedSID := "codex:copy"

	// Registering identical native sessionId on two devices produces distinct handles.
	hA := UpsertSessionsCache(dataDir, []SessionCacheUpsert{{
		SessionID:  sharedSID,
		DeviceID:   devA,
		DeviceName: "mac",
		Title:      "Copy on Mac",
		Agent:      "codex",
	}})
	hB := UpsertSessionsCache(dataDir, []SessionCacheUpsert{{
		SessionID:  sharedSID,
		DeviceID:   devB,
		DeviceName: "gpu-box",
		Title:      "Copy on GPU",
		Agent:      "codex",
	}})
	if len(hA) != 1 || hA[0] != "s1" {
		t.Fatalf("expected s1 for Device A, got %v", hA)
	}
	if len(hB) != 1 || hB[0] != "s2" {
		t.Fatalf("expected s2 for Device B, got %v", hB)
	}

	// Reverse handle lookup returns the exact bound (deviceId, sessionId).
	ref1, ok := LookupSessionByHandle(dataDir, "s1")
	if !ok || ref1.DeviceID != devA || ref1.SessionID != sharedSID || ref1.Handle != "s1" || ref1.DeviceName != "mac" {
		t.Fatalf("unexpected s1 lookup: ok=%v ref=%+v", ok, ref1)
	}
	ref2, ok := LookupSessionByHandle(dataDir, "s2")
	if !ok || ref2.DeviceID != devB || ref2.SessionID != sharedSID || ref2.Handle != "s2" || ref2.DeviceName != "gpu-box" {
		t.Fatalf("unexpected s2 lookup: ok=%v ref=%+v", ok, ref2)
	}

	// Device-scoped exact lookup succeeds unambiguously for each device.
	onA, ok := LookupCachedSessionOnDevice(dataDir, devA, sharedSID)
	if !ok || onA.Handle != "s1" || onA.DeviceID != devA {
		t.Fatalf("expected devA hit s1, got ok=%v ref=%+v", ok, onA)
	}
	onB, ok := LookupCachedSessionOnDevice(dataDir, devB, sharedSID)
	if !ok || onB.Handle != "s2" || onB.DeviceID != devB {
		t.Fatalf("expected devB hit s2, got ok=%v ref=%+v", ok, onB)
	}

	// Bare sessionId lookup reports both devices and legacy single-entry LookupCachedSession refuses to guess.
	byID := LookupCachedSessionsByID(dataDir, sharedSID)
	if len(byID) != 2 {
		t.Fatalf("expected 2 devices for bare sessionId, got %+v", byID)
	}
	if ref, ok := LookupCachedSession(dataDir, sharedSID); ok {
		t.Fatalf("expected ambiguous bare LookupCachedSession to return false, got %+v", ref)
	}

	// Recording a list with both devices preserves handles and 1-based list indices cleanly.
	listHandles := RecordSessionList(dataDir, 0, []SessionCacheUpsert{
		{SessionID: sharedSID, DeviceID: devA, DeviceName: "mac", Title: "Copy on Mac", Agent: "codex"},
		{SessionID: sharedSID, DeviceID: devB, DeviceName: "gpu-box", Title: "Copy on GPU", Agent: "codex"},
	})
	if len(listHandles) != 2 || listHandles[0] != "s1" || listHandles[1] != "s2" {
		t.Fatalf("expected stable [s1 s2] on RecordSessionList, got %v", listHandles)
	}
	idx1, ok := LookupSessionByListIndex(dataDir, 1)
	if !ok || idx1.DeviceID != devA || idx1.SessionID != sharedSID || idx1.Handle != "s1" {
		t.Fatalf("unexpected list index 1: ok=%v ref=%+v", ok, idx1)
	}
	idx2, ok := LookupSessionByListIndex(dataDir, 2)
	if !ok || idx2.DeviceID != devB || idx2.SessionID != sharedSID || idx2.Handle != "s2" {
		t.Fatalf("unexpected list index 2: ok=%v ref=%+v", ok, idx2)
	}

	// RecordLastSession binds last_session to the exact (deviceId, sessionId, handle).
	lastA := RecordLastSession(dataDir, SessionCacheUpsert{
		SessionID: sharedSID,
		DeviceID:  devA,
	})
	if lastA.DeviceID != devA || lastA.Handle != "s1" {
		t.Fatalf("unexpected RecordLastSession for devA: %+v", lastA)
	}
	gotLast, ok := LookupLastSession(dataDir)
	if !ok || gotLast.DeviceID != devA || gotLast.Handle != "s1" || gotLast.Title != "Copy on Mac" {
		t.Fatalf("unexpected LookupLastSession for devA: ok=%v ref=%+v", ok, gotLast)
	}

	lastB := RecordLastSession(dataDir, SessionCacheUpsert{
		SessionID: sharedSID,
		DeviceID:  devB,
	})
	if lastB.DeviceID != devB || lastB.Handle != "s2" {
		t.Fatalf("unexpected RecordLastSession for devB: %+v", lastB)
	}
	gotLast, ok = LookupLastSession(dataDir)
	if !ok || gotLast.DeviceID != devB || gotLast.Handle != "s2" || gotLast.Title != "Copy on GPU" {
		t.Fatalf("unexpected LookupLastSession for devB: ok=%v ref=%+v", ok, gotLast)
	}
}

func TestLegacyV1CacheMigrationPreservesHandlesAndSeparatesDevices(t *testing.T) {
	dataDir := t.TempDir()
	devA := "11111111-1111-4111-8111-111111111111"
	devB := "22222222-2222-4222-8222-222222222222"
	now := time.Now().UnixMilli()

	// Seed a legacy v1 orches-cache.json keyed by bare sessionId (without session_id inside values).
	legacy := map[string]any{
		"v":               1,
		"next_handle_seq": 2,
		"sessions": map[string]any{
			"codex:copy": map[string]any{
				"device_id":     devA,
				"device_name":   "mac",
				"title":         "Legacy Mac Copy",
				"agent":         "codex",
				"handle":        "s1",
				"updated_at_ms": now,
			},
		},
		"last_session": map[string]any{
			"session_id":    "codex:copy",
			"device_id":     devA,
			"device_name":   "mac",
			"title":         "Legacy Mac Copy",
			"agent":         "codex",
			"handle":        "s1",
			"updated_at_ms": now,
		},
		"last_list": map[string]any{
			"updated_at_ms": now,
			"offset":        0,
			"items": []map[string]any{{
				"index":       1,
				"session_id":  "codex:copy",
				"device_id":   devA,
				"device_name": "mac",
				"title":       "Legacy Mac Copy",
				"agent":       "codex",
				"handle":      "s1",
			}},
		},
	}
	raw, err := json.Marshal(legacy)
	if err != nil {
		t.Fatalf("marshal legacy cache: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, OrchesCacheFile), raw, 0o600); err != nil {
		t.Fatalf("write legacy cache: %v", err)
	}

	// Read-only lookups work immediately on the legacy v1 file.
	ref, ok := LookupSessionByHandle(dataDir, "s1")
	if !ok || ref.DeviceID != devA || ref.SessionID != "codex:copy" || ref.Handle != "s1" {
		t.Fatalf("legacy s1 lookup failed: ok=%v ref=%+v", ok, ref)
	}
	last, ok := LookupLastSession(dataDir)
	if !ok || last.DeviceID != devA || last.SessionID != "codex:copy" || last.Handle != "s1" {
		t.Fatalf("legacy last_session lookup failed: ok=%v ref=%+v", ok, last)
	}
	idx1, ok := LookupSessionByListIndex(dataDir, 1)
	if !ok || idx1.DeviceID != devA || idx1.SessionID != "codex:copy" || idx1.Handle != "s1" {
		t.Fatalf("legacy list index lookup failed: ok=%v ref=%+v", ok, idx1)
	}

	// Registering the same sessionId on Device B migrates v1->v2 without overwriting Device A.
	hB := UpsertSessionsCache(dataDir, []SessionCacheUpsert{{
		SessionID:  "codex:copy",
		DeviceID:   devB,
		DeviceName: "gpu-box",
		Title:      "New GPU Copy",
		Agent:      "codex",
	}})
	if len(hB) != 1 || hB[0] != "s2" {
		t.Fatalf("expected s2 for Device B after v1 migration, got %v", hB)
	}

	ref1, ok1 := LookupSessionByHandle(dataDir, "s1")
	ref2, ok2 := LookupSessionByHandle(dataDir, "s2")
	if !ok1 || ref1.DeviceID != devA || ref1.SessionID != "codex:copy" {
		t.Fatalf("migrated s1 corrupted: ok=%v ref=%+v", ok1, ref1)
	}
	if !ok2 || ref2.DeviceID != devB || ref2.SessionID != "codex:copy" {
		t.Fatalf("new s2 corrupted: ok=%v ref=%+v", ok2, ref2)
	}

	// Verify on-disk file upgraded cleanly to v2 with composite keys.
	onDiskRaw, err := os.ReadFile(filepath.Join(dataDir, OrchesCacheFile))
	if err != nil {
		t.Fatalf("read migrated cache: %v", err)
	}
	var persisted LookupCache
	if err := json.Unmarshal(onDiskRaw, &persisted); err != nil {
		t.Fatalf("unmarshal migrated cache: %v", err)
	}
	if persisted.V != LookupCacheVersion {
		t.Fatalf("expected persisted cache version %d, got %d", LookupCacheVersion, persisted.V)
	}
	if _, ok := persisted.Sessions[SessionCacheKey(devA, "codex:copy")]; !ok {
		t.Fatalf("expected composite key for devA in persisted cache")
	}
	if _, ok := persisted.Sessions[SessionCacheKey(devB, "codex:copy")]; !ok {
		t.Fatalf("expected composite key for devB in persisted cache")
	}
}

func TestStaleAndCorruptLockRecovery(t *testing.T) {
	t.Run("reclaims lock held by dead PID on same host", func(t *testing.T) {
		dataDir := t.TempDir()
		hostname, _ := os.Hostname()
		stale := cacheLockRecord{
			V:           1,
			PID:         99999991,
			Hostname:    strings.TrimSpace(hostname),
			Nonce:       "dead-nonce-1",
			CreatedAtMs: time.Now().UnixMilli(),
		}
		raw, _ := json.Marshal(stale)
		lockPath := filepath.Join(dataDir, OrchesCacheLockFile)
		if err := os.WriteFile(lockPath, raw, 0o600); err != nil {
			t.Fatalf("write stale lock: %v", err)
		}

		cacheLockOptsMu.Lock()
		prev := cacheLockOpts
		cacheLockOpts.IsPIDAlive = func(pid int) bool { return pid != 99999991 }
		cacheLockOptsMu.Unlock()
		t.Cleanup(func() {
			cacheLockOptsMu.Lock()
			cacheLockOpts = prev
			cacheLockOptsMu.Unlock()
		})

		handles := UpsertSessionsCache(dataDir, []SessionCacheUpsert{{
			SessionID: "codex:recovered-1",
			DeviceID:  "dev-a",
		}})
		if len(handles) != 1 || handles[0] != "s1" {
			t.Fatalf("expected s1 after dead-PID reclaim, got %v", handles)
		}
		if _, err := os.Stat(lockPath); !os.IsNotExist(err) {
			t.Fatalf("expected lock file cleaned up after release, stat err=%v", err)
		}
	})

	t.Run("reclaims old corrupt lockfile after grace period", func(t *testing.T) {
		dataDir := t.TempDir()
		lockPath := filepath.Join(dataDir, OrchesCacheLockFile)
		if err := os.WriteFile(lockPath, []byte("{corrupt"), 0o600); err != nil {
			t.Fatalf("write corrupt lock: %v", err)
		}
		oldTime := time.Now().Add(-10 * time.Second)
		_ = os.Chtimes(lockPath, oldTime, oldTime)

		handles := UpsertSessionsCache(dataDir, []SessionCacheUpsert{{
			SessionID: "codex:recovered-2",
			DeviceID:  "dev-a",
		}})
		if len(handles) != 1 || handles[0] != "s1" {
			t.Fatalf("expected s1 after corrupt-lock reclaim, got %v", handles)
		}
	})
}

func TestPersistenceFailureNeverReturnsUnconfirmedHandle(t *testing.T) {
	t.Run("lock acquisition timeout omits unconfirmed handles and preserves live peer lock", func(t *testing.T) {
		dataDir := t.TempDir()
		hostname, _ := os.Hostname()
		live := cacheLockRecord{
			V:           1,
			PID:         os.Getpid(),
			Hostname:    strings.TrimSpace(hostname),
			Nonce:       "live-peer-nonce",
			CreatedAtMs: time.Now().UnixMilli(),
		}
		raw, _ := json.Marshal(live)
		lockPath := filepath.Join(dataDir, OrchesCacheLockFile)
		if err := os.WriteFile(lockPath, raw, 0o600); err != nil {
			t.Fatalf("write live peer lock: %v", err)
		}

		cacheLockOptsMu.Lock()
		prev := cacheLockOpts
		cacheLockOpts.AcquireTimeout = 80 * time.Millisecond
		cacheLockOptsMu.Unlock()
		t.Cleanup(func() {
			cacheLockOptsMu.Lock()
			cacheLockOpts = prev
			cacheLockOptsMu.Unlock()
		})

		hUpsert := UpsertSessionsCache(dataDir, []SessionCacheUpsert{{SessionID: "codex:new-1", DeviceID: "dev-a"}})
		if len(hUpsert) != 1 || hUpsert[0] != "" {
			t.Fatalf("expected empty unconfirmed handle on lock timeout, got %v", hUpsert)
		}
		hList := RecordSessionList(dataDir, 0, []SessionCacheUpsert{{SessionID: "codex:new-2", DeviceID: "dev-a"}})
		if len(hList) != 1 || hList[0] != "" {
			t.Fatalf("expected empty handle from RecordSessionList on lock timeout, got %v", hList)
		}
		last := RecordLastSession(dataDir, SessionCacheUpsert{SessionID: "codex:new-3", DeviceID: "dev-a"})
		if last.Handle != "" {
			t.Fatalf("expected empty handle from RecordLastSession on lock timeout, got %+v", last)
		}
		// Peer's live lock must still be intact.
		cur := readCacheLockRecord(lockPath)
		if cur == nil || cur.Nonce != "live-peer-nonce" {
			t.Fatalf("expected live peer lock preserved, got %+v", cur)
		}
	})

	t.Run("atomic write failure omits newly allocated handles and releases lock", func(t *testing.T) {
		dataDir := t.TempDir()
		// Replace orches-cache.json with a non-empty directory so atomic rename fails on every OS/user (including root).
		cachePath := filepath.Join(dataDir, OrchesCacheFile)
		if err := os.MkdirAll(cachePath, 0o700); err != nil {
			t.Fatalf("mkdir blocking cache dir: %v", err)
		}
		if err := os.WriteFile(filepath.Join(cachePath, "blocker"), []byte("x"), 0o600); err != nil {
			t.Fatalf("write blocker: %v", err)
		}

		hUpsert := UpsertSessionsCache(dataDir, []SessionCacheUpsert{{SessionID: "codex:unpersisted-1", DeviceID: "dev-a"}})
		if len(hUpsert) != 1 || hUpsert[0] != "" {
			t.Fatalf("expected empty handle on write failure, got %v", hUpsert)
		}
		hList := RecordSessionList(dataDir, 0, []SessionCacheUpsert{{SessionID: "codex:unpersisted-2", DeviceID: "dev-a"}})
		if len(hList) != 1 || hList[0] != "" {
			t.Fatalf("expected empty handle from RecordSessionList on write failure, got %v", hList)
		}
		last := RecordLastSession(dataDir, SessionCacheUpsert{SessionID: "codex:unpersisted-3", DeviceID: "dev-a"})
		if last.Handle != "" {
			t.Fatalf("expected empty handle from RecordLastSession on write failure, got %+v", last)
		}
		// Lock must have been cleanly released.
		if _, err := os.Stat(filepath.Join(dataDir, OrchesCacheLockFile)); !os.IsNotExist(err) {
			t.Fatalf("expected lock file released after write failure, stat err=%v", err)
		}
	})
}

type workerResult struct {
	Worker    int    `json:"worker"`
	DeviceID  string `json:"device_id"`
	SessionID string `json:"session_id"`
	Handle    string `json:"handle"`
	Shared    string `json:"shared_handle"`
}

// TestOrchesCacheConcurrentWorkerHelper is invoked as an isolated child OS process by
// TestConcurrent32SubprocessHandleAllocation to reproduce real multi-process contention.
func TestOrchesCacheConcurrentWorkerHelper(t *testing.T) {
	if os.Getenv("ORCHES_TEST_CACHE_WORKER") != "1" {
		return
	}
	dataDir := os.Getenv("ORCHES_TEST_CACHE_DIR")
	workerID, err := strconv.Atoi(os.Getenv("ORCHES_TEST_WORKER_ID"))
	if err != nil || dataDir == "" {
		t.Fatalf("invalid worker env: dir=%q id=%q err=%v", dataDir, os.Getenv("ORCHES_TEST_WORKER_ID"), err)
	}

	// Wait until the coordinator's start timestamp so all 32 processes collide simultaneously.
	if startNsRaw := os.Getenv("ORCHES_TEST_START_UNIX_NS"); startNsRaw != "" {
		if startNs, parseErr := strconv.ParseInt(startNsRaw, 10, 64); parseErr == nil {
			if wait := time.Until(time.Unix(0, startNs)); wait > 0 {
				time.Sleep(wait)
			}
		}
	}

	devID := fmt.Sprintf("dev-worker-%02d", workerID)
	uniqueSID := fmt.Sprintf("codex:unique-%02d", workerID)
	handles := UpsertSessionsCache(dataDir, []SessionCacheUpsert{
		{
			SessionID:  uniqueSID,
			DeviceID:   devID,
			DeviceName: fmt.Sprintf("host-%02d", workerID),
			Title:      fmt.Sprintf("Worker %02d Unique", workerID),
			Agent:      "codex",
		},
		{
			SessionID:  "codex:copy",
			DeviceID:   devID,
			DeviceName: fmt.Sprintf("host-%02d", workerID),
			Title:      fmt.Sprintf("Worker %02d Copy", workerID),
			Agent:      "codex",
		},
	})
	if len(handles) != 2 || handles[0] == "" || handles[1] == "" {
		t.Fatalf("worker %d failed to allocate handles: %v", workerID, handles)
	}
	out, _ := json.Marshal(workerResult{
		Worker:    workerID,
		DeviceID:  devID,
		SessionID: uniqueSID,
		Handle:    handles[0],
		Shared:    handles[1],
	})
	fmt.Printf("WORKER_JSON:%s\n", string(out))
}

func TestConcurrent32SubprocessHandleAllocation(t *testing.T) {
	const workers = 32
	dataDir := t.TempDir()
	// Give all 32 OS processes a brief head start to spawn, then unleash them together.
	startAt := time.Now().Add(250 * time.Millisecond).UnixNano()

	type outcome struct {
		res workerResult
		err error
		out string
	}
	results := make([]outcome, workers)
	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		i := i
		go func() {
			defer wg.Done()
			cmd := exec.Command(os.Args[0], "-test.v", "-test.run=^TestOrchesCacheConcurrentWorkerHelper$")
			cmd.Env = append(os.Environ(),
				"ORCHES_TEST_CACHE_WORKER=1",
				"ORCHES_TEST_CACHE_DIR="+dataDir,
				"ORCHES_TEST_WORKER_ID="+strconv.Itoa(i),
				"ORCHES_TEST_START_UNIX_NS="+strconv.FormatInt(startAt, 10),
			)
			raw, err := cmd.CombinedOutput()
			outStr := string(raw)
			if err != nil {
				results[i] = outcome{err: fmt.Errorf("worker %d exited with %v: %s", i, err, outStr), out: outStr}
				return
			}
			var parsed workerResult
			found := false
			for _, line := range strings.Split(outStr, "\n") {
				if idx := strings.Index(line, "WORKER_JSON:"); idx >= 0 {
					payload := strings.TrimSpace(line[idx+len("WORKER_JSON:"):])
					if uErr := json.Unmarshal([]byte(payload), &parsed); uErr == nil {
						found = true
						break
					}
				}
			}
			if !found {
				results[i] = outcome{err: fmt.Errorf("worker %d missing WORKER_JSON marker: %s", i, outStr), out: outStr}
				return
			}
			results[i] = outcome{res: parsed, out: outStr}
		}()
	}
	wg.Wait()

	// Every worker registered 2 distinct sessions (1 unique + 1 cross-device `codex:copy`) = 64 handles total.
	type expectedTarget struct {
		devID string
		sid   string
	}
	seenHandles := make(map[string]expectedTarget, workers*2)
	for i, o := range results {
		if o.err != nil {
			t.Fatalf("subprocess %d failed: %v", i, o.err)
		}
		pairs := []struct {
			handle string
			sid    string
		}{
			{handle: o.res.Handle, sid: o.res.SessionID},
			{handle: o.res.Shared, sid: "codex:copy"},
		}
		for _, p := range pairs {
			if p.handle == "" {
				t.Fatalf("worker %d returned empty handle for %s", i, p.sid)
			}
			if prev, dup := seenHandles[p.handle]; dup {
				t.Fatalf("DUPLICATE HANDLE %q assigned to (%s, %s) AND (%s, %s)",
					p.handle, prev.devID, prev.sid, o.res.DeviceID, p.sid)
			}
			seenHandles[p.handle] = expectedTarget{devID: o.res.DeviceID, sid: p.sid}
		}
	}
	if len(seenHandles) != workers*2 {
		t.Fatalf("expected %d unique handles, got %d", workers*2, len(seenHandles))
	}

	// Verify 100% accurate reverse lookup for every single returned handle.
	for handle, want := range seenHandles {
		got, ok := LookupSessionByHandle(dataDir, handle)
		if !ok {
			t.Fatalf("reverse lookup MISS for returned handle %q (expected %s / %s)", handle, want.devID, want.sid)
		}
		if got.DeviceID != want.devID || got.SessionID != want.sid || got.Handle != handle {
			t.Fatalf("reverse lookup MISMATCH for %q: got (%s, %s, %s), want (%s, %s, %s)",
				handle, got.DeviceID, got.SessionID, got.Handle, want.devID, want.sid, handle)
		}
	}

	// Verify all 32 copies of `codex:copy` are distinct and discoverable via bare-ID lookup.
	copies := LookupCachedSessionsByID(dataDir, "codex:copy")
	if len(copies) != workers {
		t.Fatalf("expected %d cross-device entries for codex:copy, got %d", workers, len(copies))
	}

	// Ensure no stray lock or temp files remain.
	entries, err := os.ReadDir(dataDir)
	if err != nil {
		t.Fatalf("readdir %s: %v", dataDir, err)
	}
	for _, e := range entries {
		if e.Name() != OrchesCacheFile {
			t.Fatalf("unexpected leftover file in dataDir: %s", e.Name())
		}
	}
}
