#!/usr/bin/env bash
# Copy the short command names into ~/.claude/commands. An existing file is reported, not changed.
#
# Lives in a file rather than inline in the command prompt because a PreToolUse command
# analyzer has to parse whatever the agent pastes into Bash, and a 60-160 line script with
# functions is enough to make one give up and block the call. One file, one invocation.

set -u

# shellcheck source=scripts/commands/lib.sh
. "$(dirname "$0")/lib.sh"
PLUGIN_ROOT="$(resolve_plugin_root)" || { echo "Error: cannot locate the Deliberation plugin root."; exit 1; }
mkdir -p "$HOME/.claude/commands" || exit 1
collisions=""
failed=""
names="consensus"
# The single-shot commands live in extras/ and have no /deliberation: form, so with every
# tool listed their short names are the only way to reach them.
[ "$(resolve_surface "$PLUGIN_ROOT")" = "all" ] && names="ask-gpt ask-gemini ask-grok ask-openrouter ask-all grok-files consensus"
for c in $names; do
  dest="$HOME/.claude/commands/$c.md"
  if [ -e "$dest" ] || [ -L "$dest" ]; then collisions="$collisions $c"
  elif install_file "$(bundled_command "$PLUGIN_ROOT" "$c")" "$dest" ""; then echo "installed /$c"
  else failed="$failed $c"; fi
done
echo "COLLISIONS:${collisions:- none}"
if [ -e "$HOME/.claude/commands/analyze.md" ]; then echo "LEGACY_ANALYZE:$HOME/.claude/commands/analyze.md"; fi
if [ -n "$failed" ]; then
  echo "FAILED:$failed"
  exit 1
fi
