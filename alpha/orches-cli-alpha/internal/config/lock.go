// Cross-process mutual exclusion lock for `orches-cache.json`, protocol-compatible with
// `connector-v3/src/cli/orches-cache-lock.ts` so Go `orches` and TS `anywhere-cli orches`
// serialize cleanly on macOS, Linux, and Windows.
//
// Protocol:
//   - Lock file path: `<dataDir>/orches-cache.json.lock` (mode `0600`).
//   - Atomic publication: write JSON payload to `.<lock>.<nonce>.tmp` and `os.Link` to lock path
//     (falling back to `O_CREATE|O_EXCL` on filesystems lacking hardlinks).
//   - Stale lock recovery: serialized via `<lock>.reclaim` (`O_CREATE|O_EXCL`) so concurrent
//     reclaimers cannot unlink a peer's newly acquired live lock. Reclaims locks whose owner
//     PID on the same host is dead, whose hold age exceeds `StaleLockMaxHold`, or unreadable
//     files older than `CorruptLockGrace`.
//   - Commit safety: callers verify `stillOwned()` before atomically replacing `orches-cache.json`,
//     and `release()` only unlinks the lock file when its stored `nonce` matches.

package config

import (
	cryptorand "crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	randv2 "math/rand/v2"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const (
	defaultCacheLockAcquireTimeout     = 10 * time.Second
	defaultCacheLockStaleMaxHold       = 30 * time.Second
	defaultCacheLockCorruptGrace       = 2 * time.Second
	defaultCacheLockReclaimGuardMaxAge = 5 * time.Second
)

var (
	errCacheLockTimeout = errors.New("timed out waiting for orches cache lock")
	errCacheLockLost    = errors.New("lost ownership of orches cache lock before commit")
)

// cacheLockRecord is the shared JSON payload inside `<dataDir>/orches-cache.json.lock`.
type cacheLockRecord struct {
	V           int    `json:"v"`
	PID         int    `json:"pid"`
	Hostname    string `json:"hostname,omitempty"`
	Nonce       string `json:"nonce"`
	CreatedAtMs int64  `json:"created_at_ms"`
}

type cacheLockOptions struct {
	AcquireTimeout     time.Duration
	StaleLockMaxHold   time.Duration
	CorruptLockGrace   time.Duration
	ReclaimGuardMaxAge time.Duration
	IsPIDAlive         func(int) bool
}

var (
	cacheLockOptsMu sync.RWMutex
	cacheLockOpts   = cacheLockOptions{
		AcquireTimeout:     defaultCacheLockAcquireTimeout,
		StaleLockMaxHold:   defaultCacheLockStaleMaxHold,
		CorruptLockGrace:   defaultCacheLockCorruptGrace,
		ReclaimGuardMaxAge: defaultCacheLockReclaimGuardMaxAge,
		IsPIDAlive:         isPIDAlive,
	}

	inProcCacheLocksMu sync.Mutex
	inProcCacheLocks   = map[string]*sync.Mutex{}
)

func currentCacheLockOptions() cacheLockOptions {
	cacheLockOptsMu.RLock()
	opts := cacheLockOpts
	cacheLockOptsMu.RUnlock()
	if opts.AcquireTimeout <= 0 {
		opts.AcquireTimeout = defaultCacheLockAcquireTimeout
	}
	if opts.StaleLockMaxHold <= 0 {
		opts.StaleLockMaxHold = defaultCacheLockStaleMaxHold
	}
	if opts.CorruptLockGrace <= 0 {
		opts.CorruptLockGrace = defaultCacheLockCorruptGrace
	}
	if opts.ReclaimGuardMaxAge <= 0 {
		opts.ReclaimGuardMaxAge = defaultCacheLockReclaimGuardMaxAge
	}
	if opts.IsPIDAlive == nil {
		opts.IsPIDAlive = isPIDAlive
	}
	return opts
}

func getInProcCacheLock(lockPath string) *sync.Mutex {
	key := filepath.Clean(lockPath)
	if runtime.GOOS == "windows" {
		key = strings.ToLower(key)
	}
	inProcCacheLocksMu.Lock()
	defer inProcCacheLocksMu.Unlock()
	m, ok := inProcCacheLocks[key]
	if !ok {
		m = &sync.Mutex{}
		inProcCacheLocks[key] = m
	}
	return m
}

type cacheFileLock struct {
	path     string
	nonce    string
	released bool
}

func randomLockNonce() string {
	var b [16]byte
	if _, err := cryptorand.Read(b[:]); err == nil {
		return hex.EncodeToString(b[:])
	}
	return fmt.Sprintf("%d-%d-%d", os.Getpid(), time.Now().UnixNano(), randv2.Uint64())
}

func readCacheLockRecord(lockPath string) *cacheLockRecord {
	raw, err := os.ReadFile(lockPath)
	if err != nil {
		return nil
	}
	var rec cacheLockRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return nil
	}
	if rec.V != 1 || strings.TrimSpace(rec.Nonce) == "" {
		return nil
	}
	return &rec
}

