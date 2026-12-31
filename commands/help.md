---
name: help
description: Show how to use Deliberation here - what each command does, when to reach for it, and real prompts you can paste right now. Read-only.
allowed-tools: Bash
timeout: 15000
---

# Help

Deliberation gets a plan, a change or a decision checked by a second model without
leaving your editor. You ask for consensus; Claude commits a verdict first, one external
model (GPT, or Gemini when GPT cannot answer) reviews the same material, and the run ends
when both agree. The reviewer advises only - it never edits your files.

## Step 1: One quick look at your setup (ONE Bash call)

```bash
bash "${CLAUDE_PLUGIN_ROOT}/scripts/commands/help.sh"
```

If the host is not Claude Code, tell the user the commands work the same way but
the exact syntax can differ on their host, and point them at the per-host guides
in the project's `docs/hosts/`. Then show the rest of this guide.

## Step 2: Show the guide

Render the sections below. Keep it tight - this is a cheat sheet, not a manual.

### What each command is for

| Command | Use it when |
|---------|-------------|
| `/consensus` | You want a second model to check a plan, a change or a decision before you act on it. |
| `/deliberation:analyze` | You want to see which models are slow or rarely add anything. |
| `/look` | You want reviews with banners (`full`) or plain (`minimal`). In an older Claude Code: `/deliberation:change-look` |
| `/deliberation:stats` | You want to see the numbers and ratings kept on this machine about your finished runs, with every field. |
| `/deliberation:doctor` | Something looks broken - commands missing, providers failing, empty analyze. |
| `/deliberation:ping-models` | You changed keys, models or timeouts and want each model to answer once before a real run (one short billed call each, plus one retry on a transient error). |
| `/deliberation:dashboard` | You want to watch runs live in a browser as state graphs, with history, config, health and stats. Local machine only; turn on `dashboard.enabled` first. |
| `/deliberation:codex-login` | GPT has no login on this machine (e.g. a Claude Code web session): get a ChatGPT link + code. |
| `/deliberation:reload-mcp` | You updated Deliberation and want to cycle the dashboard daemon and audit MCP workers. |
| `/deliberation:setup` | First install, or to repair the install. |

The single-shot commands (`/ask-gpt`, `/ask-gemini`, `/ask-grok`, `/ask-openrouter`,
`/ask-all`) are turned off in this install. `extras/README.md` in the plugin folder says
how to bring them back.

### Prompts you can paste right now

```text
# Check a plan before you run it
/consensus Review the migration plan in docs/plan.md. What breaks on rollback?

# Review the change in hand
/consensus Review the current diff for real bugs, security issues, and missing tests.

# Make a hard call
/consensus Should this be a config migration or a backward-compatible fallback? Tradeoffs: <paste them>

# Hand a stubborn bug to the debugger
/consensus As the debugger: why does this test fail intermittently? <paste the error>

# Use every configured model for a decision that is expensive to get wrong
/consensus with all models: keep provider routing in one module or split it per provider?

# Get signed proof of approval (asks for your signatures)
/consensus sign off the release plan in docs/release.md

# Plain words work too
get consensus on the retry design in src/queue.js
```

### Tips

- Add an expert by name to sharpen the answer: "as the security-analyst, ..." or
  "have the code-reviewer ...". The eight experts: architect, plan-reviewer,
  scope-analyst, code-reviewer, security-analyst, researcher, debugger, writing-editor.
- Point at files in your prompt - the reviewer reads them.
- A run takes a few minutes. It starts only when you ask for it.
- Stuck? Run `/deliberation:doctor`. Curious which models earn their slot? `/deliberation:analyze`.

## Rules

- Read-only. This command only explains - it changes nothing.
- Keep it short and concrete. Lead with the paste-ready prompts; skip the theory.
- Be honest about the host: if it is not Claude Code, say the syntax may differ.
