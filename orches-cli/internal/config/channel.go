package config

import "strings"

// DefaultChannel is the single channel-identity constant flipped to "alpha"
// when mirroring orches-cli into alpha/orches-cli-alpha.
const DefaultChannel = "release"

// ResolveChannel determines the active channel ("release" or "alpha") with precedence:
//  1. explicit --alpha flag
//  2. AA_CHANNEL environment variable ("alpha" | "release" | "stable" | "beta")
//  3. DefaultChannel
func ResolveChannel(alphaFlag bool, envLookup func(string) (string, bool)) string {
	if alphaFlag {
		return "alpha"
	}
	if envLookup != nil {
		if raw, ok := envLookup("AA_CHANNEL"); ok {
			switch strings.ToLower(strings.TrimSpace(raw)) {
			case "alpha":
				return "alpha"
			case "release", "stable", "beta":
				return "release"
			}
		}
	}
	if strings.EqualFold(strings.TrimSpace(DefaultChannel), "alpha") {
		return "alpha"
	}
	return "release"
}

// DotDirName returns the per-channel dot-directory name under the user's home directory.
func DotDirName(channel string) string {
	if strings.EqualFold(strings.TrimSpace(channel), "alpha") {
		return ".agents-anywhere-alpha"
	}
	return ".agents-anywhere"
}

// CommandName returns the primary CLI command name for the given channel.
func CommandName(channel string) string {
	if strings.EqualFold(strings.TrimSpace(channel), "alpha") {
		return "orches-alpha"
	}
	return "orches"
}

// ConnectorCommandName returns the companion Connector CLI command name for the given channel.
func ConnectorCommandName(channel string) string {
	if strings.EqualFold(strings.TrimSpace(channel), "alpha") {
		return "anywhere-cli-alpha"
	}
	return "anywhere-cli"
}

// AppDisplayName returns the human-facing Desktop/brand name for the given channel.
func AppDisplayName(channel string) string {
	if strings.EqualFold(strings.TrimSpace(channel), "alpha") {
		return "Agents Anywhere Alpha"
	}
	return "Agents Anywhere"
}
