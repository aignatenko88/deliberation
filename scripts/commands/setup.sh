#!/usr/bin/env bash
# Interactive setup: resolve the plugin root, seed the config, and report what is present.
#
# Lives in a file rather than inline in the command prompt because a PreToolUse command
# analyzer has to parse whatever the agent pastes into Bash, and a 60-160 line script with
# functions is enough to make one give up and block the call. One file, one invocation.

set -u

# shellcheck source=scripts/commands/lib.sh
. "$(dirname "$0")/lib.sh"

# --- resolve plugin root: env var -> marketplace cache (highest semver) -> current checkout ---
# A candidate is valid only if it contains server/mcp/index.js.
PLUGIN_ROOT="$(resolve_plugin_root)" || { echo "Error: cannot locate the Deliberation plugin root. Install via /plugin, run from the plugin checkout, or set CLAUDE_PLUGIN_ROOT."; exit 1; }

# --- config path: env override > canonical XDG ---
# Mirrors core/paths.js: DELIBERATION_CONFIG wins; else the canonical
# ${XDG_CONFIG_HOME or ~/.config}/deliberation/config.json. Per the XDG spec a
# RELATIVE XDG_CONFIG_HOME is ignored and the default used.
if [ -n "${DELIBERATION_CONFIG:-}" ]; then
  CFG="$DELIBERATION_CONFIG"
else
  if [ -n "${XDG_CONFIG_HOME:-}" ] && [ "${XDG_CONFIG_HOME#/}" != "${XDG_CONFIG_HOME}" ]; then
    XDG_BASE="$XDG_CONFIG_HOME"
  else
    XDG_BASE="$HOME/.config"
  fi
  CFG="$XDG_BASE/deliberation/config.json"
fi

# --- sessions store dir: env override > canonical XDG cache ---
# Mirrors core/paths.js resolveSessionsDir / canonicalCacheDir: DELIBERATION_SESSIONS
# wins; else ${XDG_CACHE_HOME or ~/.cache}/deliberation/sessions. A RELATIVE
# XDG_CACHE_HOME is ignored (XDG spec) and the default used.
if [ -n "${DELIBERATION_SESSIONS:-}" ]; then
  SESSIONS_DIR="$DELIBERATION_SESSIONS"
else
  if [ -n "${XDG_CACHE_HOME:-}" ] && [ "${XDG_CACHE_HOME#/}" != "${XDG_CACHE_HOME}" ]; then
    CACHE_BASE="$XDG_CACHE_HOME"
  else
    CACHE_BASE="$HOME/.cache"
  fi
  SESSIONS_DIR="$CACHE_BASE/deliberation/sessions"
fi

# --- seed a default config on first run (never clobber an existing file) ---
# Two GPT voices through codex; Gemini, Grok and OpenRouter disabled, with two disabled
# OpenRouter example records. Edit $CFG to turn a provider or the models on, then re-run setup.
CONFIG_CREATED=0
if [ ! -f "$CFG" ]; then
  mkdir -p "$(dirname "$CFG")"
  if cp "$PLUGIN_ROOT/config/config.default.json" "$CFG" 2>/dev/null; then
    CONFIG_CREATED=1
    # Point $schema at this install's own schema file, so an editor accepts what this server does.
    # shellcheck disable=SC2016
    node -e 'const fs=require("fs");const a=process.argv;const j=JSON.parse(fs.readFileSync(a[1],"utf8"));j["$schema"]=require(a[2]+"/core/schema-ref.js").schemaRef();fs.writeFileSync(a[1],JSON.stringify(j,null,2)+"\n")' "$CFG" "$PLUGIN_ROOT" 2>/dev/null || true
  else
    echo "WARN: could not seed default config at $CFG"
  fi
fi

