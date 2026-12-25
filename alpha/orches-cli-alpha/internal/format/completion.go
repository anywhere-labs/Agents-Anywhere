package format

// RenderCompletion returns a shell completion script for zsh, bash, or fish.
func RenderCompletion(shell string) (string, bool) {
	switch shell {
	case "zsh":
		return `#compdef orches
_orches() {
  local -a commands
  commands=(
    'status:Show active mode, account, and MCP readiness'
    'login:Sign in with full access (shared with Connector)'
    'logout:Clear cached MCP token or sign out Connector'
    'use:Show, set, or clear the default device'
    'devices:List authorized normal-mode devices'
    'agents:List enabled coding agents on a device'
    'projects:List registered project directories on a device'
    'sessions:List, read, wait, create, send, stop, or approve sessions'
    'files:List, search, read, or write files on a device'
    'drive:List Cloud Drive or save device files to Drive'
    'exec:Run a one-shot non-interactive shell command'
    'term:Manage persistent interactive PTY terminals'
    'tools:List MCP tools or inspect one tool schema'
    'call:Invoke any MCP tool directly'
    'skill:Inspect, print, or install the agents-anywhere agent Skill'
    'completion:Print shell completion script (zsh|bash|fish)'
  )
  if (( CURRENT == 2 )); then
    _describe 'command' commands
    return
  fi
  case "$words[2]" in
    sessions) _values 'subcommand' list ls read wait create send stop approve ;;
    files) _values 'subcommand' ls list search read write ;;
    drive) _values 'subcommand' ls list save ;;
    term) _values 'subcommand' ls list open read write close ;;
    skill) _values 'subcommand' status print install ;;
    completion) _values 'shell' zsh bash fish ;;
  esac
}
compdef _orches orches
`, true
	case "bash":
		return `_orches_complete() {
  local cur="${COMP_WORDS[COMP_CWORD]}"
  local cmd="${COMP_WORDS[1]}"
  if [[ ${COMP_CWORD} -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "status login logout use devices agents projects sessions files drive exec term tools call skill completion" -- "$cur") )
    return
  fi
  case "$cmd" in
    sessions) COMPREPLY=( $(compgen -W "list ls read wait create send stop approve" -- "$cur") ) ;;
    files)    COMPREPLY=( $(compgen -W "ls search read write" -- "$cur") ) ;;
    drive)    COMPREPLY=( $(compgen -W "ls save" -- "$cur") ) ;;
    term)     COMPREPLY=( $(compgen -W "ls open read write close" -- "$cur") ) ;;
    skill)    COMPREPLY=( $(compgen -W "status print install" -- "$cur") ) ;;
    completion) COMPREPLY=( $(compgen -W "zsh bash fish" -- "$cur") ) ;;
  esac
}
complete -F _orches_complete orches
`, true
	case "fish":
		return `complete -c orches -f
complete -c orches -n "__fish_use_subcommand" -a "status login logout use devices agents projects sessions files drive exec term tools call skill completion"
complete -c orches -n "__fish_seen_subcommand_from sessions" -a "list ls read wait create send stop approve"
complete -c orches -n "__fish_seen_subcommand_from files" -a "ls search read write"
complete -c orches -n "__fish_seen_subcommand_from drive" -a "ls save"
complete -c orches -n "__fish_seen_subcommand_from term" -a "ls open read write close"
complete -c orches -n "__fish_seen_subcommand_from skill" -a "status print install"
complete -c orches -n "__fish_seen_subcommand_from completion" -a "zsh bash fish"
`, true
	default:
		return "", false
	}
}
