package cli

import (
	"crypto/rand"
	"fmt"
	"strconv"
	"strings"

	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/format"
	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/mcp"
)

type usageError struct {
	msg  string
	hint string
}

func (e *usageError) Error() string { return e.msg }

func newUsageError(msg string, hint string) error {
	return &mcp.ClientError{
		Code:     "invalid_usage",
		Message:  msg,
		ExitCode: mcp.ExitUsage,
		Hint:     hint,
	}
}

var valueFlags = map[string]bool{
	"data-dir":         true,
	"endpoint":         true,
	"token":            true,
	"scopes":           true,
	"server":           true,
	"access-level":     true,
	"device":           true,
	"agent":            true,
	"cwd":              true,
	"query":            true,
	"presence":         true,
	"state":            true,
	"updated-after":    true,
	"limit":            true,
	"offset":           true,
	"max-turns":        true,
	"before-turn":      true,
	"after-turn":       true,
	"role":             true,
	"max-chars":        true,
	"timeout":          true,
	"title":            true,
	"prompt":           true,
	"prompt-file":      true,
	"model":            true,
	"mode":             true,
	"selection":        true,
	"text":             true,
	"delivery":         true,
	"client-msg-id":    true,
	"idempotency-key":  true,
	"action":           true,
	"decision":         true,
	"answers":          true,
	"reason":           true,
	"max-results":      true,
	"offset-bytes":     true,
	"max-bytes":        true,
	"max-total-bytes":  true,
	"content":          true,
	"from":             true,
	"output":           true,
	"encoding":         true,
	"folder":           true,
	"filename":         true,
	"on-conflict":      true,
	"max-output-chars": true,
	"shell":            true,
	"command":          true,
	"cols":             true,
	"rows":             true,
	"wait-ms":          true,
	"after-seq":        true,
	"input":            true,
	"target":           true,
	"dir":              true,
	"ref":              true,
}

var booleanFlags = map[string]bool{
	"alpha":                true,
	"json":                 true,
	"raw":                  true,
	"local":                true,
	"cloud":                true,
	"non-interactive":      true,
	"help":                 true,
	"version":              true,
	"no-probe":             true,
	"no-browser":           true,
	"probe":                true,
	"wait":                 true,
	"unbind":               true,
	"cache-only":           true,
	"clear":                true,
	"include-archived":     true,
	"include-thinking":     true,
	"include-tool-details": true,
	"hidden":               true,
	"all":                  true,
	"stdin":                true,
	"enter":                true,
	"press-enter":          true,
	"schema":               true,
	"dry-run":              true,
	"fail-on-nonzero":      true,
}

type shortFlagDef struct {
	name       string
	takesValue bool
}

var shortFlags = map[byte]shortFlagDef{
	'h': {"help", false},
	'v': {"version", false},
	'j': {"json", false},
	'r': {"raw", false},
	'w': {"wait", false},
	'd': {"device", true},
	'a': {"agent", true},
	'q': {"query", true},
	'n': {"limit", true},
	'p': {"prompt", true},
	't': {"title", true},
	'm': {"model", true},
	'C': {"cwd", true},
	'o': {"output", true},
	'f': {"from", true},
}

var topLevelCommands = []string{
	"status",
	"login",
	"logout",
	"use",
	"devices",
	"agents",
	"projects",
	"sessions",
	"files",
	"drive",
	"exec",
	"term",
	"tools",
	"call",
	"skill",
	"completion",
}

type parsedArgs struct {
	positionals     []string
	afterDoubleDash []string
	booleans        map[string]bool
	values          map[string][]string
}

func allFlagNames() []string {
	out := make([]string, 0, len(valueFlags)+len(booleanFlags))
	for k := range valueFlags {
		out = append(out, k)
	}
	for k := range booleanFlags {
		out = append(out, k)
	}
	return out
}