# Helpers take their first arg WITHOUT the literal $1/$2 tokens: Claude Code
# interpolates $1..$9 / $ARGUMENTS in a command body before bash runs, and this is a
# no-arg command, so any $1 here would be blanked. `for x in "$@"; do break; done`
# binds x to the first arg; the guarded shift drops it so "$@" is the remainder.
# `$@` is NOT a slash-command placeholder, so it survives intact.
json_eval() {
  local prog="" ; for prog in "$@"; do break; done ; [ "$#" -gt 0 ] && shift
  node -e "$prog" "$CFG" "$@" 2>/dev/null
}
# openrouter on iff providers.openrouter.enabled!=false AND (>=1 models record OR defaultModel).
# Unified v1 shape: connection lives under providers.openrouter; models is the top-level map.
openrouter_enabled() {
  json_eval 'try{const c=require(process.argv[1]);const p=(c.providers&&c.providers.openrouter)||{};const hasModel=(c.models&&typeof c.models==="object"&&Object.keys(c.models).length)||p.defaultModel;const on=p.enabled!==false&&hasModel;process.stdout.write(on?"1":"0")}catch(e){process.stdout.write("0")}'
}
or_key_env() {
  json_eval 'try{const c=require(process.argv[1]);const p=(c.providers&&c.providers.openrouter)||{};process.stdout.write(p.apiKeyEnv||"OPENROUTER_API_KEY")}catch(e){process.stdout.write("OPENROUTER_API_KEY")}'
}
# sessions: "ON|OFF" + max records + max age, rendering -1 as "unlimited". Missing
# config or block => default OFF / 200 / 30d. Output shape: "<ON|OFF>|<recs>|<age>".
sessions_summary() {
  json_eval 'try{const c=require(process.argv[1]);const s=c.sessions||{};const on=s.persist===true?"ON":"OFF";const mr=Number.isInteger(s.maxRecords)?s.maxRecords:200;const md=Number.isInteger(s.maxAgeDays)?s.maxAgeDays:30;const recs=mr===-1?"unlimited":String(mr);const age=md===-1?"unlimited":md+"d";process.stdout.write(on+"|"+recs+"|"+age)}catch(e){process.stdout.write("OFF|200|30d")}'
}

# Remove a user-scope MCP registration so it cannot shadow the manifest entry. Tolerant of absence.
remove_mcp() {
  local name="" ; for name in "$@"; do break; done
  claude mcp remove --scope user "$name" >/dev/null 2>&1 || true
}
# List any user-scope deliberation-* / deliberation entries in ~/.claude.json (a sandbox blocks
# WRITES to it, not reads, so this read is the source of truth). Echoes a space-joined list.
stale_userscope() {
  node -e 'const fs=require("fs"),h=require("os").homedir();try{const j=JSON.parse(fs.readFileSync(h+"/.claude.json","utf8"));const m=j.mcpServers||{};process.stdout.write(Object.keys(m).filter(k=>k==="deliberation"||k.indexOf("deliberation-")===0).join(" "))}catch(e){process.stdout.write("")}'
}

# --- CLI presence (external tools; bridges ship with the plugin so are not checked) ---
# Read --version from stdout only. Folding in stderr (2>&1) would capture codex's
# "WARNING: proceeding, even though we could not update PATH" line (emitted when codex
# cannot rewrite PATH, e.g. under a sandbox) and report it as the version. The grep
# fallback covers builds that print the version on stderr while still dropping the warning.
if command -v codex >/dev/null 2>&1; then
  CODEX_STATUS="$(codex --version 2>/dev/null | head -1)"
  [ -z "$CODEX_STATUS" ] && CODEX_STATUS="$(codex --version 2>&1 | grep -ivE 'warning|could not update path' | head -1)"
  [ -z "$CODEX_STATUS" ] && CODEX_STATUS="installed"
else
  CODEX_STATUS="MISSING (npm i -g @openai/codex)"
fi
command -v agy   >/dev/null 2>&1 && AGY_STATUS="installed (opt-in; only needed for Gemini workspace-write or with no API key)" || AGY_STATUS="not installed (optional; only needed for Gemini workspace-write)"
# Gemini's default path is an AI Studio API key; the value is never printed.
if [ -n "${GEMINI_API_KEY:-}" ]; then GEMINI_KEY_STATUS="set (GEMINI_API_KEY)"
elif [ -n "${GOOGLE_API_KEY:-}" ]; then GEMINI_KEY_STATUS="only GOOGLE_API_KEY (read only with providers.gemini.transport \"api\"; export GEMINI_API_KEY to use it by default)"
else GEMINI_KEY_STATUS="MISSING (export GEMINI_API_KEY=...; key from https://aistudio.google.com/apikey)"; fi

# --- keep the plugin manifest as the only MCP registration ---
# The manifest (inline mcpServers in .claude-plugin/plugin.json) registers the servers with
# ${CLAUDE_PLUGIN_ROOT}, which Claude Code re-resolves on each load. Clear any user-scope copies
# so they cannot shadow it.
# Per-provider enable/disable is gated in config via the unified server's fan-out (/ask-all,
# /consensus); the direct provider tools always load.
# `deliberation-codex` is legacy: it was dropped from the manifest (codex-cli ships no MCP
# server), but an older install may still have a user-scope copy. Keep removing it.
for s in deliberation deliberation-codex deliberation-gemini deliberation-grok deliberation-openrouter; do
  remove_mcp "$s"
done

