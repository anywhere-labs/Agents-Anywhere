// Package cli implements the `orches` command-line interface, global flag dispatch,
// natural-language vs `--json` output routing, and deterministic semantic exit codes.
//
// Invariants:
//   - Always maps errors to deterministic semantic exit codes (`ClientError.ExitCode`).
//   - `--json` mode emits strictly structured JSON on stdout (diagnostics stay on stderr or
//     inside the JSON error envelope) so coding agents can parse reliably.
//   - `cmdDevices` refreshes the local lookup cache ONLY on unfiltered lists so filtered
//     queries never truncate cached devices.
//
// Gotchas:
//   - `cmdLogin` delegates Device Flow through the local Connector's `LocalAdminHTTP` so
//     `orches` shares Connector credentials; keep help text synced via `sync-orches-skill.mjs`.
package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"

	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/config"
	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/format"
	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/mcp"
	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/skill"
	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/version"
)

// IO configures streams and overrides for Run (making CLI 100% testable in-process).
type IO struct {
	Stdout     io.Writer
	Stderr     io.Writer
	Stdin      io.Reader
	IsTTY      bool
	EnvLookup  func(string) string
	HomeDir    string
	HTTPClient *http.Client
}

// App holds per-invocation state.
type App struct {
	io       IO
	channel  string
	dataDir  string
	homeDir  string
	isJSON   bool
	isRaw    bool
	style    format.Style
	client   *mcp.Client
	resolver *smartResolver
}

// Run executes `orches` with the given argv and IO, returning the process exit code.
func Run(ctx context.Context, argv []string, ioCfg IO) int {
	if ioCfg.Stdout == nil {
		ioCfg.Stdout = os.Stdout
	}
	if ioCfg.Stderr == nil {
		ioCfg.Stderr = os.Stderr
	}
	if ioCfg.Stdin == nil {
		ioCfg.Stdin = os.Stdin
	}
	if ioCfg.EnvLookup == nil {
		ioCfg.EnvLookup = os.Getenv
	}
	homeDir := config.ResolveHomeDir(ioCfg.HomeDir)

	a := &App{
		io:      ioCfg,
		homeDir: homeDir,
		style:   format.ResolveStyle(ioCfg.IsTTY, ioCfg.EnvLookup, homeDir),
	}

	p, err := parseArgs(argv)
	if err != nil {
		return a.fail(err)
	}
	a.isJSON = p.has("json")
	a.isRaw = p.has("raw")
	a.channel = config.ResolveChannel(p.has("alpha"), func(key string) (string, bool) {
		v := ioCfg.EnvLookup(key)
		if strings.TrimSpace(v) == "" {
			return "", false
		}
		return v, true
	})

	cmdName := config.CommandName(a.channel)
	if p.has("version") && len(p.positionals) == 0 {
		if a.isJSON {
			return a.emitJSON("", "", map[string]any{"version": version.Version, "runtime": "go"})
		}
		a.writeOut(fmt.Sprintf("%s %s\n", cmdName, version.Version))
		return mcp.ExitOK
	}

	if len(p.positionals) == 0 || (p.has("help") && len(p.positionals) == 0) {
		a.writeOut(mainHelpText(a.channel))
		return mcp.ExitOK
	}

	cmd := p.positionals[0]
	rest := p.positionals[1:]

	if p.has("help") {
		if txt := commandHelpText(cmd, a.channel); txt != "" {
			a.writeOut(txt)
			return mcp.ExitOK
		}
		a.writeOut(mainHelpText(a.channel))
		return mcp.ExitOK
	}

	if cmd == "version" {
		if a.isJSON {
			return a.emitJSON("", "", map[string]any{"version": version.Version, "runtime": "go"})
		}
		a.writeOut(fmt.Sprintf("%s %s\n", cmdName, version.Version))
		return mcp.ExitOK
	}

	dataDirFlag, _ := p.lastVal("data-dir")
	a.dataDir = config.ResolveDataDirForChannel(dataDirFlag, a.channel, ioCfg.EnvLookup, homeDir)

	if p.has("local") && p.has("cloud") {
		return a.fail(newUsageError("Cannot pass both --local and --cloud.", ""))
	}
	pref := "auto"
	if p.has("local") {
		pref = "local"
	} else if p.has("cloud") {
		pref = "cloud"
	}

	var scopes []string
	if rawScopes, ok := p.lastVal("scopes"); ok {
		for _, s := range strings.Split(rawScopes, ",") {
			if t := strings.TrimSpace(s); t != "" {
				scopes = append(scopes, t)
			}
		}
	}
	epOverride, _ := p.lastVal("endpoint")
	tokOverride, _ := p.lastVal("token")

	a.client = mcp.NewClient(mcp.Options{
		DataDir:          a.dataDir,
		Preference:       pref,
		EndpointOverride: epOverride,
		TokenOverride:    tokOverride,
		Scopes:           scopes,
		EnvLookup:        ioCfg.EnvLookup,
		HTTPClient:       ioCfg.HTTPClient,
	})
	a.resolver = newSmartResolver(a.client, a.dataDir, ioCfg.EnvLookup)

	switch cmd {
	case "completion":
		return a.cmdCompletion(rest)
	case "skill":
		return a.cmdSkill(p, rest)
	case "status":
		return a.cmdStatus(ctx, p)
	case "login":
		return a.cmdLogin(ctx, p)
	case "logout":
		return a.cmdLogout(ctx, p)
	case "use":
		return a.cmdUse(ctx, p, rest)
	case "devices":
		return a.cmdDevices(ctx, p)
	case "agents":
		return a.cmdAgents(ctx, p, rest)
	case "projects":
		return a.cmdProjects(ctx, p, rest)
	case "sessions":
		return a.cmdSessions(ctx, p, rest)
	case "files":
		return a.cmdFiles(ctx, p, rest)
	case "drive":
		return a.cmdDrive(ctx, p, rest)
	case "exec":
		return a.cmdExec(ctx, p, rest)
	case "term":
		return a.cmdTerm(ctx, p, rest)
	case "tools":
		return a.cmdTools(ctx, p, rest)
	case "call":
		return a.cmdCall(ctx, p, rest)
	default:
		sug := format.SuggestCommand(cmd, topLevelCommands)
		hint := fmt.Sprintf("Run '%s --help' to see available commands.", cmdName)
		if sug != "" {
			hint = fmt.Sprintf("Did you mean '%s %s'?", cmdName, sug)
		}
		return a.fail(newUsageError("Unknown command: "+cmd, hint))
	}
}

