//go:build windows

package config

import "syscall"

const (
	processQueryLimitedInformation = 0x1000
	stillActiveExitCode            = 259
	errorAccessDenied              = syscall.Errno(5)
)

func isPIDAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	h, err := syscall.OpenProcess(processQueryLimitedInformation, false, uint32(pid))
	if err != nil {
		// ERROR_ACCESS_DENIED means the process exists under another privilege level.
		return err == errorAccessDenied
	}
	defer syscall.CloseHandle(h)

	var exitCode uint32
	if err := syscall.GetExitCodeProcess(h, &exitCode); err != nil {
		return true
	}
	return exitCode == stillActiveExitCode
}
