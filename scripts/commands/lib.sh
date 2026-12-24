#!/usr/bin/env bash
# Shared by the command scripts in this directory. Sourced, never executed.
#
# resolve_plugin_root was copy-pasted identically into four command prompts; it lives here
# once instead. The resolution order: the host's env var, the tree this file is in, the
# newest version in the marketplace cache, then a checkout you are standing in.

# Every name this plugin has ever registered in the user scope. `deliberation-codex` is from older installs.
PLUGIN_SERVERS="deliberation deliberation-codex deliberation-gemini deliberation-grok deliberation-openrouter"

# User-scope MCP entries in ~/.claude.json, space-joined: `plugin` for the names above, `own` for any
# other deliberation-* name, which is the user's own server.
userscope_servers() {
  node -e 'const fs=require("fs"),h=require("os").homedir();const [kind,names]=process.argv.slice(1);const ours=new Set(names.split(" "));try{const j=JSON.parse(fs.readFileSync(h+"/.claude.json","utf8"));process.stdout.write(Object.keys(j.mcpServers||{}).filter(k=>kind==="plugin"?ours.has(k):k.startsWith("deliberation-")&&!ours.has(k)).join(" "))}catch(e){process.stdout.write("")}' "$1" "$PLUGIN_SERVERS"
}

resolve_plugin_root() {
  if [ -n "${CLAUDE_PLUGIN_ROOT:-}" ] && [ -f "$CLAUDE_PLUGIN_ROOT/server/mcp/index.js" ]; then
    printf '%s' "$CLAUDE_PLUGIN_ROOT"
    return 0
  fi
  # A plugin installed from a local folder is read in place, while its copy in the plugin
  # cache stays at the version first installed.
  local self
  self=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd)
  if [ -n "$self" ] && [ -f "$self/server/mcp/index.js" ]; then
    printf '%s' "$self"
    return 0
  fi
  local c
  c=$(find "$HOME/.claude/plugins/cache" -maxdepth 6 -path '*/deliberation/*/server/mcp/index.js' -type f 2>/dev/null | sort -V | tail -1)
  if [ -n "$c" ]; then
    printf '%s' "${c%/server/mcp/index.js}"
    return 0
  fi
  if [ -f "$PWD/server/mcp/index.js" ] && grep -q '"name": "deliberation"' "$PWD/.claude-plugin/plugin.json" 2>/dev/null; then
    printf '%s' "$PWD"
    return 0
  fi
  return 1
}

# "consensus" or "all" for the plugin at $1: the config key `surface`, else the default the
# plugin manifest sets for its MCP servers.
resolve_surface() {
  node "$1/core/surface.js" "$1" 2>/dev/null || printf 'all\n'
}

# Path of the bundled command file $2 in the plugin at $1: commands/, else extras/commands/.
bundled_command() {
  if [ -f "$1/commands/$2.md" ]; then printf '%s' "$1/commands/$2.md"
  else printf '%s' "$1/extras/commands/$2.md"; fi
}

# Path of the file to install as the short name $2: a stub that calls the plugin's own command,
# so a release never leaves an old copy behind, or the command itself when it has no stub.
short_command() {
  if [ -f "$1/extras/aliases/$2.md" ]; then printf '%s' "$1/extras/aliases/$2.md"
  else bundled_command "$1" "$2"; fi
}

# True when ~/.claude/commands is a link into a copy of this plugin, the running one or an old clone:
# the files there are that copy's own commands.
commands_folder_is_plugin() {
  local d
  [ -L "$HOME/.claude/commands" ] && d="$(cd -P "$HOME/.claude/commands" 2>/dev/null && pwd)" || return 1
  grep -qs '"name": "deliberation"' "${d%/commands}/.claude-plugin/plugin.json" "${d%/extras/commands}/.claude-plugin/plugin.json"
}

# Copy the .md file $1 into folder $2 under a name that is free, so no earlier copy is lost.
# noclobber claims the name atomically: another run may be picking one at the same time, and
# only a file this run created may be removed. It lets devices and pipes through, so the name
# is checked first. Sets KEPT_COPY to the path of the copy.
# shellcheck disable=SC2034
keep_copy() {
  local name to n=0
  name="$(basename "$1" .md)"
  mkdir -p "$2" || return 1
  while :; do
    if [ "$n" -eq 0 ]; then to="$2/$name.md"; else to="$2/$name.$n.md"; fi
    KEPT_COPY="$to"
    if [ ! -e "$to" ] && [ ! -L "$to" ] && (umask 077; set -C; : >"$to") 2>/dev/null; then
      cat "$1" >"$to" && return 0
      rm -f "$to"
      return 1
    fi
    [ -e "$to" ] || [ -L "$to" ] || return 1
    if [ -f "$to" ] && [ ! -L "$to" ] && [ ! "$1" -ef "$to" ] && cmp -s "$1" "$to"; then return 0; fi
    n=$((n + 1))
  done
}

# Install $1 as $2. A different file already there is first kept in folder $3. The rename
# replaces a symlink itself, where a plain cp would write into the file it points to.
install_file() {
  local tmp="$2.tmp.$$"
  if [ -e "$2" ] || [ -L "$2" ]; then
    [ -f "$2" ] || return 1
    cmp -s "$1" "$2" && return 0
    keep_copy "$2" "$3" || return 1
  fi
  if cp "$1" "$tmp" && mv -f "$tmp" "$2"; then return 0; fi
  rm -f "$tmp"
  return 1
}

# The report's three line prefixes, used by setup and uninstall (same tags as the doctor report).
ok() { printf '[OK]   %s\n' "$1"; }
warn() { printf '[WARN] %s\n' "$1"; }
fail() { printf '[FAIL] %s\n' "$1"; }