func (a *App) writeOut(s string) {
	_, _ = io.WriteString(a.io.Stdout, s)
}

func (a *App) emitJSON(mode string, tool string, data any) int {
	env := map[string]any{"ok": true}
	if mode != "" {
		env["mode"] = mode
	}
	if tool != "" {
		env["tool"] = tool
	}
	env["data"] = data
	raw, _ := json.Marshal(env)
	a.writeOut(string(raw) + "\n")
	return mcp.ExitOK
}

func (a *App) fail(err error) int {
	code := "error"
	exitCode := mcp.ExitError
	msg := err.Error()
	hint := ""
	var details map[string]any

	var ce *mcp.ClientError
	if errors.As(err, &ce) {
		code = ce.Code
		exitCode = ce.ExitCode
		msg = ce.Message
		hint = ce.Hint
		details = ce.Details
	}

	if a.isJSON {
		errObj := map[string]any{
			"code":    code,
			"message": msg,
		}
		if hint != "" {
			errObj["hint"] = hint
		}
		if details != nil {
			errObj["details"] = details
		}
		raw, _ := json.Marshal(map[string]any{"ok": false, "error": errObj})
		a.writeOut(string(raw) + "\n")
		return exitCode
	}

	fmt.Fprintf(a.io.Stderr, "%s %s\n", a.style.Red("Error:"), msg)
	if hint != "" {
		fmt.Fprintf(a.io.Stderr, "%s %s\n", a.style.Yellow("Next:"), hint)
	}
	return exitCode
}

