#!/usr/bin/env bash
# Overwrite the user-scope copies of the commands named as arguments. A file that differs from
# the bundled one is first kept in ~/.claude/deliberation-off/commands.
#
# Was a template in the setup prompt (`for c in <collided names>`), which meant the agent
# hand-built a shell loop every run and no linter could ever see it. The names are
# arguments now, so this is a real script: shellcheck can read it and an analyzer can
# parse the call.

set -u

# shellcheck source=scripts/commands/lib.sh
. "$(dirname "$0")/lib.sh"

if [ "$#" -eq 0 ]; then
  echo "usage: ${0##*/} <command-name>..." >&2
  exit 2
fi

PLUGIN_ROOT="$(resolve_plugin_root)" || {
  echo "Error: cannot locate the Deliberation plugin root."
  exit 1
}

BACKUP="$HOME/.claude/deliberation-off/commands"
failed=0
mkdir -p "$HOME/.claude/commands" || exit 1
for c in "$@"; do
  src="$(short_command "$PLUGIN_ROOT" "$c")"
  case "$c" in */*) src="" ;; esac
  if [ ! -f "$src" ]; then
    echo "Error: no bundled command named $c" >&2
    failed=1
    continue
  fi
  dest="$HOME/.claude/commands/$c.md"
  if [ "$HOME/.claude/commands" -ef "$(dirname "$(bundled_command "$PLUGIN_ROOT" "$c")")" ] && ! cmp -s "$src" "$dest"; then
    echo "Error: $dest is the plugin's own file, because ~/.claude/commands is a link to it. Remove the link and try again." >&2
    failed=1
    continue
  fi
  kept=""
  if [ -e "$dest" ] && ! cmp -s "$src" "$dest"; then kept=" (the previous file is in $BACKUP)"; fi
  if install_file "$src" "$dest" "$BACKUP"; then
    echo "overwrote /$c$kept"
  else
    echo "Error: could not overwrite $dest. If it is a broken link, remove it and try again." >&2
    failed=1
  fi
done
exit "$failed"
