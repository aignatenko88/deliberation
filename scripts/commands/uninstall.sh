#!/usr/bin/env bash
# Remove the deliberation MCP registrations and report what is left behind.
#
# Lives in a file rather than inline in the command prompt because a PreToolUse command
# analyzer has to parse whatever the agent pastes into Bash, and a 60-160 line script with
# functions is enough to make one give up and block the call. One file, one invocation.

set -u

# shellcheck source=scripts/commands/lib.sh
. "$(dirname "$0")/lib.sh"

# --- resolve plugin root (non-fatal): env var -> cache (highest semver) -> current checkout ---
# Only the checks against the bundled files need it. Empty is fine: every file then counts as edited.
PLUGIN_ROOT="$(resolve_plugin_root || true)"

# --- MCP registrations (namespaced + unified) ---
# `deliberation-codex` is legacy: it was dropped from the manifest (codex-cli ships no MCP
# server), but an older install may still have a user-scope copy. Keep removing it.
for s in $PLUGIN_SERVERS; do
  claude mcp remove --scope user "$s" >/dev/null 2>&1 || true
done
echo "Removed MCP registrations (user scope)."

FAILED=""; saved=""
OFF="$HOME/.claude/deliberation-off"
RULES_DIR="$HOME/.claude/rules/deliberation"
for d in "$HOME/.claude" "$HOME/.claude/rules" "$RULES_DIR" "$HOME/.claude/commands"; do
  if [ -d "$d" ] && [ ! -L "$d" ] && { [ ! -r "$d" ] || [ ! -x "$d" ]; }; then FAILED="$FAILED $d"; fi
done

# Keep a copy of $1 in folder $2, then remove it. A file that is gone by now was handled by
# another run.
retire() {
  if keep_copy "$1" "$2" && rm -f "$1"; then saved="$saved $KEPT_COPY"
  elif [ -e "$1" ]; then FAILED="$FAILED $1"; fi
}

# --- rules: the files setup installs, for either surface; any other file stays ---
if [ -L "$RULES_DIR" ]; then
  # The files behind a link can be the plugin's own, so only the link goes.
  if rm -f "$RULES_DIR"; then echo "Removed the link $RULES_DIR. The folder it pointed to is unchanged."
  else FAILED="$FAILED $RULES_DIR"; fi
else
  for r in consensus delegation-format model-selection orchestration triggers; do
    dest="$RULES_DIR/$r.md"
    if [ -f "$dest" ] && ! cmp -s "$PLUGIN_ROOT/rules/$r.md" "$dest" && ! cmp -s "$PLUGIN_ROOT/extras/rules/$r.md" "$dest"; then
      retire "$dest" "$OFF/rules"
    elif [ -e "$dest" ] || [ -L "$dest" ]; then rm -f "$dest" || FAILED="$FAILED $dest"; fi
  done
  rmdir "$RULES_DIR" 2>/dev/null
  left="$(find "$RULES_DIR" -name '*.md' 2>/dev/null)"
  if [ -n "$left" ]; then printf 'Rules still in place, and Claude Code may still load them:\n%s\n' "$left"
  elif [ -z "$FAILED" ]; then echo "Removed the installed rules."; fi
fi

# --- Grok dedup cache; metadata only, safe to drop. Canonical XDG. ---
# The same folder holds sign-off records, sessions and run history, so only this file goes.
# Mirror core/paths.js: a RELATIVE XDG_CACHE_HOME is ignored and the default ~/.cache used.
if [ -n "${XDG_CACHE_HOME:-}" ] && [ "${XDG_CACHE_HOME#/}" != "${XDG_CACHE_HOME}" ]; then
  CACHE_BASE="$XDG_CACHE_HOME"
else
  CACHE_BASE="$HOME/.cache"