# OpenRouter auth note (the manifest registers the server; this is only a key reminder).
if [ "$(openrouter_enabled)" = "1" ]; then
  KEYENV="$(or_key_env)"; [ -z "$(printenv "$KEYENV" 2>/dev/null)" ] && echo "Note: \$$KEYENV is empty; OpenRouter calls return auth errors until you export it."
fi

# --- rules for the surface in use ---
# rules/ serves the consensus surface: scripts/session-rule.js prints it at every session start,
# so a copy here would only go stale. extras/rules/ serves the full surface and is too long for
# a hook, so it is installed. Every other bundled rule file is removed, but never through a
# linked folder: the files behind the link can be the plugin's own.
SURFACE="$(resolve_surface "$PLUGIN_ROOT")"
RULES_DIR="$HOME/.claude/rules/deliberation"
RULES_BACKUP="$HOME/.claude/deliberation-off/rules"
RULES_REPLACED=""; RULES_FAILED=""; RULES_LINKED=""
for f in "$PLUGIN_ROOT"/rules/*.md "$PLUGIN_ROOT"/extras/rules/*.md; do
  if [ "$SURFACE" = "all" ] && [ "${f#"$PLUGIN_ROOT/extras/"}" != "$f" ]; then continue; fi
  r="$(basename "$f")"
  dest="$RULES_DIR/$r"
  [ -e "$dest" ] || continue
  if [ -L "$RULES_DIR" ]; then RULES_LINKED="$RULES_LINKED $r"; continue; fi
  differs=""
  cmp -s "$f" "$dest" || differs=1
  if { [ -n "$differs" ] && ! keep_copy "$dest" "$RULES_BACKUP"; } || ! rm -f "$dest"; then
    # A file that is gone by now was moved by another setup run.
    [ ! -e "$dest" ] || RULES_FAILED="$RULES_FAILED $r"
  elif [ -n "$differs" ]; then RULES_REPLACED="$RULES_REPLACED $r"; fi
done
if [ "$SURFACE" = "all" ]; then
  mkdir -p "$RULES_DIR"
  for f in "$PLUGIN_ROOT"/extras/rules/*.md; do
    r="$(basename "$f")"
    dest="$RULES_DIR/$r"
    differs=""
    if [ -e "$dest" ] && ! cmp -s "$f" "$dest"; then differs=1; fi
    if ! install_file "$f" "$dest" "$RULES_BACKUP"; then RULES_FAILED="$RULES_FAILED $r"
    elif [ -n "$differs" ]; then RULES_REPLACED="$RULES_REPLACED $r"; fi
  done
elif [ ! -L "$RULES_DIR" ]; then rmdir "$RULES_DIR" 2>/dev/null; fi
RULE_COUNT=$(find "$RULES_DIR" -maxdepth 1 -name '*.md' 2>/dev/null | wc -l | tr -d ' ')

# --- short names of the commands that are turned off ---
# A copy equal to the bundled file is deleted. An older or edited copy of a bundled command
# moves to a backup folder, so nothing of the user's is lost. Any other file stays.
ALIASES_OFF=""; ALIASES_MOVED=""; ALIASES_KEPT=""; ALIASES_FAILED=""
ALIAS_BACKUP="$HOME/.claude/deliberation-off/commands"
if [ "$SURFACE" != "all" ]; then
  for f in "$PLUGIN_ROOT"/extras/commands/*.md; do
    [ -e "$f" ] || continue
    c="$(basename "$f" .md)"
    dest="$HOME/.claude/commands/$c.md"
    [ -e "$dest" ] || continue
    if cmp -s "$f" "$dest"; then
      if rm -f "$dest"; then ALIASES_OFF="$ALIASES_OFF /$c"
      else ALIASES_FAILED="$ALIASES_FAILED /$c"; fi
    elif grep -q "^name: $c\$" "$dest" 2>/dev/null && grep -q "mcp__deliberation" "$dest" 2>/dev/null; then
      if keep_copy "$dest" "$ALIAS_BACKUP" && rm -f "$dest"; then ALIASES_MOVED="$ALIASES_MOVED /$c"
      elif [ -e "$dest" ]; then ALIASES_FAILED="$ALIASES_FAILED /$c"; fi
    elif [ -e "$dest" ]; then
      ALIASES_KEPT="$ALIASES_KEPT /$c"
    fi
  done
fi

# --- confirm no user-scope entry shadows the manifest (catches a sandbox-blocked write) ---
# A sandbox blocks the WRITE to ~/.claude.json, so a user-scope entry can survive the removal
# above. Collect anything that remains; clean state is empty.
USERSCOPE_LEFT="$(stale_userscope)"

# --- status ---
echo
echo "Deliberation setup"
echo "--------------------------------------------------"
echo "Codex CLI:       $CODEX_STATUS"
echo "Gemini API key:  $GEMINI_KEY_STATUS"
echo "Antigravity CLI: $AGY_STATUS"
if command -v agy >/dev/null 2>&1; then
  echo "                 Terms note: https://antigravity.google/terms section 6 lists \"Using third party software,"
  echo "                 tools, or services to access the Service (e.g. using OpenClaw with Antigravity OAuth)\" as a"
  echo "                 breach that \"may be grounds for suspension or termination of your Antigravity and/or"
  echo "                 Gemini CLI accounts\". deliberation drives agy as third-party software; use it at your own risk."
fi
echo "Config file:     $CFG"
[ "$CONFIG_CREATED" = "1" ] && echo "                 (created from default - two GPT voices through codex on; Gemini, Grok and OpenRouter off, 2 example models off)"
echo "                 Edit it to enable another provider or the example models, then re-run /deliberation:setup."
SESS="$(sessions_summary)"; SESS_STATE="${SESS%%|*}"; SESS_REST="${SESS#*|}"; SESS_RECS="${SESS_REST%%|*}"; SESS_AGE="${SESS_REST#*|}"
echo "Sessions:        persistence $SESS_STATE (opt-in; default OFF)"
[ "$SESS_STATE" = "OFF" ] && echo "                 turn on: set \"sessions\": { \"persist\": true } in $CFG"
echo "                 store: $SESSIONS_DIR (max records: $SESS_RECS, max age: $SESS_AGE; -1 = unlimited)"
echo "Surface:         $SURFACE$([ "$SURFACE" = "all" ] && echo " (every tool)" || echo " (consensus only; \"surface\": \"all\" in the config brings the other tools back)")"
if [ "$SURFACE" = "all" ]; then echo "Rules:           $RULE_COUNT files in ~/.claude/rules/deliberation/"
else echo "Rules:           loaded by the plugin at every session start$([ "$RULE_COUNT" = "0" ] || echo "; other files in ~/.claude/rules/deliberation/: $RULE_COUNT")"; fi
[ -n "$RULES_LINKED" ] && echo "                 $RULES_DIR is a link, so setup left these old files behind it:$RULES_LINKED. Remove the link."
[ -n "$RULES_REPLACED" ] && echo "                 older or edited copies kept in $RULES_BACKUP:$RULES_REPLACED"
if [ -n "$RULES_FAILED" ]; then
  echo "                 CRITICAL - could not install or remove:$RULES_FAILED"
  echo "                 Remove a broken link of that name first. If a Bash sandbox blocked the write,"
  echo "                 re-run /deliberation:setup with the sandbox DISABLED (see /sandbox)."
fi
[ -n "$ALIASES_OFF" ] && echo "Short names:     removed$ALIASES_OFF (their tools are turned off)"
[ -n "$ALIASES_MOVED" ] && echo "Short names:     moved$ALIASES_MOVED to $ALIAS_BACKUP (older or edited copies)"
[ -n "$ALIASES_FAILED" ] && echo "Short names:     CRITICAL - could not remove$ALIASES_FAILED from ~/.claude/commands"
[ -n "$ALIASES_KEPT" ] && echo "Short names:     left$ALIASES_KEPT in ~/.claude/commands (not bundled files; their tools are turned off)"
echo "Grok auth:       $([ -n "${XAI_API_KEY:-}" ] && echo "XAI_API_KEY set" || echo "XAI_API_KEY not set (calls return missing-auth)")"
echo "OpenRouter auth: $([ -n "${OPENROUTER_API_KEY:-}" ] && echo set || echo "not set")"
if [ -n "$USERSCOPE_LEFT" ]; then
  echo "MCP servers:     CRITICAL - user-scope entries shadow the manifest:$USERSCOPE_LEFT"
  echo "                 A Bash sandbox most likely blocked the write to ~/.claude.json. Re-run"
  echo "                 /deliberation:setup with the sandbox DISABLED (see /sandbox)."
else
  echo "MCP servers:     registered by the plugin manifest (inline in .claude-plugin/plugin.json); load on enable."
  echo "                 'claude mcp list' shows them once the plugin loads."
fi
echo
echo "Updates: turn on auto-update for this marketplace in /plugin > Marketplaces. A new version loads at the next start."
echo "If the deliberation-* tools are not visible yet, run /reload-plugins or restart Claude Code."
[ -z "$RULES_FAILED$ALIASES_FAILED$USERSCOPE_LEFT" ]
