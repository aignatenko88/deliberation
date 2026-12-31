# Guide: consensus review with GPT or Gemini in Claude Code

Deliberation has a second model, GPT by default, review your plan or code change before you ship it. Install it once, then say **"get consensus"** in Claude Code.

This guide covers the fork [aignatenko88/deliberation](https://github.com/aignatenko88/deliberation) of Anton Babenko's [plugin](https://github.com/antonbabenko/deliberation).

## Benefits

- **It finds what Claude missed.** Claude rarely catches its own mistakes; an outside model does. The chart below shows how often.
- **Agreement means something.** The program counts a run as agreed only when every reviewer approved in its last answer. A failed call, a cut-off reply or plain text never counts.
- **No finding gets lost.** Claude must accept, dismiss or postpone each one and give a reason, and the report lists them all.
- **The cost is limited.** A run stops after 5 rounds or 30 minutes of reviewer time. GPT runs on your ChatGPT plan, with no separate bill.
- **You stay in control.** The reviewer only reads your files, and nothing is committed or pushed. For a decision that needs proof, you can [sign it](#sign-a-decision).

![In 173 of 206 rounds that Claude approved, the reviewer still found blockers](../assets/guide/benefits-chart.png)

*69 consensus runs, almost all with a GPT reviewer, 9 to 17 December 2026*

These are not just nitpicks. From 12 to 17 December, Claude checked the findings and agreed with at least one of them in 70 of the 93 rounds that it had approved (75%).

## Install

You need Claude Code, git, Node.js 18 or newer and a ChatGPT account. To use Gemini instead of GPT, skip step 1 and follow [the Gemini steps](#gemini-as-a-backup-or-as-the-only-reviewer-optional) after step 2.

1. Install the Codex CLI and log in with ChatGPT:

   ```bash
   npm install -g @openai/codex
   codex login
   ```
2. Install the plugin:

   ```bash
   claude plugin marketplace add aignatenko88/deliberation
   claude plugin install deliberation@antonbabenko-deliberation
   ```
3. Turn on automatic updates: in Claude Code run `/plugin`, open **Marketplaces**, pick `antonbabenko-deliberation` and turn on auto-update.
4. Run `/deliberation:setup` and accept the short command name. Then restart Claude Code.
5. Run `/deliberation:doctor`. Both GPT lines should say OK. With Gemini only, the Gemini line should, and a warning about Codex is expected.

## Use it

Say **"get consensus"** when a plan or a change matters. It works best when you name the decision and what blocks it:

> get consensus: is this diff safe to merge? Only data loss or a broken deploy blocks.

Claude picks the reviewer (GPT for most work, Gemini if you set it up and GPT cannot answer) and runs the review. You get one of four results:

| Result | Means | What you do |
| --- | --- | --- |
| **Agreed** | The reviewer approved and nothing is left open | Ship it through your normal pull request and CI |
| **Agreed with conditions** | Approved, if the reviewer's listed conditions are met first | Do each condition before the step it names |
| **Unresolved** | Still open after the last round; each open point is listed with both views | Decide each point: fix it, accept the risk, or split the change |
| **Stopped** | Only smaller objections are left, or the reviewer answered in plain text. This is not agreement | Read what is left and decide yourself |

Use it for code diffs to shared code and for production changes. Skip it for small changes your tests already cover. [When it fits](#when-it-fits) says more.

## When it fits

A run reviews one decision: a question with a yes-or-no answer tied to your next step. Claude starts one only when you ask for it.

- **Good fits:** a diff to shared code, a database or data migration, a change to an API or event that others use, a production or infrastructure change, a design before you build it ("build as designed, build a smaller version, or don't build?"), and a choice between named options.
- **Poor fits:** a small change your tests already cover, and a question with no decision behind it.
- **An audit of a whole codebase** is many decisions. Split it into lanes, such as one service, one module or one concern, and ask for one run per lane. To review a lane again after fixes, say "get consensus again" on that lane, so the round limit, the trend check and the open points still apply. A series of reviews built by hand outside `/consensus` has none of these: in one project such a series ran eight rounds over three days, with about 7, 6 and 8 findings in rounds 6 to 8, and nothing said that it had stopped shrinking.
- **When the rounds stop shrinking,** the run says so from round 3. Cut the part that keeps failing or narrow the decision, rather than patch it again.

## What you get

During the run, a small band above the message box shows the steps, the earlier rounds and the step in work:

```text
Review with GPT                                          Round 2 ⌄
╭────────────────────────────────────────────────────────────────╮
│ ✓ Round 1 · 4 found, 3 fixed, 1 rejected                  8:07 │
│ ✓ Claude wrote its own verdict                            0:20 │
│ → GPT reads the fixes                                     0:40 │
│ · Claude checks the answer                                     │
╰────────────────────────────────────────────────────────────────╯
Usually 3–6 min
```

In VS Code and the desktop app a small owl stands before the title: it reads while the review runs, and shows at the end how it went. The arrow folds the list to one line. When the review has ended, one line stays with the result, and the arrow opens its steps again.

You can keep reading or typing while it runs. On the phone, and in tools other than Claude Code, Claude writes one sentence for each step instead.

At the end Claude tells you in one sentence how the review ended, with every condition and every point that is still open. A **blocker** is a problem that must be fixed before the reviewer says yes; a **note** is a suggestion that never blocks. If you have to decide something, a small window asks you.

Claude fixes the problems it accepts as the run goes: it edits your plan or code, and you see every change in the chat. It does not commit or push.

A run usually takes 5 to 15 minutes. GPT's part counts against your ChatGPT plan; Claude's part is your normal Claude usage.

An example of the end:

> **⚐✓ GPT and I agree.**
>
> - The question was, “Is this diff safe to merge?”
> - GPT raised 3 points in 2 rounds. I fixed 2 and postponed 1.

The flag shows the result at a glance: `⚐✓` agreed, `⚑!` you decide, `⚐?` not agreed, `⚐×` no result. Ask for the full report to see each point with its ruling, the time and the cost.

If you prefer it plain, type `/look minimal`. It counts at once and costs no turn: the words stay the same, without flags, banners and movement. `/look full` brings them back, and `/look sample` shows an example. Other plugins with a band can follow the same choice. In an older Claude Code use `/deliberation:change-look`.

## Useful features

| You want to | Say or run |
| --- | --- |
| Choose the reviewer | "get consensus with Gemini" |
| Ask every model at once, for a decision that matters a lot | "get consensus with all models" |
| Say what may block, so small points do not | "get consensus: is this safe to merge? Only data loss blocks." |
| Have a fresh Claude check the change first | "get consensus with a pre-review" |
| Review again after a fix, with the open points carried over | "get consensus again on the fixed version" |
| Watch a run, or look up an old one | `/deliberation:dashboard` ([more](#dashboard)) |
| Prove who approved a decision | "signed sign-off" ([more](#sign-a-decision)) |
| Check the setup and get a fix for each problem | `/deliberation:doctor` |
| Send one tiny paid call to each model, to see that it answers | `/deliberation:ping-models` |
| See which models are slow or add little | `/deliberation:analyze` |
| Change how reviews look, with banners or plain | `/look` |
| See the numbers and ratings kept about your runs, with every field | `/deliberation:stats` |

## How a run works

![A run is agreed only when the reviewer approves](../assets/guide/how-a-run-works.png)

*One consensus run · setup, up to 5 rounds, 3 endings*

- A run answers one yes-or-no question in up to five rounds.
- Before round 1, Claude prints how long the run should take. During the run, a band above the message box shows the steps with their times and what came of the earlier rounds.
- Each round: Claude writes its own verdict first, the reviewer reviews, Claude rules on every blocker and fixes what it accepts.
- GPT and Gemini answer in a fixed JSON form, so their reply cannot be misread as an approval. A failed call, a reply that does not fit the form and an answer in plain text all count as an objection. The next round asks again. Two failed calls in a row end the run.
- For an extra check, say "get consensus with a pre-review". A fresh Claude reader, with none of your conversation, checks the change before the reviewer is called. It is Claude Opus 5.6 with high effort and adds a few minutes.
- The reviewer only reads. It never changes your files.

## What it is made of

![The server on your computer runs the review and decides when it is agreed](../assets/guide/architecture.png)

*The parts of Deliberation · dashed line: used when GPT cannot answer or when you ask for Gemini*

The plan and the files under review leave your computer: they go to the provider of the reviewer. In a normal run GPT can open any file in the project folder, including files that Git ignores, such as `.env`. Keep secrets out of it.

## Dashboard

The dashboard is a local web page that shows a run while it happens and keeps the history. It only reads: you cannot start or change a run there.

![The Live tab: GPT is reviewing in round 2 of 5, with three findings and their rulings above a timeline](../assets/guide/dashboard.png)

The Live tab during an example run with made-up findings. "Arbiter" is Claude and "codex" is GPT.

1. Turn on recording in `~/.config/deliberation/config.json`. Runs from before that are not shown.

   ```json
   "dashboard": { "enabled": true, "capture": "content" }
   ```
2. In Claude Code, run `/deliberation:dashboard`. Your browser opens the page.
3. After an update, run `/deliberation:dashboard restart`.

| Tab | Shows |
| --- | --- |
| Live | The current step, each finding with its ruling, and a signature that you still owe |
| Runs | Earlier runs, by project |
| Config | The settings in use |
| Stats | Time, tokens and failures for each model |
| Analyzer | Which models add little, and where timeouts happen |

With `"capture": "content"` the texts of your reviews are saved on your disk. Leave it out to save only times, verdicts and counts. The link holds a private token, so do not share it.

## Sign a decision

A normal run needs no signature. Ask for a **signed sign-off** only when you must be able to prove later who approved what, for example for a risky production change. It takes longer, and it ends without a sign-off if anything stays open.

![Only your signatures turn an agreed review into a sign-off](../assets/guide/signing-steps.png)

*A signed sign-off · 6 steps, yours in blue*

**Once, before your first sign-off:**

1. Create a signing key. Choose a strong passphrase when asked. With a hardware key, use `-t ed25519-sk` instead.

   ```bash
   mkdir -m 700 -p ~/.deliberation-signing
   ssh-keygen -t ed25519 -f ~/.deliberation-signing/deliberation_sk
   ```
2. Have your public key added to `.github/consensus/allowed_signers` in the repository, through a pull request. A repository without this file needs the `consensus.signersFallback` setting. The steps are in [the signing guide](dev/signing.md#enrol-the-first-key).

**For each sign-off:**

1. In your own terminal, start the signing window and leave it open:

   ```bash
   node ~/.claude/plugins/marketplaces/antonbabenko-deliberation/scripts/attest.js watch --popup
   ```
2. Ask Claude: "signed sign-off: is this change safe to apply?"
3. When the popup opens, compare it with what you asked for. Then type your passphrase and choose **Sign**. Close it with **Do not sign** if anything looks wrong.

![The signing popup: the decision, the reviewed files and the required checks above a passphrase field](../assets/guide/signing-popup.png)

The popup with an example request. A long request is shortened, and **Show everything** opens all of it.

- **Never type the passphrase into a chat,** and never let Claude start the signing window.
- The popup needs Linux with Zenity. Without `--popup`, the same window asks in the terminal.
- The popup cannot prove that it is genuine: another program that runs as you could copy it. For important signatures, use a hardware key.

We have tried sign-off on our own changes, but no run has reached a full sign-off yet: the reviewer still had open points each time. For daily work, use a normal run.

## Results

We gave GPT six past changes to the plugin whose bugs we already knew, without telling it the bugs. It caught 9 of the 13, and each review took under 2 minutes.

![GPT caught 9 of 13 known bugs in past changes](../assets/guide/benchmark-plugin.png)

*Consensus benchmark in the fork · gpt-6.3-astra, one review per change, 14 December 2026*

Those six changes were all to the plugin's own code. GPT missed all three bugs in the time-budget arithmetic, so **test numbers and limits yourself**. It does not replace CI or your tests.

Treat each blocker as a claim to check, not a fact.

GPT calls count against your ChatGPT plan; there is no separate bill. Claude's part is your normal Claude usage (`/cost` shows it). Claude Opus 5.6 is the right choice for a run; Claude Fable costs about twice as much.

## Reference

### Something went wrong

Run `/deliberation:doctor` first. Each warning includes a fix.

| What you see | Fix |
| --- | --- |
| Codex "has no credential yet" | Run `codex login` |
| A model "is not in the Codex CLI's model catalog" | Run `npm install -g @openai/codex`, then `codex login` |
| Gemini unavailable | Start Claude Code from a terminal that has `GEMINI_API_KEY` set |
| `/consensus` is an unknown command | Use `/deliberation:consensus`, or rerun `/deliberation:setup` |
| `session-expired` | The run sat idle for 2 hours or the server restarted. Start a new run, with the `carry` the reply gives |

### Gemini as a backup or as the only reviewer (optional)

1. Create a Gemini API key in Google AI Studio and turn on billing for its project.
2. Put `export GEMINI_API_KEY=...` in your shell profile. Never paste the key into a chat.
3. Start Claude Code from a new terminal and run `/deliberation:setup gemini`. The ping Gemini line should say OK. Then restart Claude Code.

This sets up Gemini 4 Carbon. It then reviews when GPT cannot answer, or when you say "get consensus with Gemini". Without the Codex CLI it is the only reviewer. Each review is billed to the project of the key. Do not use the Antigravity CLI (`agy`) for this: its terms forbid access through third-party tools.

### Settings

Edit `~/.config/deliberation/config.json`, then run `/mcp` and pick Reconnect on the Deliberation server.

| Setting | Default | What it does |
| --- | --- | --- |
| `consensus.maxRounds` | 5 | Rounds in a run |
| `consensus.maxWallMs` | 1800000 (30 min) | Reviewer time per run |
| `providers.codex.model` | gpt-6.3-astra | The main GPT reviewer |
| `providers.gemini.apiModel` | gemini-4-carbon, when you run `init --gemini` | The Gemini reviewer |
| `pricing` | empty | Prices per model, so a run reports its cost |
| `sessions.persist` | false | Keeps a record of each run |
| `look` | full | `minimal` takes away flags, banners and movement: the same words with one plain sign, in the colours of your program |
| `stats.enabled` | true | Keeps counts, times and model names of each run on your machine, never text or paths. Nothing is sent |
| `stats.askRating` | true | Asks once after a review how useful it was. Deliberation sends your answer nowhere. A plugin of your company can collect ratings: it gets your choice, the reason and a short description in plain words, and your own words or the findings and decisions of a review only after your yes |
| `dashboard.enabled` | false | Records runs for the dashboard |
| `consensus.signingKey` | `~/.deliberation-signing/deliberation_sk` | Your key for sign-offs |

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

To remove it, run `/deliberation:uninstall` in Claude Code, then:

```bash
claude plugin uninstall deliberation@antonbabenko-deliberation
claude plugin marketplace remove antonbabenko-deliberation
```

Where the upstream docs say `npx -y @antonbabenko/deliberation-mcp ...`, run `node ~/.claude/plugins/marketplaces/antonbabenko-deliberation/server/mcp/index.js ...` instead: the npx package has none of the fork's changes.
