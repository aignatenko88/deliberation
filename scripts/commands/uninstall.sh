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
for s in deliberation deliberation-codex deliberation-gemini deliberation-grok deliberation-openrouter; do
  claude mcp remove --scope user "$s" >/dev/null 2>&1 || true
done
echo "Removed MCP registrations (user scope)."

# --- rules: the files setup installs, for either surface; any other file stays ---
RULES_DIR="$HOME/.claude/rules/deliberation"
OFF="$HOME/.claude/deliberation-off"
FAILED=""; saved=""
for r in consensus delegation-format model-selection orchestration triggers; do
  dest="$RULES_DIR/$r.md"
  [ -e "$dest" ] || [ -L "$dest" ] || continue
  if [ -f "$dest" ] && ! cmp -s "$PLUGIN_ROOT/rules/$r.md" "$dest" && ! cmp -s "$PLUGIN_ROOT/extras/rules/$r.md" "$dest"; then
    keep_copy "$dest" "$OFF/rules" || { FAILED="$FAILED $dest"; continue; }
    saved="$saved $r.md"
  fi
  rm -f "$dest" || FAILED="$FAILED $dest"
done
rmdir "$RULES_DIR" 2>/dev/null
if [ -d "$RULES_DIR" ]; then echo "Rules: some files are still in $RULES_DIR, and Claude Code still loads them."
else echo "Removed rules dir."; fi
[ -n "$saved" ] && echo "Rules that differ from the bundled ones are kept in $OFF/rules:$saved"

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
if rm -f "$GROK_CACHE"; then echo "Removed Grok file cache."; else FAILED="$FAILED $GROK_CACHE"; fi
rmdir "$CACHE_DIR" 2>/dev/null
[ -d "$CACHE_DIR" ] && echo "Kept sign-off records, sessions and run history in $CACHE_DIR. Delete that folder for a full wipe."

# --- short command aliases: remove ONLY if byte-identical to the bundled command ---
removed=""; kept=""
# Superset of every name any setup version ever installed: `grok-files` and `analyze` are no
# longer installed, but older installs still have them and should still be cleaned up.
for c in ask-gpt ask-gemini ask-grok ask-openrouter ask-all consensus grok-files analyze; do
  dest="$HOME/.claude/commands/$c.md"
  src="$(bundled_command "$PLUGIN_ROOT" "$c")"
  [ ! -e "$dest" ] && continue
  if [ -n "$PLUGIN_ROOT" ] && [ -f "$src" ] && cmp -s "$src" "$dest"; then
    if rm -f "$dest"; then removed="$removed /$c"; else FAILED="$FAILED $dest"; fi
  else
    kept="$kept /$c"
  fi
done
# Obsolete /ask-both (renamed to /ask-all in 1.7.0): remove only if it carries the bundled
# fingerprint, so a user-authored ask-both.md is left untouched.
ob="$HOME/.claude/commands/ask-both.md"
if [ -e "$ob" ] && grep -q "name: ask-both" "$ob" 2>/dev/null && grep -q "deliberation" "$ob" 2>/dev/null; then
  if keep_copy "$ob" "$OFF/commands" && rm -f "$ob"; then removed="$removed /ask-both (copy in $OFF/commands)"
  else FAILED="$FAILED $ob"; fi
elif [ -e "$ob" ]; then
  kept="$kept /ask-both"
fi
echo "Aliases removed:${removed:- none}"
[ -n "$kept" ] && echo "Aliases left untouched (differ from bundled / user-authored):$kept"

echo
# --- verify the removals landed (catches silent sandbox write failures on ~/.claude.json) ---
LEFT="$(node -e 'const fs=require("fs"),h=require("os").homedir();try{const j=JSON.parse(fs.readFileSync(h+"/.claude.json","utf8"));const m=j.mcpServers||{};process.stdout.write(Object.keys(m).filter(k=>k==="deliberation"||k.indexOf("deliberation-")===0).join(" "))}catch(e){process.stdout.write("")}')"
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