func (a *App) cmdCompletion(rest []string) int {
	if len(rest) == 0 {
		return a.fail(newUsageError("Usage: orches completion <zsh|bash|fish>", ""))
	}
	script, ok := format.RenderCompletion(strings.ToLower(rest[0]))
	if !ok {
		return a.fail(newUsageError("Unsupported shell: "+rest[0], "Choose one of: zsh, bash, fish."))
	}
	a.writeOut(script)
	return mcp.ExitOK
}

func (a *App) cmdSkill(p *parsedArgs, rest []string) int {
	sub := "status"
	if len(rest) > 0 {
		sub = rest[0]
	}
	switch sub {
	case "status":
		st := skill.Status(a.homeDir)
		if a.isJSON {
			return a.emitJSON("", "", map[string]any{"skill_name": skill.SkillName, "targets": st})
		}
		a.writeOut(skill.FormatStatus(st, a.style))
		return mcp.ExitOK
	case "print":
		ref, _ := p.lastVal("ref")
		if strings.ToLower(ref) == "tools" {
			a.writeOut(skill.ToolsMarkdown)
		} else {
			a.writeOut(skill.SkillMarkdown)
		}
		return mcp.ExitOK
	case "install":
		res, err := skill.Install(a.homeDir, p.allVals("target"), p.allVals("dir"), p.has("dry-run"))
		if err != nil {
			return a.fail(newUsageError(err.Error(), ""))
		}
		if a.isJSON {
			return a.emitJSON("", "", res)
		}
		a.writeOut(skill.FormatInstall(res, a.style))
		return mcp.ExitOK
	default:
		return a.fail(newUsageError("Unknown skill subcommand: "+sub, "Use: status, print, or install."))
	}
}

func (a *App) cmdStatus(ctx context.Context, p *parsedArgs) int {
	probe := !p.has("no-probe")
	snap := a.client.InspectStatus(ctx, probe)
	defDev := a.resolver.savedDefaultDevice()
	if a.isJSON {
		env := map[string]any{"ok": snap.Ready, "mode": snap.Mode, "data": snap}
		raw, _ := json.Marshal(env)
		a.writeOut(string(raw) + "\n")
		if !snap.Ready {
			return mcp.ExitAuth
		}
		return mcp.ExitOK
	}
	a.writeOut(format.Status(snap, defDev, a.style))
	if !snap.Ready {
		return mcp.ExitAuth
	}
	return mcp.ExitOK
}

func (a *App) cmdLogin(ctx context.Context, p *parsedArgs) int {
	config.ClearCachedMcpAuth(a.dataDir)
	config.ClearLookupCache(a.dataDir)

	disc := config.ReadLocalAdminDiscovery(a.dataDir)
	admin := mcp.NewLocalAdminHTTP(disc, a.io.HTTPClient)
	if admin == nil {
		cmdName := config.CommandName(a.channel)
		cliName := config.ConnectorCommandName(a.channel)
		appName := config.AppDisplayName(a.channel)
		return a.fail(&mcp.ClientError{
			Code:     "connector_not_running",
			Message:  fmt.Sprintf("Local Connector is not running, so '%s login' cannot start device sign-in.", cmdName),
			ExitCode: mcp.ExitAuth,
			Hint:     fmt.Sprintf("Start %s Desktop or run '%s login --access-level full'.", appName, cliName),
		})
	}
	serverURL, _ := p.lastVal("server")
	accessLevel, ok := p.lastVal("access-level")
	if !ok || accessLevel == "" {
		accessLevel = "full"
	}
	start, err := admin.LoginStart(ctx, serverURL, accessLevel)
	if err != nil {
		return a.fail(err)
	}
	openURL := start.VerificationURIComplete
	if openURL == "" {
		openURL = start.VerificationURI
	}
	if !p.has("no-browser") && !p.has("non-interactive") && openURL != "" {
		openBrowserQuiet(openURL)
	}
	if !a.isJSON {
		fmt.Fprintf(a.io.Stdout, "Sign in at %s (code: %s).\n", a.style.Cyan(openURL), a.style.Bold(start.UserCode))
	}
	if p.has("non-interactive") && !p.has("wait") {
		if a.isJSON {
			return a.emitJSON("", "", start)
		}
		return mcp.ExitOK
	}

	interval := time.Duration(start.IntervalSeconds) * time.Second
	if interval < 2*time.Second {
		interval = 2 * time.Second
	}
	deadline := time.Now().Add(5 * time.Minute)
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return a.fail(ctx.Err())
		case <-time.After(interval):
		}
		poll, err := admin.LoginPoll(ctx)
		if err != nil {
			continue
		}
		if poll.State == "completed" || poll.State == "authenticated" {
			if a.isJSON {
				return a.emitJSON("", "", poll)
			}
			who := ""
			if poll.User != nil {
				who = poll.User.Email
				if who == "" {
					who = poll.User.Name
				}
			}
			cmdName := config.CommandName(a.channel)
			fmt.Fprintf(a.io.Stdout, "Signed in as %s (%s access).\nNext: `%s status` or `%s devices`.\n",
				a.style.Green(who), poll.AccessLevel, cmdName, cmdName)
			return mcp.ExitOK
		}
		if poll.State == "expired" || poll.State == "denied" || poll.State == "cancelled" || poll.State == "failed" {
			return a.fail(&mcp.ClientError{
				Code:     "login_" + poll.State,
				Message:  fmt.Sprintf("Login %s: %s", poll.State, poll.Message),
				ExitCode: mcp.ExitAuth,
			})
		}
	}
	return a.fail(&mcp.ClientError{
		Code:     "login_timeout",
		Message:  "Timed out waiting for browser sign-in.",
		ExitCode: mcp.ExitTimeout,
	})
}

