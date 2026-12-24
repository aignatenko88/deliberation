---
name: uninstall
description: Uninstall Deliberation (remove MCP config and rules)
allowed-tools: Bash, Read, AskUserQuestion
timeout: 30000
---

# Uninstall

Remove Deliberation from Claude Code: MCP registrations, installed rules, the local Grok file cache,
and any short command aliases that `/setup` copied.

This runs as one confirmation turn, then ONE main Bash call. Do not batch the Bash call with the
AskUserQuestion.

## Step 1: Confirm

Ask with `AskUserQuestion` (this turn has NO Bash call): "Remove Deliberation MCP servers, rules,
Grok file cache, and short command aliases? Sign-off records, sessions and the config stay." Options: "Yes, uninstall" / "No, cancel".

If cancelled, stop here.

## Step 2: Remove everything

> Run the block below as ONE Bash call. Do NOT split it, and do NOT batch it with any other tool
> call. Every removal is tolerant of absence (no error if already gone).
>
> **Run it with the Bash sandbox DISABLED.** It writes `~/.claude.json` (MCP removal) and deletes
> under `~/.claude/`; a sandbox blocks those and the servers stay registered. The block verifies
> the removal at the end. If an entry of the plugin or a file survives, it prints a `CRITICAL`
> line and exits 1.

It removes the servers that the plugin registered (`deliberation` and its `-codex`, `-gemini`, `-grok`
and `-openrouter` bridges; any other `deliberation-…` server is yours and stays), the rule
files that setup installs, the Grok file cache (`grok-files.json`), and only the aliases that are
byte-identical to the bundled commands (a user-authored same-named command is left untouched).
A rule file that differs from the bundled one is first copied to `~/.claude/deliberation-off/rules`.
A Grok cache that `DELIBERATION_CACHE` moved elsewhere stays, and the script names it.
Other files in the rules folder stay. If that folder is a link, only the link is removed.

```bash
bash "${CLAUDE_PLUGIN_ROOT}/scripts/commands/uninstall.sh"
```

If your host does not set `CLAUDE_PLUGIN_ROOT` (see [docs/hosts/](../docs/hosts/)),
pass the plugin directory instead: `bash <plugin-root>/scripts/commands/uninstall.sh`.

After it runs, report the printed summary, including every path it kept. On a `CRITICAL` line
say what is left and do not call the uninstall complete. The plugin itself is removed via `/plugin` (this command
only cleans up the user-scope MCP registrations, rules, cache, and copied aliases).

## Notes

- Grok remote uploads (only when the Grok bridge was in use, with `"surface": "all"`): if you
  still have `XAI_API_KEY` and want to drain xAI-side uploads before
  uninstalling, run `/grok-files prune --older-than 0s --yes` (or `/grok-files gc` to see what is
  already gone) BEFORE Step 2.
- Sign-off records, run records, saved sessions, run history and the debug log are left in place in
  `~/.cache/deliberation` (or under `XDG_CACHE_HOME`). The script prints the path. Remove the
  folder manually for a full wipe.
- Copies of edited files stay in `~/.claude/deliberation-off`.
- Config is left in place - it holds your OpenRouter model setup and API-key env names. Remove it
  manually if you want a full wipe, with `carry.key` next to it: `~/.config/deliberation/config.json` (Windows:
  `%APPDATA%\deliberation\config.json`), or the path set by `DELIBERATION_CONFIG`.