func parseArgs(argv []string) (*parsedArgs, error) {
	p := &parsedArgs{
		booleans: make(map[string]bool),
		values:   make(map[string][]string),
	}
	endOfFlags := false
	for i := 0; i < len(argv); i++ {
		tok := argv[i]
		if endOfFlags {
			p.afterDoubleDash = append(p.afterDoubleDash, tok)
			continue
		}
		if tok == "--" {
			endOfFlags = true
			continue
		}
		if strings.HasPrefix(tok, "--") {
			name := tok[2:]
			var hasInline bool
			var inlineVal string
			if eq := strings.IndexByte(name, '='); eq >= 0 {
				inlineVal = name[eq+1:]
				name = name[:eq]
				hasInline = true
			}
			if booleanFlags[name] {
				if hasInline {
					switch inlineVal {
					case "true", "1":
						p.booleans[name] = true
					case "false", "0":
						delete(p.booleans, name)
					default:
						return nil, newUsageError(fmt.Sprintf("Invalid boolean value for --%s: %s", name, inlineVal), "")
					}
				} else {
					p.booleans[name] = true
				}
				continue
			}
			if valueFlags[name] {
				var val string
				if hasInline {
					val = inlineVal
				} else {
					i++
					if i >= len(argv) {
						return nil, newUsageError(fmt.Sprintf("Flag --%s requires a value", name), "")
					}
					val = argv[i]
				}
				p.values[name] = append(p.values[name], val)
				continue
			}
			sug := format.SuggestCommand(name, allFlagNames())
			hint := "Run 'orches --help' to see available flags."
			if sug != "" {
				hint = fmt.Sprintf("Did you mean --%s?", sug)
			}
			return nil, newUsageError("Unknown flag: --"+name, hint)
		}
		if len(tok) == 2 && tok[0] == '-' && tok != "-" {
			sf, ok := shortFlags[tok[1]]
			if !ok {
				return nil, newUsageError("Unknown flag: "+tok, "Run 'orches --help' to see available flags.")
			}
			if sf.takesValue {
				i++
				if i >= len(argv) {
					return nil, newUsageError(fmt.Sprintf("Flag %s requires a value", tok), "")
				}
				p.values[sf.name] = append(p.values[sf.name], argv[i])
			} else {
				p.booleans[sf.name] = true
			}
			continue
		}
		p.positionals = append(p.positionals, tok)
	}
	return p, nil
}

func (p *parsedArgs) lastVal(name string) (string, bool) {
	arr := p.values[name]
	if len(arr) == 0 {
		return "", false
	}
	return arr[len(arr)-1], true
}

func (p *parsedArgs) allVals(name string) []string {
	return p.values[name]
}

func (p *parsedArgs) has(name string) bool {
	return p.booleans[name]
}

func parseIntFlag(p *parsedArgs, name string, min, max int) (int, bool, error) {
	raw, ok := p.lastVal(name)
	if !ok {
		return 0, false, nil
	}
	n, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil || n < min || n > max {
		return 0, false, newUsageError(fmt.Sprintf("--%s must be an integer between %d and %d (got %q)", name, min, max, raw), "")
	}
	return n, true, nil
}

const maxIdempotencyKeyLen = 128

func newIdempotencyKey(prefix string) string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return prefix + "fallback"
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%s%08x-%04x-%04x-%04x-%012x",
		prefix, b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func resolveIdempotencyKeyFlags(p *parsedArgs, prefix string) (string, bool, error) {
	msgID, hasMsg := p.lastVal("client-msg-id")
	idemKey, hasIdem := p.lastVal("idempotency-key")
	msgID = strings.TrimSpace(msgID)
	idemKey = strings.TrimSpace(idemKey)
	if hasMsg && msgID == "" {
		return "", false, newUsageError("--client-msg-id cannot be empty.", "")
	}
	if hasIdem && idemKey == "" {
		return "", false, newUsageError("--idempotency-key cannot be empty.", "")
	}
	if hasMsg && hasIdem && msgID != idemKey {
		return "", false, newUsageError("Conflicting --client-msg-id and --idempotency-key values.", "Pass only one or ensure both match.")
	}
	chosen := msgID
	explicit := hasMsg
	if chosen == "" && hasIdem {
		chosen = idemKey
		explicit = true
	}
	if explicit {
		if len(chosen) > maxIdempotencyKeyLen {
			return "", false, newUsageError(fmt.Sprintf("Idempotency key must be at most %d characters.", maxIdempotencyKeyLen), "")
		}
		return chosen, true, nil
	}
	return newIdempotencyKey(prefix), false, nil
}