func openBrowserQuiet(u string) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", u)
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", u)
	default:
		cmd = exec.Command("xdg-open", u)
	}
	_ = cmd.Start()
}

func (a *App) cmdLogout(ctx context.Context, p *parsedArgs) int {
	cleared := config.ClearCachedMcpAuth(a.dataDir)
	config.ClearLookupCache(a.dataDir)
	if p.has("cache-only") {
		if a.isJSON {
			return a.emitJSON("", "", map[string]any{"mcp_cache_cleared": cleared, "logged_out": false})
		}
		if cleared {
			a.writeOut("Cleared cached Orches MCP token.\n")
		} else {
			a.writeOut("No cached Orches MCP token found.\n")
		}
		return mcp.ExitOK
	}
	disc := config.ReadLocalAdminDiscovery(a.dataDir)
	admin := mcp.NewLocalAdminHTTP(disc, a.io.HTTPClient)
	if admin == nil {
		cmdName := config.CommandName(a.channel)
		appName := config.AppDisplayName(a.channel)
		return a.fail(&mcp.ClientError{
			Code:     "connector_not_running",
			Message:  "Cleared MCP cache, but Local Connector is not running to complete full sign-out.",
			ExitCode: mcp.ExitAuth,
			Hint:     fmt.Sprintf("Run '%s logout --cache-only' or sign out via %s Desktop.", cmdName, appName),
		})
	}
	res, err := admin.Logout(ctx, p.has("unbind"))
	if err != nil {
		return a.fail(err)
	}
	if a.isJSON {
		return a.emitJSON("", "", map[string]any{
			"mcp_cache_cleared": cleared,
			"logged_out":        res.LoggedOut,
			"unbound":           res.Unbound,
		})
	}
	a.writeOut("Signed out of Agents Anywhere and cleared cached MCP token.\n")
	return mcp.ExitOK
}