fi
CACHE_DIR="$CACHE_BASE/deliberation"
GROK_CACHE="$CACHE_DIR/grok-files.json"
if rm -f "$GROK_CACHE"; then echo "Removed the Grok file cache in $CACHE_DIR."
else FAILED="$FAILED $GROK_CACHE"; fi
if [ -n "${DELIBERATION_CACHE:-}" ] && [ -e "$DELIBERATION_CACHE" ] && [ ! "$DELIBERATION_CACHE" -ef "$GROK_CACHE" ]; then
  echo "Left the Grok file cache set by DELIBERATION_CACHE: $DELIBERATION_CACHE"
fi
rmdir "$CACHE_DIR" 2>/dev/null
[ -d "$CACHE_DIR" ] && echo "Kept the rest of $CACHE_DIR: by default it holds sign-off records, sessions and run history."

# --- short command aliases: remove ONLY if byte-identical to the bundled command ---
removed=""; kept=""; linked=""; broken=""
# Superset of every name any setup version ever installed: `grok-files` and `analyze` are no
# longer installed, but older installs still have them and should still be cleaned up.
for c in ask-gpt ask-gemini ask-grok ask-openrouter ask-all consensus grok-files analyze; do
  dest="$HOME/.claude/commands/$c.md"
  src="$(bundled_command "$PLUGIN_ROOT" "$c")"
  # The short name is a stub now. Setup used to copy the whole command.
  stub="$(short_command "$PLUGIN_ROOT" "$c")"
  if [ ! -e "$dest" ]; then
    if [ -L "$dest" ]; then broken="$broken /$c"; fi
    continue
  fi
  if [ ! -L "$dest" ] && { [ "$src" -ef "$dest" ] || [ "$stub" -ef "$dest" ]; }; then
    linked="$linked $dest"
  elif [ -n "$PLUGIN_ROOT" ] && { { [ -f "$src" ] && cmp -s "$src" "$dest"; } || { [ -f "$stub" ] && cmp -s "$stub" "$dest"; }; }; then
    if rm -f "$dest"; then removed="$removed /$c"; else FAILED="$FAILED $dest"; fi
  else
    kept="$kept /$c"
  fi
done
# Obsolete /ask-both (renamed to /ask-all in 1.7.0): remove only if it carries the bundled
# fingerprint, so a user-authored ask-both.md is left untouched.
ob="$HOME/.claude/commands/ask-both.md"
if [ -e "$ob" ] && grep -q "name: ask-both" "$ob" 2>/dev/null && grep -q "deliberation" "$ob" 2>/dev/null; then
  retire "$ob" "$OFF/commands"
  [ -e "$ob" ] || removed="$removed /ask-both"
elif [ -e "$ob" ]; then
  kept="$kept /ask-both"
elif [ -L "$ob" ]; then
  broken="$broken /ask-both"
fi
echo "Aliases removed:${removed:- none}"
[ -n "$saved" ] && echo "Copies of files that may hold your edits:$saved"
[ -n "$linked" ] && echo "Left in place because they are the plugin's own files (a linked folder or a hard link):$linked"
[ -n "$broken" ] && echo "Broken links left in $HOME/.claude/commands:$broken"
[ -n "$kept" ] && echo "Aliases left untouched (differ from bundled / user-authored):$kept"

echo
# --- verify the removals landed (catches silent sandbox write failures on ~/.claude.json) ---
LEFT="$(userscope_servers plugin)"
own="$(userscope_servers own 2>/dev/null)"
if [ -n "$own" ]; then echo "MCP entries that are not from this plugin, left in place: $own"; fi
if [ -n "$LEFT" ]; then
  echo "CRITICAL: these MCP entries still remain: $LEFT"
  echo "A Bash sandbox likely blocked the write to ~/.claude.json. Re-run /deliberation:uninstall"
  echo "with the sandbox DISABLED (see /sandbox)."
  echo
fi
if [ -n "$FAILED" ]; then
  echo "CRITICAL: could not remove:$FAILED"
  echo
fi
[ -z "$LEFT$FAILED" ] || exit 1
echo "Uninstall complete. Restart Claude Code so the removed MCP servers drop from the session."
echo "To reinstall: /deliberation:setup"
