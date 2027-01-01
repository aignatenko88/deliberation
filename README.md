<img src="assets/logo.svg#gh-light-mode-only" alt="Deliberation" width="322" height="64">
<img src="assets/logo-dark.svg#gh-dark-mode-only" alt="Deliberation" width="322" height="64">

# Deliberation - second opinion for coding agents

[![npm](https://img.shields.io/npm/v/@antonbabenko/deliberation-mcp)](https://www.npmjs.com/package/@antonbabenko/deliberation-mcp) [![Validate](https://github.com/antonbabenko/deliberation/actions/workflows/validate.yml/badge.svg?branch=master)](https://github.com/antonbabenko/deliberation/actions/workflows/validate.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A second opinion from other models before you ship. Any host, any vendor, one verdict, and the disagreement stays visible.

> **This is a fork.** It runs the review panel on the Codex CLI with two GPT models and can add Gemini 4 Carbon over an API key, next to them or on its own. Its Claude Code plugin offers `/consensus` only. To install it, follow [Using this fork](#using-this-fork). The Quickstart below installs the upstream plugin, which has none of these changes.

Deliberation is an MCP server and Claude Code plugin. In `/consensus`, your agent records its own verdict before it sees the panel. GPT, Gemini, Grok, local, and OpenRouter models then review the same plan independently. The agent cannot approve a round on its own vote, and every issue it dismisses keeps a written reason in the report. Consensus can be wrong, so the dissent stays in the report and the final call stays with a human. You need at least one provider: a logged-in `codex` or `agy` CLI, an xAI, OpenRouter or Amazon Bedrock key, or a local Ollama or LM Studio model.

Quickstart in Claude Code:

```
/plugin marketplace add antonbabenko/agent-plugins
/plugin install deliberation@antonbabenko
/deliberation:setup
```

Then ask: `/deliberation:ask-all Review the current diff for real bugs, security issues, and missing tests.`

On any other MCP host, run `npx -y @antonbabenko/deliberation-mcp init` (finds your keys and CLI logins, writes the config, runs a demo consensus, prints the install line for your host), then register `npx -y @antonbabenko/deliberation-mcp` as a server. Full setup: [Install](#install), [Requirements](#requirements), [SETUP.md](SETUP.md).

![Four chairs at the table: Claude, GPT, Gemini, Grok - one verdict you can ship](assets/agents.png)<br>Recent blog post: [Meet Deliberation: 400+ models is easy, knowing which ones earn a place is hard.](https://builder.aws.com/content/3Eaq94hQW8HywInrVaQm9qNih1P/meet-deliberation-400-models-is-easy-knowing-which-ones-earn-a-place-is-hard)

<details>
<summary>📸 See a full <code>/consensus</code> run: round 1 disagreement to round 5 convergence</summary>

![Round 1: reviewers disagree](assets/round1.png)

<details>
<summary>... a few moments later ...</summary>

![A Few Moments Later](assets/afewmomentslater.png)

</details>

![Round 5: convergence reached](assets/round5.png)

</details>

<details>
<summary>📸 See <code>/ask-all</code> stage a 2-round architect debate: three models, three verdicts, then each critiques the others - disagreement matrix included</summary>

![/ask-all: three architects walk into a repo, two ship bugs walk out](assets/ask-all.png)

When three models argue, the real bug reveals itself. Round 1 = independent top findings. Round 2 = each model dunks on the others' picks. The disagreement matrix shows where they diverge; the conclusion shows what to actually fix first.

</details>

<details>
<summary>📸 See the local dashboard draw a <code>/consensus</code> run as a timeline: one lane per voice, verdicts on each, final report alongside</summary>

![Dashboard: a converged 3-round /consensus run with the arbiter and six panel voices on one timeline](assets/dashboard.png)

The dashboard (`/deliberation:dashboard`, opt-in with `"dashboard": { "enabled": true }`) is a read-only page on `127.0.0.1`. **Live** follows runs as they happen (for `/consensus` first what happens now, a signature you owe, each finding with what became of it, and why a run is not signed off, with the timeline below under **Run details and timing**), **Runs** keeps the history (with the repo and workspace each run came from, grouped by git remote `org/repo`, and a project filter that picks a whole repo or one workspace), **Settings** shows the effective config, **Stats** shows usage and provider health, and **Analysis** shows which models agree more than they add (drop candidates), which projects fail or run slow, and whether request size predicts latency and timeouts, with a suggested timeout. For a run you get:

- the header: tool, elapsed time, status, round, tokens, errors, and expert
- the phase strip: blind, peers, adjudicate, converged or revise, each with its time offset
- the timeline: rounds across the top, then one lane for the arbiter and one for each panel voice, with each call drawn as a pulse and labelled with its verdict. Drag across the plot to place two cursors and measure the time between them
- the event table: every journal event with its sequence number, time, kind, and round
- the side panel: the final report and the prompt

The `CAPTURE` and `PII` badges show what was recorded. The default capture is metadata only, and PII is redacted unless `dashboard.showPII` is on.

</details>

## Using this fork

Deliberation is a Claude Code plugin. With this fork, one other model, GPT by default, reviews your plan or risky change before you ship it. The reviewer gives advice and never changes your files.

The [guide](docs/guide.md) shows how it works, with pictures: the parts, a run step by step, the dashboard, signing and test results.

### Install and set up

You need Claude Code, git, Node.js 18 or newer and a ChatGPT account. To use Gemini instead of GPT, follow [its steps](#gemini-as-a-backup-or-as-the-only-reviewer-optional) in place of step 1. The checks below then show lines for Gemini, and those for GPT say that Codex is missing.

1. Install the Codex CLI and log in with your ChatGPT account.

   ```bash
   npm install -g @openai/codex
   codex login
   ```

2. Install the plugin:

   ```bash
   claude plugin marketplace add aignatenko88/deliberation
   claude plugin install deliberation@antonbabenko-deliberation
   ```

3. Start Claude Code. Turn on automatic updates: run `/plugin`, open **Marketplaces**, pick `antonbabenko-deliberation` and turn on auto-update. Then run `/deliberation:setup`. Both `ping GPT` lines should say `OK`. Accept the short command name when setup offers it.

4. Restart Claude Code. If you use the VS Code extension, restart VS Code.

Run `/deliberation:doctor` to check the install. The `GPT voices:` line should list `codex` and `codex:sol`. The `codex CLI on PATH` line should end in `credential: ...`, which means Codex is logged in.

### Use it

Claude calls another model only when you ask for it in the session, and there is one way to ask: a consensus run.

Say "get consensus" when a plan or a change matters. `/consensus <plan, diff or files>` does the same. "Ask GPT" and "get a second opinion" also start a consensus run.

Claude picks the reviewer and prints its choice before the first call. GPT runs on your ChatGPT login.

| Reviewer | Claude picks it when |
| --- | --- |
| `gpt-6.3-astra` | The work is complex or risky |
| `gpt-6.2-sol` | The work is routine |
| Gemini 4 Carbon | GPT cannot answer, or you use Gemini only, and you have a Gemini key |

Claude writes its own verdict first. The reviewer then reviews the plan, and Claude revises it. `/consensus` runs an advisory review by default, with no signatures. Ask for a sign-off by name when you need signed proof of approval. In an advisory run Codex and Gemini through `agy` can read your live project folder, including files Git ignores ([privacy](PRIVACY.md)). Direct `consensus-step` calls also default to advisory unless you pass `mode: "signoff"` at init. The default sign-off persona is `signoff-reviewer`. Every reviewer reports coverage of correctness, security, data loss, rollback, failure modes and operability.

Sign-off requires the user’s unedited `userRequest` (up to 8,000 characters), a `decision`, a `bar` for blocking it and a nonempty `requiredChecks` list. Claude asks the owner to confirm the frame for infrastructure, security and data decisions. The engine records that confirmation as host-reported. Agreement can converge in any class. The report lists each reviewer’s answer to a final challenge and the checks still to run. After convergence, `run_checks` asks you to sign each repository-defined `check:<id>` command and reviewed tree before execution. The temporary export links local `node_modules` and runs with your permissions. Other entries need your signed evidence through `attest_check`. Renew evidence after plan or material changes. Changed material after convergence requires a new review. The report shows `signedOff: true` once all [required evidence](TECHNICAL.md#required-checks-and-completion-evidence) and other qualification facts are present. The report explains what still blocks sign-off and what to do next.

Deliberation requires both qualification and an [independent replay of 13 sign-off invariants](docs/dev/signoff-invariants.md) before it reports sign-off.

Run `doctor` with the project’s `cwd` to check signing, repository checks and reviewers first. Each sign-off run saves a private `summary.md` at `summaryPath`. On a repeat decision, `init` can offer an earlier review through `followUpOf`. Repeat with `continue: true` to use it or `continue: false` to start fresh.

[Enrol a hardware key or a passphrase-protected Ed25519 key](docs/dev/signing.md) to confirm scope and accept unverified claims. Check your request, decision class and review paths in the scope payload. In your own terminal run the printed command or start the [signing window](docs/dev/signing.md#signing-window) for live progress and prompts. Changes to the path list or lineage require a new signature. Set `consensus.signingKey` to choose a key. Set `consensus.policyRemote` to one name or a preference list. Deliberation uses the first match or the sole remote. Only when its policy commit lacks `allowed_signers` can an explicit `consensus.signersFallback` supply keys from another checkout. Checks always come from the review repository. Restart sign-off if either policy changes.

Maintainers can [certify a pull request](docs/dev/signing.md#certify-a-pull-request) with a signed-off diff receipt. The informational `consensus-cert` workflow verifies the signature and diff independently of the `consensus-review` check.

Before seeing Claude's frame, each initial sign-off reviewer spends one extra call defining the question, blockers, exclusions, premises and checks from your request and the review material. Claude shows their questions beside its own after round 1. Sign-off requires a valid round-1 frame from every final panel approver, except a fresh reviewer whose history-free pass on the final version approved. A reviewer can block on a different question or an omission that could change the answer.

Once the main panel agrees, sign-off asks a fresh reviewer to check the final plan without the earlier discussion. Set `consensus.freshVoice` to choose a voice or leave it unset to prefer a different vendor. Fresh objections can add two rounds. After the expanded panel agrees, a second history-free review must approve the final plan. A second objection ends the run unresolved. A failed or invalid fresh reply ends the run unresolved. Deliberation also checks for [open findings from other local attempts](TECHNICAL.md#sign-off-lineage-and-attempts) across every lineage visited, including interrupted reviews. It checks again when evidence arrives after convergence.

Sign-off reports model identities, blocker impact, unverified claims and files removed from review. Set `consensus.qualifyQuorum` in config to require more distinct known approving models (default 1). Aliases of one model count once.

Each run reviews one decision, such as "is this plan ready to start step 1?". Claude prints the decision and what blocks it before the first round. For code Claude uses a harm bar unless you give one, and for a design not yet built it asks whether to build it as designed, build a smaller version, or not build it. To set them yourself, say so: "get consensus: is this safe to merge? Only data loss blocks."

- The reviewer separates blockers from suggestions. In sign-off, Claude must also rule on every risk and answer each request for missing material. Every reviewer must agree to accepted, dismissed and deferred blockers and noted risks on the final plan and material. The reviewer who raised a duplicate risk must acknowledge its own ruling. Disagreement reopens the same issue.
- In the last round the reviewer may approve on conditions. The report lists each condition in the reviewer's words. Conditions prevent sign-off.
- If they still disagree after the last round, the result is `unresolved`. It lists each open point with the reviewer's text, Claude's position and what you can decide.

- GPT reads the repo itself, read-only, from Claude Code's current folder. Gemini sees only the plan and the files Claude attaches. When it lacks a file it says so, and Claude attaches it in the next round. If you know which files matter, name them.
- Keep secrets out of your requests. Do not run Deliberation in a folder that holds secrets in plain files.
- Claude writes the final reply, and you decide.
- Say "get consensus with all models" to ask every model in each round.
- Name a model to choose the reviewer: "get consensus with Gemini".

The single-shot commands (`/ask-gpt`, `/ask-gemini`, `/ask-grok`, `/ask-openrouter`, `/ask-all`) and the expert tools are turned off in this fork. A question to another model is a full run, so it takes minutes, not seconds. [extras/README.md](extras/README.md) says how to turn them back on.

### Cost and data

Costs measured on a five-line plan (2026-12-09) and on six review rounds of real plans and diffs (2026-12-11):

| Part of the run | Cost |
| --- | --- |
| Claude | $3.51 for two rounds on the five-line plan |
| GPT reviewer | No per-token bill. Calls count against your ChatGPT plan's Codex limits |
| Gemini 4 Neon reviewer (the earlier default) | $0.21 to $0.55 for one review round of a real plan, billed to the key's Google project. $0.08 for two rounds on the five-line plan |

- Claude Code estimated Claude's cost at API list prices. The run used `gpt-6.2-sol` on Claude Fable 5.1. With a Claude subscription, the tokens count against your usage limits instead.
- With all three models (both GPT models and Gemini 4 Neon), Claude's part was $3.79 for two rounds and $4.00 for three.
- Gemini's cost comes from repeating the same review with Gemini as the only reviewer. The two calls used 3,109 input tokens and 4,861 output tokens. On 2026-12-08, Google's list prices were $3.00 per 1M input tokens and $15.00 per 1M output tokens ([pricing page](https://ai.google.dev/gemini-api/docs/pricing)). Thinking accounted for about three quarters of the cost. Google bills it as output.
- On real plans, one Gemini review round used 7,000 to 76,000 input tokens, cost $0.44 on average and took 76 to 220 seconds. Five rounds would then cost about $1 to $2.75. That figure is one measured round times five, not a measured run.
- Gemini 4 Carbon is the default now. One review of a small diff cost about $0.04 and took 21 seconds at its default level `medium`, and about $0.38 and 163 seconds at `high`. Both found the same three bugs. Larger reviews are not measured. On 2026-12-17 its list prices were $4.00 and $20.00, a third more than Neon.
- About 70% of the cost of those Neon rounds was thinking. Neon thought at level `high`. Carbon thinks at `medium` unless told otherwise. To raise it for all Gemini reviews, set `"consensusReasoningEffort": "high"` under `providers.gemini` in `~/.config/deliberation/config.json`, then run `/mcp` and pick Reconnect on the Deliberation server.
- A run on the five-line plan took three to five minutes.
- Each figure comes from one run. A longer plan, attached files or more rounds cost more.
- `/consensus` estimates reviewer time and cost from earlier calls before the first round. Sign-off includes framing and, when available, up to two fresh passes and two extra rounds. It names the models and shows who is checking the plan, what they found and what Claude is changing. When timing data is available, it also shows time spent and how much longer the review could take. The final report includes time and token totals. A price appears for a model whose list price you put under `pricing` in the config ([TECHNICAL.md](TECHNICAL.md#pricing)). Claude's own cost is not in these figures: `/cost` shows it.

What leaves your machine:

- OpenAI receives your request. Codex works in the current folder and can read the files there.
- Google receives your request and the files `/consensus` attaches (up to 20 files, 1 MiB in total). `/consensus` also adds repo files. The bundle contains `AGENTS.md` or `CLAUDE.md`, `README.md` and manifest files such as `package.json`. Its limits are 6 files and 16,000 bytes.
- Deliberation itself sends no telemetry. [PRIVACY.md](PRIVACY.md) has the details.

### Gemini as a backup or as the only reviewer (optional)

1. Create a Gemini API key in [Google AI Studio](https://aistudio.google.com/apikey). Enable billing for the key's Google project. Gemini 4 Carbon is not on the free tier.
2. Put `export GEMINI_API_KEY=...` in your shell profile. Never paste the key into a chat or commit it.
3. Run this command in a new terminal. It shows the config change and asks before saving it.

   ```bash
   node ~/.claude/plugins/marketplaces/antonbabenko-deliberation/server/mcp/index.js init --gemini --demo
   ```

   The `ping Gemini gemini-4-carbon` line should say `OK`. Expect the demo verdict `REQUEST_CHANGES`: the models ask for changes to a sample plan.

4. Quit Claude Code and start it from the new terminal. If you use the VS Code extension, quit VS Code completely first. Reloading the window keeps the old environment, so Gemini stays unavailable.

Gemini then reviews when GPT cannot answer. To choose it yourself, say "get consensus with Gemini". Without the Codex CLI, Gemini is the only reviewer. The demo is skipped then, because it needs two models.

Gemini cannot open your repo. Claude attaches the files the decision depends on (up to 20 files, 1 MiB in total). A review of a change needs the diff among them.

For this setup, do not install or sign in to the Antigravity CLI (`agy`). Leave `providers.gemini.transport` at `api` in `~/.config/deliberation/config.json`. Section 6 of the [Antigravity terms](https://antigravity.google/terms) lists access through third-party tools as grounds to suspend the account.

### When something goes wrong

Run `/deliberation:doctor` first. Each warning includes a fix.

| What you see | Fix |
| --- | --- |
| Codex "has no credential yet" | Run `codex login` |
| A model "is not in the Codex CLI's model catalog for this login" | Run `npm install -g @openai/codex` and `codex login`. If the model is still missing, set a model listed by doctor in `~/.config/deliberation/config.json` |
| `Gemini unavailable` | Claude Code started without `GEMINI_API_KEY`. Start it from a terminal that has the key |
| `ping Gemini gemini-4-carbon: FAIL` | Turn billing on for the key's Google project, or use another key |
| `/consensus` is an unknown command | Use `/deliberation:consensus`, or rerun `/deliberation:setup` and accept the short name |
| `/ask-gpt` is an unknown command, or a tool "is turned off" | Expected in this fork. Use `/consensus`, or see [extras/README.md](extras/README.md) |

### Update and remove

With auto-update on, you do nothing. Claude Code looks for a new version in the background, within about ten minutes of your first message in a session. The new version loads the next time you start Claude Code, or at once with `/reload-plugins`.

If your version was older than 4.11.0, run `/deliberation:setup` once after the update and let it replace the short command. Later updates need no setup, unless your config turns every tool back on (`"surface": "all"`).

To update by hand, run this and restart Claude Code:

```bash
claude plugin marketplace update antonbabenko-deliberation
claude plugin update deliberation@antonbabenko-deliberation
```

If you installed from a clone (`claude plugin marketplace add ~/deliberation`), move to automatic updates once. Your settings and records stay.

```bash
claude plugin marketplace remove antonbabenko-deliberation
claude plugin marketplace add aignatenko88/deliberation
claude plugin install deliberation@antonbabenko-deliberation
```

Then turn on auto-update as in the installation steps, restart Claude Code, run `/deliberation:setup` and let it replace the old short command. You can delete the clone after that.

Setup copies one thing outside the plugin: the short `/consensus`, a few lines that call the installed command, so it never goes out of date. The rule that tells Claude when to start a review loads from the plugin at every session start. Setup also removes what an older version left behind: rule files in `~/.claude/rules/deliberation/` and the `/ask-*` short names. A file that differs from the bundled one is first copied to `~/.claude/deliberation-off/`. Earlier copies there are never replaced. Files that other tools or you added stay where they are.

An earlier version of this guide suggested a `/consensus` line for `~/.claude/CLAUDE.md`. Remove that line if you want reviews only on request.

To remove it, run `/deliberation:uninstall` in Claude Code. It keeps your settings in `~/.config/deliberation/`, your sign-off records, sessions and run history in `~/.cache/deliberation/`, and copies of rules you edited in `~/.claude/deliberation-off/`. Delete these three folders for a full wipe. Then remove the plugin:

```bash
claude plugin uninstall deliberation@antonbabenko-deliberation
claude plugin marketplace remove antonbabenko-deliberation
```

The other sections of this README are the upstream documentation. Where they say `npx -y @antonbabenko/deliberation-mcp ...`, run `node ~/.claude/plugins/marketplaces/antonbabenko-deliberation/server/mcp/index.js ...` instead. The `npx` form downloads the upstream package, which has none of this fork's changes.

## What is Deliberation?

Before you ship a plan, a diff, or a design, Deliberation sends the same work to models from
other vendors and returns one verdict. It adds four things that one vendor's models cannot offer
on their own:

- Cross-vendor arbitration. GPT, Gemini, Grok, Amazon Bedrock, local models (Ollama, LM Studio), and any
  OpenAI-compatible model through OpenRouter (400+ more, including Qwen, Kimi, and DeepSeek)
  review the same input. The arbiter is your host agent or any configured provider. For either
  arbiter, a round converges only when at least `consensus.quorumFloor` external reviewers
  answered (default 2, or the whole panel if it is smaller) and every one that answered approves. In `/consensus` a failed call counts as an objection until that reviewer approves. Sign-off needs valid structured approvals from the entire selected panel.
- A blind first verdict. In `/consensus` your agent records its own verdict before it sees the
  panel, so it cannot reshape its opinion to match the others.
- Disagreement that stays visible. Every dismissed issue keeps a written reason in the report,
  and `/ask-all` compares the answers side by side.
- Measured value per model. The built-in analyzer reads the opt-in debug log, your sessions and
  the run journals. It reports per-model latency, tokens, verdict agreement and, for `/consensus`,
  how many of each reviewer's blockers were accepted, and flags the models that agree more than
  they add as drop candidates.

Consensus can be wrong: several models can share one blind spot. Deliberation advises and shows
the dissent; the final call stays with a human.

Deliberation handles the wiring for each provider, so you write only the prompt. Eight domain
experts (Architect, Code Reviewer, Security Analyst, and five more) review your plans, find bugs,
and debate edge cases. Each expert has a distinct specialty. Every provider advises; only Gemini
can also implement.

It is not tied to Claude Code. The same MCP server runs on any MCP host, and Codex, Cursor,
Kiro, Antigravity, Gemini CLI, and OpenCode also get native plugins with the experts and delegation
guidance built in (see [Install](#install)). Claude Code gets the most complete version: slash
commands and auto-routing rules on top of the same server.

You can use any subset of the providers. Deliberation detects which are configured and routes
accordingly. OpenRouter is advisory-only and config-driven: models are declared in
`~/.config/deliberation/config.json` (Windows: `%APPDATA%\deliberation\config.json`; override
with `DELIBERATION_CONFIG`) and hot-reload without restarting your host.

| What you get | Why it matters |
|--------------|----------------|
| 8 domain experts | The right specialist for each problem type |
| GPT, Claude, Gemini, Grok, local, Bedrock or OpenRouter models | Use your preferred provider(s) |
| Dual mode | Experts analyze (read-only) or implement (write) |
| Auto-routing | Your agent detects when to delegate from your request |
| Synthesized responses | Your agent interprets expert output, never raw passthrough |
| Local dashboard (opt-in) | Watch each run as a live state graph in your browser, plus history per project, health, usage stats, and an analyzer for drop candidates and timeout tuning |

## Install

One install string per host. Where a host has more than one way, its guide lists the rest under "Other ways to install".

| Host | Install |
|------|---------|
| Claude Code | `/plugin marketplace add antonbabenko/agent-plugins`, then `/plugin install deliberation@antonbabenko` ([details](#claude-code-plugin-recommended)) |
| Codex CLI | `codex plugin marketplace add antonbabenko/deliberation`, then install **Deliberation** from `/plugins` ([guide](docs/hosts/codex.md)) |
| Gemini CLI | `gemini extensions install https://github.com/antonbabenko/deliberation` ([guide](docs/hosts/gemini-cli.md)) |
| Kiro | "Add power from GitHub" with `https://github.com/antonbabenko/deliberation` ([guide](docs/hosts/kiro.md)) |
| Cursor | the "Install in Cursor" button below, then copy `.cursor/rules/deliberation.mdc` ([guide](docs/hosts/cursor.md)) |
| Antigravity | copy `.agents/skills/` and `.agents/mcp.json` into your project's `.agents/` ([guide](docs/hosts/antigravity.md)) |
| OpenCode | add the server to `opencode.json`, then copy `.opencode/commands/` and `.opencode/agents/` ([guide](docs/hosts/opencode.md)) |
| Any other MCP host (Claude Desktop, Windsurf, Zed, VS Code, ...) | `npx -y @antonbabenko/deliberation-mcp` as a stdio server ([standalone server](#alternative-use-deliberation-mcp-server-standalone-works-with-any-agents)) |

### Claude Code plugin (recommended):

**1. Add the marketplace - [antonbabenko/agent-plugins](https://github.com/antonbabenko/agent-plugins)**
```
/plugin marketplace add antonbabenko/agent-plugins
```

**2. Install the plugin**
```
/plugin install deliberation@antonbabenko
```

**3. Run setup**
```
/deliberation:setup
```

Claude now routes complex tasks to your GPT, Gemini, Grok, local (Ollama, LM Studio), and OpenRouter experts (every provider advises; only Gemini can also implement, through the opt-in `agy` CLI). For Gemini, export `GEMINI_API_KEY` (a Google AI Studio key) before you start Claude Code.

> **Setup is a one-time step.** The MCP servers are registered by the plugin manifest, so they load
> automatically and stay current across updates.

### Updating (Claude Code)

```
/plugin marketplace update antonbabenko  # pull the new version from the marketplace
/deliberation:reload-mcp                 # audit processes & recycle dashboard daemon
/reload-plugins                          # reconnect the MCP servers (or restart Claude Code)
```

**Updating on non-Claude hosts:** hosts that run the standalone server via `npx -y
@antonbabenko/deliberation-mcp` get the latest published version on each fresh resolve. `npx`
caches resolved packages, so if a host serves an old build, first stop the dashboard with
`npx -y @antonbabenko/deliberation-mcp dashboard --stop` (on Windows, close the dashboard process
instead), then remove the cached copy
(`find ~/.npm/_npx -type d -path '*/@antonbabenko/deliberation-mcp' -prune -exec rm -rf {} +`;
on Windows the cache is `%LocalAppData%\npm-cache\_npx`) or pin/refresh the version. Then
restart the MCP server in your host, or restart the host, and start the dashboard again with
`npx -y @antonbabenko/deliberation-mcp dashboard` if you use it. The `reload-mcp` skill / command on Codex, Antigravity and OpenCode
gives the same steps. `bash scripts/commands/reload-mcp.sh` works only in a clone of this
repository; the npm package does not ship it.

### Alternative: Use `deliberation` MCP server (standalone, works with any agents)

The orchestration server is also published on its own - npm [`@antonbabenko/deliberation-mcp`](https://www.npmjs.com/package/@antonbabenko/deliberation-mcp), Official MCP Registry name `io.github.antonbabenko/deliberation`.

**One-click install:**

[![Install in Cursor](https://img.shields.io/badge/Install-Cursor-blue?style=flat-square&logo=cursor)](https://cursor.com/en-US/install-mcp?name=deliberation&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBhbnRvbmJhYmVua28vZGVsaWJlcmF0aW9uLW1jcCJdfQ==) [![Install in VS Code](https://img.shields.io/badge/Install-VS_Code-FF9900?style=flat-square&logo=visualstudiocode&logoColor=white)](https://insiders.vscode.dev/redirect/mcp/install?name=deliberation&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40antonbabenko%2Fdeliberation-mcp%22%5D%7D) [![Install in Kiro](https://img.shields.io/badge/Install-Kiro-9046FF?style=flat-square&logo=kiro)](https://kiro.dev/launch/mcp/add?name=deliberation&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40antonbabenko%2Fdeliberation-mcp%22%5D%7D)

<details>
<summary>Manual config for any MCP clients</summary>

Add this to your host's MCP config (most hosts use the `mcpServers` key):

```json
{
  "mcpServers": {
    "deliberation": {
      "command": "npx",
      "args": ["-y", "@antonbabenko/deliberation-mcp"],
      "env": {
        "GEMINI_API_KEY": "...",
        "XAI_API_KEY": "xai-...",
        "OPENROUTER_API_KEY": "sk-or-v1-..."
      }
    }
  }
}
```

The `env` block is how you set provider keys outside Claude Code. `GEMINI_API_KEY` (a Google AI Studio key) enables Gemini over the Gemini API. GPT does not read a key here - it uses the `codex` CLI (logged in separately). `XAI_API_KEY` enables Grok; `OPENROUTER_API_KEY` enables OpenRouter: with no OpenRouter model records it uses a built-in three-vendor panel (`z-ai/glm-5.3-flashx`, `openai/gpt-6.1-sol`, `google/gemini-3.8-flash`); declare your own models in `~/.config/deliberation/config.json` (the canonical XDG path, Windows `%APPDATA%\deliberation\config.json`, or point elsewhere with `DELIBERATION_CONFIG`) to replace it. The one-click buttons above cannot carry secrets - add the `env` block by hand after installing.

Per-host config location and the key it expects:

| Host | Config | Key |
|------|--------|-----|
| Claude Code | `claude mcp add deliberation -- npx -y @antonbabenko/deliberation-mcp` (or project `.mcp.json`) | `mcpServers` |
| Claude Desktop | `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS), `%APPDATA%\Claude\claude_desktop_config.json` (Windows) | `mcpServers` |
| Cursor | `~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (project) | `mcpServers` |
| VS Code | `.vscode/mcp.json` - note: each entry needs `"type": "stdio"` | `servers` |
| Codex CLI | `~/.codex/config.toml` - TOML, e.g. `[mcp_servers.deliberation]` | `mcp_servers` |
| Gemini CLI | `~/.gemini/settings.json` | `mcpServers` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` | `mcpServers` |
| Zed | `settings.json` | `context_servers` |
| Cline | the extension's MCP settings (Cline panel -> MCP Servers) | `mcpServers` |

Provider prerequisites are the same as the plugin (see [Requirements](#requirements)): the Codex CLI for GPT, `GEMINI_API_KEY` for Gemini (or the opt-in `agy` CLI), `XAI_API_KEY` for Grok, and `OPENROUTER_API_KEY` for OpenRouter (the key alone gives a built-in three-model panel; your own models go in `~/.config/deliberation/config.json`, Windows: `%APPDATA%\deliberation\config.json`; override the config path with `DELIBERATION_CONFIG`).

Tools exposed: `ask-all`, `consensus` (the full convergence loop in one call, or a single synthesis pass with `synthesizeAlways:true`), `consensus-step` (drive the loop yourself, one action per call), `ask-gpt` / `ask-gemini` / `ask-grok` / `ask-openrouter`, `panel` + `ask-one` (discover the active provider set, then call providers individually - issue them in parallel for visible per-provider progress), `analyze` (read-only run analytics over the debug log + sessions: per-model latency / tokens + verdict agreement, with advisory tuning suggestions; `configuredOnly` and `since` keep the report to models you still run and a period you choose), `doctor` (read-only health check: config, provider CLIs and keys, sessions/debug, path drift - the same findings `/deliberation:doctor` shows, for hosts that run only the npx server), `ping-models` (one short real call to every model in ask-all or consensus: status, latency against timeout, tokens in/out), the eight experts (`architect`, `plan-reviewer`, `scope-analyst`, `code-reviewer`, `security-analyst`, `researcher`, `debugger`, `writing-editor`), and the session tools (`session-get` / `session-revisit` / `session-annotate`). Every result carries `ms` + the effective `reasoningEffort` (HTTP providers add token `usage`). An optional debug log (`"debug": { "enabled": true }`) records latency / tokens / votes - never prompts or responses. An optional problems log (`"debug": { "problems": { "enabled": true } }`) records every attachment a voice did not receive and every failed call, for watching failures a session did not show. An optional local dashboard (`"dashboard": { "enabled": true }`, then `deliberation-mcp dashboard`) draws every run as a live state graph in your browser; `panel` returns a `runId` that `ask-one` accepts, so a parallel fan-out shows as one run. These are server-side, so they work on every MCP host, not just Claude Code (see the [tool guide](docs/tool-guide.md)).

The package also ships a `deliberation-setup` bin. Run it once with `npx -y --package @antonbabenko/deliberation-mcp deliberation-setup` to write a starter `~/.config/deliberation/config.json` (it never overwrites an existing one). The plain `npx -y @antonbabenko/deliberation-mcp` form runs the default bin (the server), which is what your MCP host launches. For host rule wiring, see the [tool guide](docs/tool-guide.md) and the per-host snippets in [`examples/`](examples/).

</details>

### Run in Docker

The repo ships a `Dockerfile` for running the standalone server in a container. It wraps the stdio server in `mcp-proxy`, the same shape MCP hosting providers expect:

```bash
docker build -t deliberation-mcp .
docker run -i --rm \
  -e GEMINI_API_KEY -e XAI_API_KEY -e OPENROUTER_API_KEY \
  -v ~/.config/deliberation:/home/node/.config/deliberation:ro \
  deliberation-mcp
```

Gemini (with `GEMINI_API_KEY`), Grok and OpenRouter work from the keys alone. GPT does not - it shells out to the `codex` CLI, which is not in the image, so it reports `not-found` / `missing-cli` inside the container. The same goes for Gemini without a key, which falls back to the `agy` CLI.

### Native plugins per host (Antigravity / Gemini CLI / Cursor / Codex / Kiro / OpenCode)

Beyond the raw MCP config above, Deliberation ships **native plugin artifacts** for six hosts so the experience matches the Claude Code plugin (persona-bearing experts + when-to-delegate guidance, not just bare tools). All of these are **generated from the canonical sources** by `node scripts/sync-hosts.js` and committed, so they never drift (a CI drift test enforces it). Each host scans the repo for its own files:

| Host | Native artifacts (in this repo) | Install |
|------|----------------------------------|---------|
| **Antigravity & Gemini** | `.agents/skills/`, `.gemini/skills/`, and `.agents/mcp.json` | Copy `.agents/skills/` and `.agents/mcp.json` into your project's `.agents/`. Other ways (Gemini Code Assist, working in this repo): [guide](docs/hosts/antigravity.md#other-ways-to-install). |
| **Gemini CLI** | `gemini-extension.json` (a Gemini CLI extension) | `gemini extensions install https://github.com/antonbabenko/deliberation` |
| **Cursor** | `.cursor/rules/deliberation.mdc` | The "Install in Cursor" button above, then copy the `.mdc` into your project's `.cursor/rules/`. |
| **Codex CLI** | `plugins/deliberation/` (`.codex-plugin/plugin.json` + `.mcp.json` + `skills/`) and a repo-scoped `.agents/plugins/marketplace.json` | `codex plugin marketplace add antonbabenko/deliberation`, then install **Deliberation** from `/plugins`. |
| **Kiro** | `plugin.json` + `mcp.json` (a "Kiro Power"), plus the legacy `POWER.md` + `steering/` | In Kiro, "Add power from GitHub" -> this repo URL. |
| **OpenCode** | `.opencode/commands/*.md` + `.opencode/agents/*.md` | Add the MCP server to `opencode.json` (`mcp` key, `type: "local"`, `command: ["npx","-y","@antonbabenko/deliberation-mcp"]`), then copy `.opencode/commands/` and `.opencode/agents/` into your project. |

Provider credentials work the same as the standalone server (GPT via the Codex CLI, Gemini via `GEMINI_API_KEY` or the opt-in `agy`, `XAI_API_KEY` for Grok, `OPENROUTER_API_KEY` for OpenRouter) - set only the providers you use. The MCP server already injects each expert persona server-side, so these native files add the host's command/steering surface, not duplicated logic.

**Full per-host install guides:** [`docs/hosts/`](docs/hosts/) - [Antigravity & Gemini](docs/hosts/antigravity.md), [Gemini CLI](docs/hosts/gemini-cli.md), [Cursor](docs/hosts/cursor.md), [Codex CLI](docs/hosts/codex.md), [Kiro](docs/hosts/kiro.md), [OpenCode](docs/hosts/opencode.md).

## Requirements

Node.js 18 or newer runs the plugin, the bridges and the npm server.

You need at least one provider:

- **Codex CLI** (GPT): `npm install -g @openai/codex`, then `codex login` (ChatGPT subscription; `codex login --device-auth` on a remote machine, one login per machine). A ChatGPT Business/Enterprise workspace can set `CODEX_ACCESS_TOKEN` instead. With neither, codex uses `CODEX_API_KEY`; `OPENAI_API_KEY` is never used. The login alone is a full panel: the starter config seats two GPT models as `codex` and `codex:sol`. See [SETUP.md](SETUP.md#more-gpt-voices-on-one-codex-login).
- **Gemini (API key, the default)**: no CLI to install. Set `GEMINI_API_KEY` to a Google AI Studio key (get one at https://aistudio.google.com/apikey). Advisory calls go to the Gemini API, model `providers.gemini.apiModel` (default `gemini-flash-latest`). `init --gemini` seats Gemini 4 Carbon (`gemini-4-carbon`) as a voice next to the GPT panel; see [SETUP.md](SETUP.md#gemini-as-a-voice).
- **Antigravity CLI (`agy`, opt-in)**: needed only for Gemini implementation (`workspace-write`) calls, or if you set `providers.gemini.transport` to `"agy"`; with no key set, Gemini also falls back to it. [Getting Started with Antigravity CLI](https://antigravity.google/docs/cli-getting-started), then run `agy` and log in. Read the [Antigravity terms](https://antigravity.google/terms) first: section 6 lists "Using third party software, tools, or services to access the Service (e.g. using OpenClaw with Antigravity OAuth)" as a breach that "may be grounds for suspension or termination of your Antigravity and/or Gemini CLI accounts". Deliberation drives `agy` as third-party software.
- **Grok (xAI)**: no CLI to install; the bridge ships with the plugin (needs Node 18+). Set `XAI_API_KEY` (get a key at https://console.x.ai).
- **OpenRouter**: no CLI; the bridge ships with the plugin (needs Node 18+). Set `OPENROUTER_API_KEY` (get a key at https://openrouter.ai/keys). With no OpenRouter model records, a built-in panel of `z-ai/glm-5.3-flashx` (default), `openai/gpt-6.1-sol` and `google/gemini-3.8-flash` joins `ask-all` and `consensus`. To pick your own models, declare them in `~/.config/deliberation/config.json` (Windows: `%APPDATA%\deliberation\config.json`; override with `DELIBERATION_CONFIG`); they replace the built-in panel. `providers.openrouter.enabled: false` turns OpenRouter off. Works with other OpenAI-compatible endpoints (vLLM, HuggingFace Inference) through `providers.openrouter.apiBase` - auth is skipped automatically when the key env var is empty. Supports custom OpenRouter presets (e.g. `cheapest-first`) to optimize inference cost and provider routing.
- **Ollama and LM Studio**: keyless by default (set `apiKeyEnv` if your server needs a key). Each has its own provider block, `providers.ollama` (default `http://localhost:11434/v1`) and `providers.lmstudio` (default `http://localhost:1234/v1`); declare models with `provider: "ollama"` or `provider: "lmstudio"`. See [SETUP.md](SETUP.md#local-providers-ollama--lm-studio).
- **Amazon Bedrock**: set `AWS_BEARER_TOKEN_BEDROCK` to a Bedrock API key, or set `providers.bedrock.auth` to `"aws"` to sign with the AWS credentials you already have (environment keys, an AWS CLI profile, SSO), and declare models with `provider: "bedrock"` and a Bedrock model or inference profile ID. The endpoint follows `providers.bedrock.region`, then `AWS_REGION`, and `providers.bedrock.defaults` sets effort, temperature, `maxTokens` and timeout for every Bedrock record. No Codex CLI? `init --bedrock` seats the two GPT voices on Bedrock and `ask-gpt` answers through them; see [GPT without the Codex CLI](SETUP.md#gpt-without-the-codex-cli). Amazon Ergo-1.0 needs a `maxTokens` of at least 8192, on the record or in `providers.bedrock.defaults` (AWS's documented minimum). See [SETUP.md](SETUP.md#amazon-bedrock).

**Windows note (CLI providers).** `npm install -g` on Windows installs a `codex.cmd` shim, not an
executable, and Node cannot launch a `.cmd` directly - so GPT calls used to fail with nothing but a
spawn error. Deliberation now resolves the CLI itself (PATHEXT, falling back to the package's own
entry point) and keeps it out of a shell. If resolution ever misses on your machine, point
`CODEX_BIN` (GPT) or `AGY_BIN` (Gemini) at the real executable. Grok and OpenRouter are unaffected -
they are HTTP bridges and spawn nothing.

**Claude Code on the web note.** The web host caps every MCP tool call at 60s
(`MCP_TOOL_TIMEOUT=60000`). The plugin manifest overrides that per server: each Deliberation
server declares `"timeout": 1800000` (30 min, which Claude Code applies ahead of
`MCP_TOOL_TIMEOUT`) and mirrors it into the server's env so the plugin's own clamp tracks
the real cap. Nothing to set in the environment. A `timeout` result whose message still names
`MCP_TOOL_TIMEOUT=60000` means an older plugin install: `claude plugin update
deliberation@antonbabenko` and start a new session. `/deliberation:doctor` reports the cap,
the codex credential, and a missing `agy` (set `GEMINI_API_KEY` and Gemini needs no `agy` for advisory calls); the panel skips providers that cannot answer
(`panel.unavailable`) instead of waiting on them. For GPT, do not copy your laptop's
`~/.codex/auth.json` into the container: a ChatGPT login's refresh token works once, so both
the other copy stops working as soon as one of them refreshes. On Plus/Pro, the first GPT call
in a session starts `codex login --device-auth` and shows its link and code (a dialog when the
host supports it, else in the result); approve it and GPT answers. On Business/Enterprise, set
`CODEX_ACCESS_TOKEN`. See [SETUP.md](SETUP.md#claude-code-on-the-web-and-other-capped-hosts).

## Commands

Bundled with the Claude Code plugin (available once installed; OpenCode gets the `ask-*`, `consensus`, and `analyze` commands, and every other host calls the matching MCP tools directly):

| Command | Purpose |
|---------|---------|
| `/deliberation:setup` | Configure Codex/Gemini/Grok/OpenRouter MCP servers + orchestration rules |
| `/deliberation:help` | How to use Deliberation on your host, with paste-ready example prompts |
| `/deliberation:doctor` | Health check (config, provider CLIs, sessions/debug, path drift) with fixes; read-only. Other hosts call the `doctor` MCP tool |
| `/deliberation:ping-models` | One short real call to every model in ask-all or consensus; prints status, time against timeout, tokens in/out, effort and `maxTokens`. Billed. Other hosts call the `ping-models` MCP tool |
| `/deliberation:dashboard` | Start the local read-only dashboard (runs as live state graphs, history, config, health, stats, analyzer) and print its URL; `restart` stops it and prints a fresh URL. Needs `dashboard.enabled` and a browser on the same machine |
| `/look` | Show or change how reviews look: `full` with flags and banners, or `minimal` with plain signs. In an older Claude Code: `/deliberation:change-look` |
| `/deliberation:stats` | Show the numbers-only records and your ratings of finished runs, with every field of the latest one; read-only, nothing is sent |
| `/deliberation:codex-login` | Log GPT (Codex) in on this machine with a ChatGPT device login - shows a link + code; for web and headless sessions |
| `/deliberation:consensus` | 🔥🔥🔥 Arbiter-mediated convergence loop: Claude plus one external model, or the whole panel on request |
| `/deliberation:ask-all` | 🔥 GPT + Gemini + Grok (+ configured OpenRouter models) in parallel, synthesized |
| `/deliberation:ask-gpt` | One-shot GPT (Codex) second opinion |
| `/deliberation:ask-gemini` | One-shot Gemini second opinion |
| `/deliberation:ask-grok` | One-shot Grok (xAI) second opinion (advisory-only) |
| `/deliberation:ask-openrouter` | One-shot OpenRouter model second opinion (advisory-only) |
| `/deliberation:analyze` | Analyze recent runs (latency, tokens, verdict agreement) and suggest model/reasoning/fanout tuning (advisory) |
| `/deliberation:uninstall` | Remove MCP config, rules, and aliases |
| `/deliberation:grok-files` | List, prune, or gc Grok-uploaded files (storage + local cache cleanup) |
| `/deliberation:reload-mcp` | Gracefully cycle the dashboard daemon and audit MCP processes after an update |

`/setup` can also install short aliases (`/ask-gpt`, `/ask-gemini`, `/ask-grok`, `/ask-openrouter`, `/ask-all`, `/consensus`) into `~/.claude/commands/`. This is opt-in. Existing same-named commands are kept by default; setup asks before overwriting any of them. `/deliberation:uninstall` removes an alias only if it is byte-identical to the bundled copy.

`analyze` is deliberately excluded: `/analyze` is a common name and a bare copy collides with any other plugin that ships one. Use `/deliberation:analyze`, which is always available. If an earlier setup installed `~/.claude/commands/analyze.md`, setup now points out the path so you can delete it. `/deliberation:uninstall` also lists `analyze`, but its byte-identical guard only matches a copy of the *current* bundled file - an alias copied from an older release will differ and is deliberately left alone rather than deleted on a guess.

## The Experts

| Expert | What they do | Example triggers |
|--------|--------------|------------------|
| **Architect** | System design, tradeoffs, complex debugging | "How should I structure this?" / "What are the tradeoffs?" |
| **Plan Reviewer** | Validate plans before you start | "Review this migration plan" / "Is this approach sound?" |
| **Scope Analyst** | Catch ambiguities early | "What am I missing?" / "Clarify the scope" |
| **Code Reviewer** | Find bugs, improve quality | "Review this PR" / "What's wrong with this?" |
| **Security Analyst** | Vulnerabilities, threat modeling | "Is this secure?" / "Harden this endpoint" |
| **Researcher** | External libraries, docs, best practices | "How do I use X?" / "Find examples of Y" |
| **Debugger** | Root-cause analysis, minimal fixes | "Why does this crash?" / "Debug this failing test" |
| **Writing Editor** | Prose that reads like you wrote it and tells its reader what it is | "Edit this launch post" / "Review the landing page headline and lede" |

### When experts help most

- **Architecture decisions** - "Should I use Redis or in-memory caching?"
- **Stuck debugging** - after two or more failed attempts, get a fresh perspective
- **Pre-implementation** - validate a plan before writing code
- **Security concerns** - "Is this auth flow safe?"
- **Code quality** - a second opinion on your implementation

### When not to use experts

- Simple file operations (Claude handles these directly)
- First attempt at any fix (try yourself first)
- Trivial questions (no need to delegate)

### Writing in your own voice

The Writing Editor runs whenever your agent writes, reviews, or updates text you publish under your name: posts, articles, newsletters, release notes, README intros, landing pages and launch copy, PR descriptions, bios, talk abstracts. Your agent drafts first, then the editor checks the draft before you see it. It returns line edits, questions about anything the text needs that only you know, and a rewrite that keeps every fact. On product, landing, launch, and README-intro copy it also runs a reader test: the headline and the line under it must say what the thing is and who it is for, and the first ~50 words what changes for the reader and what to do next. Strings you pinned stay verbatim in the rewrite; when one fails the test, the editor still reports it under "Author decisions" with a proposed replacement. Name the audience when you ask; without one, the editor states the reader it assumed. For a piece that matters, run `/consensus` on the draft and the panel reviews it with the `writing-editor` persona.

The editor needs evidence of how you write. Without it, it can only cut filler. A short voice file helps most. Keep it in your repo and point to it ("use my voice file at docs/voice.md"):

```markdown
# <Your name> - voice

## How to use this file
- These rules beat any default style rule.
- Samples show rhythm only. Do not copy their phrases.
- Never invent a fact, number, person, customer, or quote.

## What I argue from
- 3-7 beliefs you keep coming back to, in your words.

## Mechanics
- "I" or "we", contractions or full forms, sentence length mix.
- Name the specific thing. A number beats an adjective, and every number needs a source.
- Typography you use (dashes, quotes, heading case).

## Moves
| Move | Use only when | My own example |
|------|---------------|----------------|
| <a habit of yours> | <the condition> | "<a real line you wrote>" |

At most one move per short post.

## Would sound wrong
| Wrong | Why |
|-------|-----|
| "Thrilled to share" | Launch voice. Say what shipped. |
| "Here's the thing", "Sound familiar?" | Run-up. Start with the thing itself. |
| A one-line quotable closer | End on the last concrete fact. |

## Channels
- LinkedIn: the hook fits before the "see more" cut, 1-3 sentence paragraphs, no closing question.
- Blog: ...

## Samples (rhythm only)
- 5-10 short lines you wrote yourself: posts, replies, talk transcripts.
```

Two parts of the file do most of the work. Each move has a condition, so the editor does not paste your signature line into every post (overused habits read as machine-made too). The "would sound wrong" table lists phrases you would never write. When you edit a draft by hand, add the voice change you made to the file as a rule.

Picking models:

- Review with several model families. `/consensus` with the `writing-editor` persona sends the draft to every voice in your consensus panel. Reviewers from different families tend to flag different tells (one catches the arc of the piece, another a claim you never made).
- Give rewrites their own model record. A record restricted to `writing-editor` joins only prose reviews, so its settings do not touch your code reviews. Use a higher temperature for writing than the 0.2 typical for review. Pick the model by reading what it writes on your own samples, not by its benchmark scores:

  ```json
  "models": {
    "prose": {
      "provider": "openrouter",
      "model": "<provider/model whose prose you like>",
      "experts": ["writing-editor"],
      "consensus": true,
      "temperature": 0.7
    }
  }
  ```

- Gemini is the only provider that can write the rewrite back to the file (implementation mode). The others return it as text.

The editor does not score text for "AI likelihood" and does not promise any detector result. It also never adds typos or broken grammar to make text look human.

## How to Use

In this fork your agent delegates only when you ask for it in the session, and in Claude Code only through `/consensus` ([Using this fork](#using-this-fork)). It does not detect a task and delegate on its own, and the `/ask-*` commands are turned off, so read the examples below as upstream behaviour.

Describe your task. Your agent detects when an expert helps and delegates automatically (the examples show Claude Code):

```
You: "Is this authentication flow secure?"
Claude: routes to the Security Analyst, then synthesizes the findings.
```

You can also ask explicitly: "Ask GPT to review this architecture", "Ask Gemini to...", or "Ask Grok to...". Each expert runs read-only for analysis; Gemini can also run with write access to apply fixes, and your agent picks the mode from your request.

Or invoke the slash commands directly - see Commands above.

## How /consensus and /ask-* keep models honest

This section uses the Claude Code command names, and "Claude" means the host agent that orchestrates the run. On other hosts your own agent plays that role through the `consensus-step` tool (or the server plays it with `consensus`), under the same rules.

`/ask-gpt`, `/ask-gemini`, `/ask-grok`, and `/ask-all` are the quick commands: each dispatches one or three external models, Claude reads the output, and you get one synthesized answer. Single shot, no loop, no peer round.

In this fork `/consensus` asks one external model unless you ask for the whole panel ([Using this fork](#using-this-fork)). The rest of this section describes a whole-panel run.

`/consensus` is the heavy one. Same parallel dispatch, but with a peer-review round and a multi-round loop that stops only when the models agree. The cost: the orchestrator (Claude) writes the review prompt, casts a vote, decides which objections are real, and runs the loop. Left alone, that setup can quietly rubber-stamp its own plan. Four guards stop that.

![/consensus flow: blind verdict, panel review, adjudication, converge or revise](assets/consensus-flow-simple.png)

[See the detailed diagram with bias guards and per-model flow](assets/consensus-flow.png)

The four guards:

- **Blind verdict.** Claude records its own verdict (APPROVE / REQUEST CHANGES / REJECT) with `record_blind` before the call that asks the panel. The engine refuses to call a reviewer without it. The verdict stands in the transcript as the input of that call; a sign-off also shows it in the chat.
- **Peer review.** Each external model reviews the plan independently and returns a verdict plus categorized critical issues; Claude weighs them as the arbiter. The models vote, Claude adjudicates.
- **No self-approval.** Sign-off requires a valid JSON approval from every selected reviewer, a ruling on every blocker and risk, and an answer to every request for material. An advisory run [agrees](TECHNICAL.md#when-an-advisory-run-agrees) only when the last answer of every reviewer in it is an approval in valid JSON. A failed call, a refused or cut reply and free text never clear an objection. Under the [stop rule](TECHNICAL.md#consensus-flow-details) a run can end as `stopped`, with the blockers open and the decision yours.
- **No silent dismissal.** Every critical issue that gets dismissed or deferred ships with a one-line reason in the final report, including the times Claude walks back one of its own blind objections. The engine rejects an adjudication that dismisses an issue without a reason.

On request ("with a fresh reader"), a fresh Claude Opus 5.6 reader with high effort checks a plan against the files it cites or tries to reproduce problems in a diff before round 1. It sees the decision without the conversation. Claude verifies the evidence before acting on it. This takes a few minutes and adds no vote. If Opus is unavailable, the command names the host model it uses instead. It is off by default. On 27 past infrastructure changes, a fresh Opus reader caught as many known bugs as GPT (20 of 22) and almost everything else it raised was real; GPT raised many more problems, about half of which could not be confirmed. A follow-up that already had a fresh read skips it.

The `/ask-*` commands carry a lighter version of the same rule. The external model only advises: Claude reads the output, applies its own judgment, and owns the synthesized answer. When the models agree, that is input, not a verdict.

Every delegate prompt also carries today's UTC date and a rule against calling an unrecognized model, tool, or version non-existent from memory: a model trained months ago marks such a claim `[unverified]` instead of filing it as a critical issue. Looking up the actual facts stays with Claude, which has tools; Grok and OpenRouter have none. See [TECHNICAL.md](TECHNICAL.md#date-grounding).

For sign-off, dismissals and deferrals need evidence. The server caches [unredacted snapshots, open findings and follow-up records](PRIVACY.md) even with sessions off. Keep the returned `carry:<id>` token for follow-ups. Outstanding blockers, conditions, needs and risks reopen with their original ids. Include the original providers and models. Saved sign-off sessions show the final plan, version and hash alongside the original question. Pass `diff: {target, head}` to review a Git diff from the merge base. Changes to reviewed files during a round end the run unresolved. Confidence is at most low for plan-only sign-off, any `unknown:` required check or a checklist item no approving reviewer checked.

When the review is about files (a document, a diff, the modules a plan touches), `/consensus` passes them as `files` on `init` (up to 20 paths under `cwd`, 256 KiB each, 1 MiB in total). In sign-off each reviewer receives the same file snapshots inline each round. Codex and Gemini on `agy` also run in isolated snapshot directories. In advisory runs every reviewer receives the text of the files as well, with two exceptions that get only the paths and open the files themselves: Gemini on `agy`, and Codex when the files are larger than 512 KiB in total. Each vote is flagged `sawFiles` when the files were delivered to the model, or `hadAccess` when it got only the paths, which does not prove that it read them. A model with neither is listed in `fileBlind`. The files must stay the same from Claude's own reading to the end of the run. See [TECHNICAL.md](TECHNICAL.md#files-under-review-consensus-step).

<details>
<summary>Deep dive: how a single /consensus round actually runs</summary>

`/consensus` is a thin driver over the core convergence engine (`core/consensus-loop.js`); the loop mechanics - round counting, the convergence rule, the configurable max-rounds cap, history, and the confidence label - live in the engine, not the command. Each round:

1. **Blind verdict.** Claude commits its own verdict (in the transcript, as the input of `record_blind`) BEFORE the panel is asked; the engine gates the reveal on it.
2. **Panel review.** The selected providers review the plan in parallel and emit APPROVE / REQUEST CHANGES / REJECT plus categorized critical issues. The server validates JSON replies against a [review schema](TECHNICAL.md#structured-replies) and in advisory mode reads the findings of text voices, which cannot approve. Invalid JSON blocks agreement and keeps the voice on the panel.
3. **Arbiter adjudication + revision.** Claude reconciles the panel verdicts and its own blind verdict; for each critical issue it picks accept, dismiss (reason required), or defer, then revises the plan for the next round.

An advisory loop converges when at least `consensus.quorumFloor` externals respond (default 2, capped at the panel size), every one of them approves in valid JSON, no call of the round failed, no reviewer still objects from an earlier round, zero critical issues remain accepted, and Claude adjudicates APPROVE - so Claude cannot self-approve. In `/consensus` the round at `consensus.maxRounds` (default 5, configurable) is a closing round: the reviewer may approve with conditions, and a run without agreement ends as `unresolved` with its open points listed ([details](TECHNICAL.md#consensus-flow-details)).

The confidence label of a converged run says how much stands behind it, not how fast it settled: `low` when the approval is on conditions, a reviewer still asked for material, or no approving reviewer had the material; otherwise `high` when the material was delivered to two or more approving reviewers, and `medium` with one (also when a reviewer opens the files itself, as GPT does). The final report lists the evidence: the approvals, the reviewer's blockers by outcome and per round, and in how many rounds Claude's blind verdict was APPROVE before it accepted a reviewer blocker.

A round only pays for voices that can still answer: a peer that fails 2 rounds running is dropped from the panel (reported once as `droppedProviders`, then never dispatched again), and the whole loop stops at `consensus.maxWallMs` (default 30 min) rather than starting another round. A dropped reviewer ends a `/consensus` run and a sign-off run unresolved: the rest cannot agree for it. See [TECHNICAL.md](TECHNICAL.md#circuit-breaker).

The same engine backs the entry points other hosts use: the `consensus` tool (runs the whole loop server-side in one call with a provider arbiter, or a single synthesis pass with `synthesizeAlways:true`) and `consensus-step` (drive it yourself, one action per call). See [TECHNICAL.md](TECHNICAL.md#consensus-flow-details) for the taxonomy and the engine contract.

> An earlier revision ran an extra "Stage 2" anonymized peer cross-review (each model scoring the others' answers blind, adapted from [karpathy/llm-council](https://github.com/karpathy/llm-council)). The engine-driven rewrite removed it to keep one source of truth; it may return as an engine feature.

</details>

## Configuration

Full setup and configuration reference lives in **[SETUP.md](SETUP.md)**. It covers:

- **Expert modes** - advisory (`read-only`) vs implementation (`workspace-write`), chosen automatically from your request
- **Config file** - location (`~/.config/deliberation/config.json`), the `DELIBERATION_CONFIG` override, and hot-reload
- **The config sections** - `providers`, `models`, `routing`, `consensus`, `pricing`, `sessions`, `debug`, `orientation`, `dashboard` - with a minimal example
- **OpenRouter models** - declaring records, `askAll` / `consensus` eligibility, fan-out, `reasoningEffort`, and arbiter selection; `consensus` also configures the round cap (`maxRounds`) and wall-time budget (`maxWallMs`, default 30 min)
- **[Claude reviewer](SETUP.md#claude-reviewer)** is off by default. Set `providers.claude.enabled` to `true` to add a file-blind reviewer using your Claude Code login and usage. The default model is `claude-opus-5-6` with high effort.
- **Structured consensus replies** use JSON automatically with Claude, with a Codex CLI that supports `--output-schema` and with the Gemini API. Gemini on `agy` uses text. For Grok, OpenRouter, LM Studio, Ollama and Bedrock, enable `structuredReplies: true` on the provider or model record only when the model supports JSON Schema. The model setting takes precedence. The default is off.
- **GPT model and effort** - `providers.codex.model` and `providers.codex.reasoningEffort` pin what `codex exec` runs, winning over `~/.codex/config.toml`
- **More GPT voices** - a `models` record with `provider: "codex"` is one more GPT voice on the same Codex login, on its own model and effort (`codex:<id>` in the panel). `init` and `/deliberation:setup` write a two-voice GPT panel when they find a logged-in `codex`
- **Long replies** on the OpenAI-compatible bridge follow the configured deadline even if the endpoint waits over five minutes to send headers. The Gemini API and OpenRouter stream partial text and usage by default. Bedrock, Ollama and LM Studio opt in with `providers.<name>.stream`. A model record's `stream` setting takes precedence. See [Timeouts](SETUP.md#timeouts).
- **Timeouts** - `providers.defaults.timeout` sets the shared ceiling except for Claude, which uses `providers.claude.timeoutMs`. `providers.<name>.timeout` overrides one, and a pinned model's `models.<id>.timeout` still wins. A host cap (`MCP_TOOL_TIMEOUT`, set by Claude Code on the web) clamps all of them and is named in the timeout message. A rate-limited (HTTP 429) call is retried once, honoring the upstream's `Retry-After`
- **Debug log** - opt-in latency / token / voting trace
- **Session persistence** - opt-in on-disk run history (incl. the host-driven `/consensus` loop) and the `session-*` tools; `sessions.captureText` (default off) additionally stores provider response bodies (scrubbed)
- **Dashboard** - opt-in local, read-only browser view of live and past runs as state graphs, with config, provider health, and usage stats. `dashboard.capture` picks metadata only (default) or full prompts and responses; secrets are scrubbed on write and PII is redacted on serve unless `dashboard.showPII` is on. Loopback only, token-protected. Every run records its project (grouped by git remote `org/repo`, with the checkout it was called from as the workspace), every provider call its request size and the timeout it actually got, which the Analyzer tab turns into drop candidates and timeout advice. Start it with `/deliberation:dashboard` or `deliberation-mcp dashboard`; restart it with `/deliberation:dashboard restart` or `npm run dashboard:restart`, stop it with `deliberation-mcp dashboard --stop`

Config history records sanitized effective snapshots and run provenance when
telemetry is enabled. Dashboard Stats shares analyze time/config filters; Config
shows separate Ask/Consensus effort and observed runtime active/pending settings.
Parallel peers share the longest selected timeout within host/consensus budgets
(`routing.timeoutPolicy: "per-provider"` opts out). Pass the panel `fanoutId` to
every progressive `ask-one` to pin settings and share a deadline, even without
dashboard logging. Use `analyze {groupBy:"config", since:"24h"}` for historical
cohorts, optionally narrowed by full `configId` or `activationId`.

For provider internals, environment variables, and manual MCP setup, see **[TECHNICAL.md](TECHNICAL.md)**.

Coming from Zen or PAL, or using the Codex plugin? See [comparisons and migration](docs/compare/).

## Author

Maintained by Anton Babenko - [LinkedIn](https://linkedin.com/in/antonbabenko), [X/Twitter](https://x.com/antonbabenko).

## Contributing

Contributions welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the workflow, commit conventions, and the automated release process. 

## License

[MIT](LICENSE)

Privacy: see [PRIVACY.md](PRIVACY.md) for what Deliberation sends and stores.

Support: open an issue in the [issue tracker](https://github.com/antonbabenko/deliberation/issues).