func (a *App) cmdUse(ctx context.Context, p *parsedArgs, rest []string) int {
	if p.has("clear") || (len(rest) > 0 && (rest[0] == "none" || rest[0] == "-")) {
		empty := ""
		cfg, err := config.WriteOrchesConfig(a.dataDir, &empty)
		if err != nil {
			return a.fail(err)
		}
		if a.isJSON {
			return a.emitJSON("", "", map[string]any{"default_device": nilOrString(cfg.DefaultDevice)})
		}
		a.writeOut("Cleared default device.\n")
		return mcp.ExitOK
	}
	target := ""
	if len(rest) > 0 {
		target = rest[0]
	} else if d, ok := p.lastVal("device"); ok {
		target = d
	}
	if target == "" {
		eff := a.resolver.savedDefaultDevice()
		if a.isJSON {
			src := any(nil)
			if strings.TrimSpace(a.io.EnvLookup("ORCHES_DEVICE")) != "" {
				src = "env"
			} else if eff != "" {
				src = "config"
			}
			return a.emitJSON("", "", map[string]any{"default_device": nilOrString(eff), "source": src})
		}
		if eff != "" {
			fmt.Fprintf(a.io.Stdout, "Default device: %s\n", a.style.Cyan(eff))
		} else {
			a.writeOut("No default device set.\nNext: `orches use <device_name_or_id>`.\n")
		}
		return mcp.ExitOK
	}

	resolved := target
	if id, err := a.resolver.resolveDevice(ctx, target); err == nil && id != "" {
		resolved = id
	} else if err != nil {
		var ce *mcp.ClientError
		if errors.As(err, &ce) && (ce.Code == "device_not_found" || ce.Code == "ambiguous_device") {
			return a.fail(err)
		}
	}
	if _, err := config.WriteOrchesConfig(a.dataDir, &resolved); err != nil {
		return a.fail(err)
	}
	if a.isJSON {
		return a.emitJSON("", "", map[string]any{"default_device": resolved})
	}
	fmt.Fprintf(a.io.Stdout, "Default device set to %s.\n", a.style.Cyan(resolved))
	return mcp.ExitOK
}

func (a *App) cmdDevices(ctx context.Context, p *parsedArgs) int {
	toolArgs := map[string]any{}
	if v, ok := p.lastVal("query"); ok {
		toolArgs["query"] = v
	}
	if v, ok := p.lastVal("presence"); ok {
		toolArgs["presence"] = v
	}
	if n, ok, err := parseIntFlag(p, "limit", 1, 200); err != nil {
		return a.fail(err)
	} else if ok {
		toolArgs["limit"] = n
	}
	if n, ok, err := parseIntFlag(p, "offset", 0, 100000); err != nil {
		return a.fail(err)
	} else if ok {
		toolArgs["offset"] = n
	}
	out, err := a.client.CallTool(ctx, "list_devices", toolArgs)
	if err != nil {
		return a.fail(err)
	}
	// Refresh local device lookup cache when fetching unfiltered list.
	if len(toolArgs) == 0 || (len(toolArgs) == 1 && toolArgs["presence"] == "online") {
		if m, ok := out.Data.(map[string]any); ok {
			if rawList, ok := m["devices"].([]any); ok {
				devs := make([]config.CachedDeviceEntry, 0, len(rawList))
				for _, item := range rawList {
					dm, ok := item.(map[string]any)
					if !ok {
						continue
					}
					id, _ := dm["id"].(string)
					name, _ := dm["name"].(string)
					pres, _ := dm["presence"].(string)
					plat, _ := dm["platform"].(string)
					if id != "" {
						devs = append(devs, config.CachedDeviceEntry{ID: id, Name: name, Presence: pres, Platform: plat})
					}
				}
				config.SaveDevicesCache(a.dataDir, a.client.Preference(), devs)
			}
		}
	}
	if a.isJSON {
		return a.emitJSON(out.Mode, out.Tool, out.Data)
	}
	a.writeOut(format.Devices(out.Data, a.style))
	return mcp.ExitOK
}

func (a *App) cmdAgents(ctx context.Context, p *parsedArgs, rest []string) int {
	devArg, _ := p.lastVal("device")
	if devArg == "" && len(rest) > 0 {
		devArg = rest[0]
	}
	devID, err := a.resolver.resolveDevice(ctx, devArg)
	if err != nil {
		return a.fail(err)
	}
	out, err := a.client.CallTool(ctx, "list_agents", map[string]any{"device_id": devID})
	if err != nil {
		return a.fail(err)
	}
	if a.isJSON {
		return a.emitJSON(out.Mode, out.Tool, out.Data)
	}
	a.writeOut(format.Agents(out.Data, a.style))
	return mcp.ExitOK
}

