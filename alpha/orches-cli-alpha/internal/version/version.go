package version

// Version is aligned with Agents Anywhere v3 releases and can be overridden at build time via:
//   go build -ldflags "-X github.com/anywhere-labs/agents-anywhere/orches-cli/internal/version.Version=3.0.0"
var Version = "3.0.0-beta.12"
