# Extras: the single-shot commands and their rules

The Claude Code plugin in this fork exposes the consensus loop only. This folder holds the
parts that are turned off. They stay in the repository so that upstream changes still merge
and one config line brings them back.

| Path | What it is |
|------|------------|
| `commands/ask-*.md` | `/ask-gpt`, `/ask-gemini`, `/ask-grok`, `/ask-openrouter`, `/ask-all` |
| `commands/grok-files.md` | `/grok-files`, upload management for the Grok bridge |
| `rules/*.md` | Delegation rules for the single-shot tools and the eight experts |
| `aliases/consensus.md` | In use: the short `/consensus` that setup installs, a stub that calls `/deliberation:consensus` |

The MCP tools behind them (`ask-*`, `ask-one`, the expert tools, and the `gemini`, `grok` and
`openrouter` bridge tools) are hidden by the `surface` setting, not deleted. The plugin
manifest sets `DELIBERATION_SURFACE=consensus` for its MCP servers; the config key `surface`
wins over it. Other hosts do not set the variable, so they list every tool as before.

## Bring them back

1. Add `"surface": "all"` to `~/.config/deliberation/config.json`.
2. Run `/deliberation:setup`. It installs the rule files from `extras/rules/`, and its
   short-name step installs `/ask-gpt` and the others from `extras/commands/`.
3. Restart Claude Code, so the MCP servers list every tool again.
4. Run `/deliberation:setup` again after each update: these rule files and short names are copies.

The commands come back as short names only (`/ask-gpt`), not as `/deliberation:ask-gpt`.

## Turn them off again

Remove the `surface` line or set it to `"consensus"`, run `/deliberation:setup`, and restart
Claude Code. Setup removes the extra rule files and the short names it installed. A short
name that no longer matches the bundled file is left in place and named in the output.