func (a *App) cmdProjects(ctx context.Context, p *parsedArgs, rest []string) int {
	devArg, _ := p.lastVal("device")
	if devArg == "" && len(rest) > 0 {
		devArg = rest[0]
	}
	devID, err := a.resolver.resolveDevice(ctx, devArg)
	if err != nil {
		return a.fail(err)
	}
	toolArgs := map[string]any{"device_id": devID}
	if v, ok := p.lastVal("query"); ok {
		toolArgs["query"] = v
	}
	if p.has("include-archived") {
		toolArgs["include_archived"] = true
	}
	if n, ok, err := parseIntFlag(p, "limit", 1, 200); err != nil {
		return a.fail(err)
	} else if ok {
		toolArgs["limit"] = n
	}
	if n, ok, err := parseIntFlag(p, "offset", 0, 100000); err != nil {
		return a.fail(err)
	} else if ok {
		toolArgs["offset"] = n
	}
	out, err := a.client.CallTool(ctx, "list_projects", toolArgs)
	if err != nil {
		return a.fail(err)
	}
	if a.isJSON {
		return a.emitJSON(out.Mode, out.Tool, out.Data)
	}
	a.writeOut(format.Projects(out.Data, a.style))
	return mcp.ExitOK
}

func nilOrString(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func mainHelpText(channel string) string {
	cmdName := config.CommandName(channel)
	appName := config.AppDisplayName(channel)
	dotDir := config.DotDirName(channel)
	return fmt.Sprintf(`%s v%s — Native Go %s Orchestration CLI

Usage: %s [global flags] <command> [args...]

Output:
  By default, %s emits compact Natural Language summaries with exact inline
  IDs/paths and actionable Next: commands (optimized for both agents and humans).
  Pass --json (-j) for strict machine-readable JSON.

Global flags:
  -j, --json               Strict JSON output ({ ok, mode, tool, data })
  -r, --raw                Raw text output (files read / term read)
  --cloud                  Force Cloud /mcp (cross-device; requires full login)
  --local                  Force Local Connector MCP (127.0.0.1 loopback)
  --data-dir <dir>         Override Connector data directory (~/%s/connector-v3)
  --alpha                  Use the isolated Alpha channel (~/.agents-anywhere-alpha/connector-v3)
  --scopes <s1,s2,...>     Override Cloud MCP scopes
  --endpoint <url>         Direct MCP endpoint override (pair with --token)
  -v, --version            Print version
  -h, --help               Show help (also per subcommand: '%s sessions --help')

Setup & Account:
  status [--no-probe]           Show active mode, account, local fast-path & tool count
  login [--server URL]          Sign in with full access via local Connector
  logout [--cache-only]         Clear cached MCP token (or sign out Connector)
  use [<device>|--clear]        Show, set, or clear the default device
  skill [status|print|install]  Inspect, print, or install the agents-anywhere agent Skill
  completion <zsh|bash|fish>    Print shell tab-completion script

Orchestration Commands:
  devices                       List authorized normal-mode devices
  agents [device]               List enabled coding agents on a device
  projects [device]             List registered project directories on a device
  sessions [ls|read|wait|create|send|stop|approve]   Manage & drive agent sessions
  files <ls|search|read|write>                       Browse, search, read & write files
  drive <ls|save>                                    List Cloud Drive or export files
  exec [device] -- <cmd>        Run a one-shot shell command (propagates stdout/stderr/exit)
  term <ls|open|read|write|close>                    Manage persistent PTY terminals
  tools [tool_name]             List MCP tools or inspect a tool's parameters
  call <tool> [json|k=v]        Invoke any MCP tool directly
`, cmdName, version.Version, appName, cmdName, cmdName, dotDir, cmdName)
}

func commandHelpText(cmd string, channel string) string {
	cmdName := config.CommandName(channel)
	dotDir := config.DotDirName(channel)
	switch cmd {
	case "sessions":
		return `Usage: orches sessions <subcommand> [args...]

Subcommands:
  list, ls [--device D]... [-a AGENT] [-C CWD] [-q QUERY] [--state idle|running|waiting|error] [-n LIMIT] [--offset N]
  read [device] [session] [--max-turns N] [--before-turn SEQ] [--role all|user|assistant] [--include-thinking] [--include-tool-details] [--max-chars N]
  wait [device] [session] [--timeout SEC] [--after-turn SEQ] [--include-thinking] [--include-tool-details]
  create [device] <agent> [-C CWD] [-t TITLE] [-p PROMPT | --prompt-file F | --stdin] [-m MODEL] [--mode MODE] [--selection K=V]... [--idempotency-key KEY] [-w|--wait] [--timeout SEC]
  send [device] [session] [text | -] [--text TEXT | --stdin] [--delivery auto|steer|queue] [--client-msg-id KEY] [-w|--wait] [--timeout SEC]
  stop [device] [session]
  approve [device] [session] <approval_id> (--action ID | --decision ID) [--answers JSON] [--reason TEXT]

Session addressing ([session] is optional after read/wait/create/send and defaults to the last session):
  s1, s2, ...             Stable short handle printed by 'orches sessions'
  1, 2, ...               1-based index from the most recent 'orches sessions' list
  <id-prefix> | <title>   Unique ID prefix (e.g. antigravity:d916ffa1 or d916ffa1) or title
                          (write commands refuse ambiguous matches and echo the resolved target)

Multi-line & retry-safe sending:
  orches sessions send s1 - <<'EOF'        # Safe for quotes, backticks & multi-line text (or omit s1 for last session)
  orches sessions create mac codex --prompt-file task.md --idempotency-key req_task_1
  orches sessions send s1 --stdin --client-msg-id msg_...   # Retry with the printed key if delivery was uncertain
`
	case "files":
		return `Usage: orches files <subcommand> [args...]

Subcommands:
  ls [device] <path> [--hidden] [-q QUERY] [-n LIMIT] [--offset N]
  search [device] <cwd> <query> [--max-results N]
  read [device] <path> [--offset-bytes N] [--max-bytes N] [--all] [--raw] [-o LOCAL_FILE]
  write [device] <path> (--content TEXT | -f LOCAL_FILE | --stdin) [--encoding utf8|base64]
`
	case "drive":
		return `Usage: orches drive <subcommand> [args...]

Subcommands (Cloud mode):
  ls [folder] [-q QUERY] [-n LIMIT] [--offset N]
  save [device] <file_path> [--folder DIR] [--filename NAME] [--on-conflict rename|replace|fail]
`
	case "exec":
		return `Usage: orches exec [device] [-C CWD] [--timeout SEC] [--max-output-chars N] [--shell SH] [--] <command...>
`
	case "term":
		return `Usage: orches term <subcommand> [args...]

Subcommands:
  ls [device]
  open [device] [-C CWD] [--command CMD] [-t TITLE] [--cols N] [--rows N] [--shell SH] [--wait-ms N]
  read [device] <terminal_id> [--mode screen|delta] [--after-seq N] [--max-chars N] [--wait-ms N]
  write [device] <terminal_id> [data | -] [--enter] [--wait-ms N] [--max-chars N]
  close [device] <terminal_id>
`
	case "call":
		return `Usage: orches call <tool_name> [json_object | key=value | key:=json | @file | - | --input FILE | --stdin]
`
	case "skill":
		return `Usage: orches skill <status|print|install> [flags]

Subcommands:
  status                             Check where the agents-anywhere Skill is installed
  print [--ref skill|tools]          Print SKILL.md or references/tools.md
  install [--target all|agents|claude|codex|cursor|opencode|gemini|qwen|workbuddy|codebuddy|pi|omp|kimi|copilot] [--dir PATH] [--dry-run]
`
	case "tools":
		return `Usage: orches tools [tool_name] [--schema] [--json]
`
	case "use":
		return fmt.Sprintf(`Usage: %s use [<device_name_or_id> | --clear]

Show, set, or clear the default device saved in ~/%s/connector-v3/orches-config.json.
`, cmdName, dotDir)
	default:
		return ""
	}
}