func tryCreateLockFile(lockPath string, payload []byte, nonce string) (bool, error) {
	dir := filepath.Dir(lockPath)
	tmpPath := filepath.Join(dir, fmt.Sprintf(".%s.%s.tmp", filepath.Base(lockPath), nonce))
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return false, err
	}
	if _, wErr := f.Write(payload); wErr != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return false, wErr
	}
	if runtime.GOOS != "windows" {
		_ = f.Chmod(0o600)
	}
	if cErr := f.Close(); cErr != nil {
		_ = os.Remove(tmpPath)
		return false, cErr
	}
	defer func() { _ = os.Remove(tmpPath) }()

	if err := os.Link(tmpPath, lockPath); err == nil {
		return true, nil
	} else if errors.Is(err, os.ErrExist) {
		return false, nil
	}

	// Fallback for filesystems without hardlink support (e.g. FAT32/exFAT/network mounts).
	f2, err := os.OpenFile(lockPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return false, nil
		}
		return false, err
	}
	_, wErr := f2.Write(payload)
	if runtime.GOOS != "windows" {
		_ = f2.Chmod(0o600)
	}
	cErr := f2.Close()
	if wErr != nil || cErr != nil {
		_ = os.Remove(lockPath)
		if wErr != nil {
			return false, wErr
		}
		return false, cErr
	}
	return true, nil
}

func tryReclaimStaleLock(lockPath string, expected *cacheLockRecord, expectedInfo os.FileInfo, opts cacheLockOptions) bool {
	reclaimPath := lockPath + ".reclaim"
	f, err := os.OpenFile(reclaimPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			if st, sErr := os.Stat(reclaimPath); sErr == nil {
				if time.Since(st.ModTime()) > opts.ReclaimGuardMaxAge {
					_ = os.Remove(reclaimPath)
				}
			}
		}
		return false
	}
	_ = f.Close()
	defer func() { _ = os.Remove(reclaimPath) }()

	curInfo, err := os.Stat(lockPath)
	if err != nil {
		return false
	}
	curRec := readCacheLockRecord(lockPath)
	if expected != nil {
		if curRec == nil || curRec.Nonce != expected.Nonce {
			return false
		}
	} else {
		if curRec != nil {
			return false
		}
		if expectedInfo != nil && (!curInfo.ModTime().Equal(expectedInfo.ModTime()) || curInfo.Size() != expectedInfo.Size()) {
			return false
		}
	}
	return os.Remove(lockPath) == nil
}

func acquireCacheLock(dataDir string, opts cacheLockOptions) (*cacheFileLock, error) {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, err
	}
	lockPath := filepath.Join(dataDir, OrchesCacheLockFile)
	nonce := randomLockNonce()
	hostname, _ := os.Hostname()
	hostname = strings.TrimSpace(hostname)

	deadline := time.Now().Add(opts.AcquireTimeout)
	attempt := 0

	for {
		rec := cacheLockRecord{
			V:           1,
			PID:         os.Getpid(),
			Hostname:    hostname,
			Nonce:       nonce,
			CreatedAtMs: time.Now().UnixMilli(),
		}
		payload, err := json.Marshal(rec)
		if err != nil {
			return nil, err
		}
		payload = append(payload, '\n')

		acquired, err := tryCreateLockFile(lockPath, payload, nonce)
		if err != nil {
			return nil, err
		}
		if acquired {
			return &cacheFileLock{path: lockPath, nonce: nonce}, nil
		}

		info, statErr := os.Stat(lockPath)
		if statErr != nil {
			if os.IsNotExist(statErr) {
				continue
			}
		} else {
			existing := readCacheLockRecord(lockPath)
			nowMs := time.Now().UnixMilli()
			stale := false
			if existing != nil {
				ageMs := nowMs - existing.CreatedAtMs
				if existing.CreatedAtMs <= 0 {
					ageMs = nowMs - info.ModTime().UnixMilli()
				}
				if ageMs > opts.StaleLockMaxHold.Milliseconds() {
					stale = true
				} else if hostname != "" && existing.Hostname == hostname && existing.PID > 0 && !opts.IsPIDAlive(existing.PID) {
					stale = true
				}
			} else if nowMs-info.ModTime().UnixMilli() > opts.CorruptLockGrace.Milliseconds() {
				stale = true
			}

			if stale && tryReclaimStaleLock(lockPath, existing, info, opts) {
				continue
			}
		}

		remaining := time.Until(deadline)
		if remaining <= 0 {
			return nil, errCacheLockTimeout
		}

		// Bounded jittered backoff to avoid thundering herd under 32+ process burst contention.
		attempt++
		maxBackoffMs := 8 + attempt*2
		if maxBackoffMs > 30 {
			maxBackoffMs = 30
		}
		sleepDur := time.Duration(2+randv2.IntN(maxBackoffMs)) * time.Millisecond
		if sleepDur > remaining {
			sleepDur = remaining
		}
		time.Sleep(sleepDur)
	}
}

func (l *cacheFileLock) stillOwned() bool {
	if l == nil || l.released {
		return false
	}
	cur := readCacheLockRecord(l.path)
	return cur != nil && cur.Nonce == l.nonce
}

func (l *cacheFileLock) release() {
	if l == nil || l.released {
		return
	}
	l.released = true
	if cur := readCacheLockRecord(l.path); cur != nil && cur.Nonce == l.nonce {
		_ = os.Remove(l.path)
	}
}

func withLookupCacheLock(dataDir string, fn func(lock *cacheFileLock) error) error {
	lockPath := filepath.Join(dataDir, OrchesCacheLockFile)
	inProc := getInProcCacheLock(lockPath)
	inProc.Lock()
	defer inProc.Unlock()

	lock, err := acquireCacheLock(dataDir, currentCacheLockOptions())
	if err != nil {
		return err
	}
	defer lock.release()
	return fn(lock)
}
