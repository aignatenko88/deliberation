---
name: consensus
description: Arbiter-mediated consensus - Claude commits a blind verdict, one external model reviews (GPT when it can answer, otherwise Gemini; the whole panel on request), then Claude adjudicates and revises. Converges only with cross-model agreement. Driven by the consensus-step engine.
allowed-tools: mcp__deliberation__consensus-step, mcp__deliberation__panel, mcp__deliberation__codex-login, AskUserQuestion
timeout: 900000
---

# Consensus (arbiter-mediated convergence loop, driven by the core engine)

This command is a THIN DRIVER over the `mcp__deliberation__consensus-step` tool. The
multi-round loop - round counting, the convergence rule, the max-rounds cap, and the
round history - lives in the core state machine (`core/consensus-loop.js`), NOT in this
prompt. The command's job is the three things only the host (Claude) can do as the
arbiter: commit a **blind verdict** before seeing the panel, **adjudicate** which
critical issues are real (with a reason for every dismissal), and **author the revised
plan** between rounds.

This is **arbiter-mediated consensus, not pure democracy**: the external models vote
independently (the server fans out to them in `dispatch_peers`), but Claude commits its
blind verdict first, cannot converge on its own vote alone (the engine requires a
responding peer to APPROVE), and must show a reason for every dismissed issue.

A run is Claude plus ONE external voice: a GPT model when one can answer, otherwise Gemini
(Setup step 4 picks it). The whole configured panel runs when the user asks for it, or when
neither of the two can answer.

A run signs off ONE decision. You state it at `init` together with what blocks it (Setup
step 5). The reviewer separates blockers from notes, every blocker gets an id that follows
it through the rounds, and the last round is a closing round: it ends the run as agreed,
agreed with the reviewer's conditions, or unresolved with the open points listed.

## Input

Plan, design, spec, or proposal to refine: $ARGUMENTS

## When to use

- Refining a plan before execution
- Stress-testing a design decision
- Reaching consensus on a tradeoff
- Any case where you want signed-off agreement, not just parallel opinions

## When NOT to use

- One-off lookup or fact check - a run costs minutes; answer it yourself unless the user
  asked for another model
- Time-sensitive work - this loop can take several minutes

## How the engine maps to this command

`consensus-step` is one action per call; it holds the `LoopState` server-side by
`sessionId` (ephemeral - lost on server restart / TTL). The status it returns tells you
the next action:

| Action | You supply | Engine returns | Next |
|--------|-----------|----------------|------|
| `init` | `prompt` (the plan), `expert`, `cwd`, optional `voices` (panel names; the loop uses only these), optional `files` (`[{path}]`, up to 20, relative to `cwd`; `cwd` is required with them), `decision`, `bar`, optional `outOfScope` (the frame, Setup step 5), optional `carry` (the `carry` of an earlier run on the same material, Setup step 6) | `sessionId`, `status: await_blind`, `round`, `maxRounds`, `closing`, `frame`, `blindPrompt`, `estimate` (reviewer time and price of the run, from earlier calls) | write blind, `record_blind` |
| `record_blind` | `sessionId`, `blindVerdict` (your verdict text) | `status: await_peers` | `dispatch_peers` |
| `dispatch_peers` | `sessionId` | `status: await_adjudication`, `closing`, `opinions[]` (per-voice `{source, isError, message?, verdict, countsAs?, firstLook?, criticalIssues, notes?, needs?, sawFiles, fileNotes?}`; each critical issue is a blocker `{id, category, description, condition?}`), `fileBlind[]` (responding voices that cannot be shown to have the files: undelivered, or tainted by a workspace mutation), `reviewFiles[]` (echo of the paths this round reviewed), `workspaceMutated[]` (every voice, errored or not, whose read-only run changed the workspace), optional `droppedProviders[]`, optional `unavailableProviders[]` (`{name, reason}`: skipped before dispatch - no CLI / no credential), `spent` (the run's reviewer time, tokens and price so far); or a terminal `status: unresolved` + `stopReason` + `spent` + `carry` (when the run has blockers on record) | adjudicate, `submit_adjudication` |
| `submit_adjudication` | `sessionId`, `verdict`, `decisions[]` (each with the blocker's `id`) | `converged: true` + `finalReport` + `confidence` + `evidence` + optional `conditions[]`, OR `status: await_revision` + `blockersPerRound` + `stalled`, OR in the closing round `status: unresolved` + `finalReport` + `openBlockers[]`; a terminal reply also carries `spent`, `carry` when a blocker was raised or carried in, and `unmetNeeds[]` when the reviewer still asked for material | done, OR revise, OR done |
| `submit_revision` | `sessionId`, `revisedPlan`, `diffSummary`, optional `answers[]` (`{id, change}`), optional `closing: true`, optional `files` (the whole list for the rounds that follow; `cwd` too when the loop has no files yet) | `status: await_blind` (next round) + `closing`, and `reviewFiles[]` when `files` was given | next round |

The engine injects the expert persona server-side from the `expert` key (no prompt-file
read needed), authors the per-round blind/peer prompts (the frame, every blocker so far
with its outcome, the plan), parses each reviewer's verdict, blockers and notes, keeps the
ledger of blockers, counts rounds, enforces the configurable max-rounds cap
(`consensus.maxRounds`, default 5; the round at the cap is the closing round), evaluates
convergence, computes the confidence label and writes the final report. Do NOT
re-implement any of that here.

## Workflow

### Setup (run once)

1. **Identify the expert key.** Default `plan-reviewer`. Override only if `$ARGUMENTS`
   clearly maps to another role:
   - Architecture / design tradeoffs -> `architect`
   - Security / threat modeling -> `security-analyst`
   - Code review of a concrete diff -> `code-reviewer`
   - A post, article, README, or other prose meant to read like its author -> `writing-editor`

   Pass this key verbatim as `expert`; the server injects the matching persona for the
   PEER dispatch. There is no prompt-file Glob and no inlined fallback - the running MCP
   server is the single source of truth for persona text. An unknown key does NOT error:
   the server silently runs WITHOUT a persona (generic review), so use a key from the list
   above. Also adopt the chosen expert's lens yourself when writing your blind verdict and
   adjudicating (the engine's host prompts are generic; you supply the expert framing).
2. **Set cwd**: use `process.cwd()` as the MCP `cwd` on `init` AND on `dispatch_peers`.
   On `init` it is the root the `files` resolve against; on `dispatch_peers` it is where
   peers run, and with `files` it must be the same directory as on `init`. The other
   actions do not need it.
3. **Log GPT in first.** Call `mcp__deliberation__panel({ for: "consensus", expert: "[expert]", cwd: "[cwd]" })`
   and check its `needsLogin` (step 4 reads `providers` and `models` from the same result).
   If it contains `codex`, GPT has no ChatGPT login on this machine yet. Log it in now, before `init`, so GPT votes from round 1 (a codex voice that
   errors every round is dropped by the circuit breaker):
   1. Call `mcp__deliberation__codex-login({})` and print its `message` as-is EVERY time you
      call it (the link and the code each stay on their own line). Then act on `status`:
      - `authenticated`: keep codex and go on.
      - `starting` (no code yet; each call already waits up to ~20s for one): call again.
        Three `starting` results in a row count as `failed`.
      - `pending`: go to step 2.
      - `failed`, `unavailable`, a call that errors, or anything else: continue without waiting for GPT, and name it once with that message.
   2. Ask the user with `AskUserQuestion` ("Approve the GPT login in the browser with the code
      above, then pick one"), options `Done - include GPT` and `Skip GPT this run`. A host
      without `AskUserQuestion` asks the same in one plain line and ends the turn; treat the
      user's reply as that choice.
   3. `Skip`: continue without waiting for GPT. `Done`: call `codex-login` again, print its `message`, and act on `status`
      as in step 1, except `pending`: ask step 2 once more; if after that second `Done` it is
      still `pending`, continue without waiting for GPT and say GPT answers from the next run once the login lands.
   Caps for the whole gate: at most 3 `starting` results in a row and at most 2 questions;
   past either, continue without waiting for GPT.
   Without GPT, step 4 treats `codex` and every `codex:<id>` voice as unavailable. Only a
   whole-panel run still dispatches codex then, and its voice errors with the same code.
   That is harmless: an errored voice does not count toward convergence, costs about a
   second, and the circuit breaker drops it after 2 failed rounds. `panel` only reads a
   flag; the login starts here, after the user asked for a consensus run, so the 15-minute
   code is spent on this run.
4. **Pick the voice.** Unless the user asked for the whole panel ("all models", "full
   panel", "every model"), the run is Claude plus ONE external voice. Choose it from the
   `providers` and `models` of the step 3 `panel` result (`models` maps each name to its
   model id; `null` is the CLI's own default).
   When the user named the reviewer ("ask Gemini", "with gpt-6.2-sol"), take the voice in
   `providers` that matches the name; a plain "GPT" leaves the choice between the GPT voices
   to rule 1. When none matches, say so and pick by the rule below. Otherwise:
   1. **GPT first.** A GPT voice is `codex`, a `codex:<id>` record, or any other voice
      whose model id names an OpenAI model (`openai.` or `openai/` in the id, as in a
      `bedrock:<id>` or `openrouter:<alias>` record). GPT is available when one of them is
      in `providers`; a step 3 that ended without a login rules out only `codex` and
      `codex:<id>`. Pick exactly ONE by how hard the task is:
      - **Complex -> the most capable GPT model** (`gpt-6.3-astra` in the default panel,
        the built-in `codex` voice): architecture or design tradeoffs, security or auth,
        data migrations, infrastructure or production changes, concurrency, a plan with
        steps that are hard to undo, a diff over about 300 lines or 5 files, or any case
        where a wrong answer is expensive.
      - **Routine -> the fast GPT model** (`gpt-6.2-sol` in the default panel, `codex:sol`):
        a small reversible change in one component, config, docs or prose, a rename, a
        small diff, a narrow question.
      - Unsure which it is, or only one GPT voice in `providers`: take the most capable
        one there. With other model ids, judge by the ids; when they do not tell, the
        built-in `codex` voice is the capable one.
   2. **Otherwise Gemini.** No GPT voice available and `gemini` in `providers`: pick `gemini`.
      On an API key it cannot read the repo, so pass on `init` every file the decision
      depends on (Round loop step 4, "A reviewer that cannot read the repo").
   3. **Neither.** Send no `voices`; the loop runs on the panel as configured.

   Pass the choice as `voices: ["<name>"]` on `init`. For the whole panel, send no `voices`.
   Print the choice with its model and a reason of a few words:
   ```
   /consensus: panel = Claude + codex (gpt-6.3-astra) - complex: data migration
   ```
5. **Frame the decision.** A reviewer that is asked to "review the plan" finds new points
   in every round and never approves. Before `init`, write three short texts:
   - `decision`: the ONE question this run signs off, answerable with yes or no. Tie it
     to the next action: "Is this plan ready to start step 1?", "Is this diff safe to
     merge?". Not "is this plan good".
   - `bar`: what blocks that decision, in one or two sentences, and where the rest gets
     settled ("naming and test lists are settled in the pull request").
   - `outOfScope`: what this run does not decide. Leave it out when there is nothing.

   When the user stated the decision or what blocks it, use their words.
   The reviewer sees all three in every round and is told that you wrote them and that it
   may block on the frame itself, so write a bar you would accept from someone else. When
   the plan is too broad for one decision (several systems, or design and build at once),
   say so and pick the first decision. Print the frame:
   ```
   /consensus: decision = [decision]
   /consensus: blocks = [bar]
   /consensus: out of scope = [outOfScope, or "nothing"]
   ```
   A bar that names an open class of point has no end: there is always one more test to
   add or one more sentence a document could carry. Bound such a class in the bar ("a
   missing test blocks only for behaviour this change adds") or name it as a note.
6. **Continue an earlier run.** A new run knows nothing of an earlier one: its reviewer
   reads the material from the start and finds new points, so run after run never ends.
   When an earlier run in this conversation reviewed an earlier version of the same plan,
   diff or document, pass the `carry` text of its last reply as `carry` on `init`. That
   holds whether it ended unresolved, was cut short, or converged before the material
   changed again. The reviewer then gets the earlier blockers with their outcome, checks
   those first, and may raise a new blocker only on what changed since that run or with
   the concrete failure it causes. Do not pass the `carry` of a run on other material,
   and do not edit it: its lines keep their ids, and the follow-up run numbers its
   blockers after them (when the highest id in it is `R5-2`, its round 1 gives `R6-1`), so
   pass each blocker's `id` back as the reply gives it. In the `prompt`, say what changed
   since the version that run saw.
   Print one line:
   ```
   /consensus: follow-up of the earlier run ([n] earlier blockers carried over)
   ```
7. **Pre-review a diff with a fresh reader.** Do this only when the run reviews a diff
   (expert `code-reviewer`, with the diff as a file) and your host can start a subagent
   that does not share this conversation. Skip it when the user asked for a quick run or
   said to leave it out, when the diff is under about 50 changed lines, and in a
   follow-up run whose earlier run had one; print `/consensus: pre-review skipped
   ([reason])`. Why it exists: you wrote or fixed this code, so your blind verdict reads
   it the way its author does. A reader without that history finds what you no longer
   see, and every finding fixed here is a round the external reviewer does not spend.
   It is not a vote and replaces no round.

   Start ONE subagent on your own model. Never use another vendor's model for it: the
   external reviewers are the only other models in a run, and they are called only by
   `dispatch_peers`. Print `/consensus: pre-review started (a fresh reader; expect 15 to
   25 minutes for a diff of several hundred lines)`. Give the subagent:
   - the repository root and the path of the diff file (every part, when the diff is
     split), with the rule that it changes no
     tracked file and keeps its scripts in a directory of its own under `.review/`;
   - the frame word for word: `decision`, `bar`, `outOfScope`;
   - the `carry` text, when Setup step 6 applies;
   - NOT your blind verdict, your opinion of the change, or what you expect it to find.

   Its task, in this order:
   1. Read the whole diff, then every changed function in full in its file.
   2. For each changed rule, look for an input that gives a wrong result, and run it. A
      finding counts only with the input, the result it gave and the result it should
      give. A point it could not run is a note.
   3. Run the project's own checks (tests, typecheck, generated-file checks) and report
      each command with its exit code.
   4. Read every changed sentence of documentation against the code: one finding for
      each statement the code contradicts.
   5. Report the findings that meet the bar, each with its reproduction; the notes; what
      it ran, with results; and what it did not check.

   When it reports, run each reproduction yourself before you act on it: the report is
   a claim, not evidence. Fix the findings that hold, rerun the checks, and write a
   diff file for the new head. When the change is not yours to edit (the user asked only
   for a review), fix nothing and list those findings as open. Drop the others with a
   one-line reason. Then put a
   section "Found before this run" into the `prompt`, one line per finding with how it
   was settled, so the reviewer starts from them. Print:
   ```
   /consensus: pre-review = [n] findings ([m] fixed, [k] dropped), [t] min
   ```
   If the subagent cannot be started or does not report, say so in one line and go on:
   the run does not depend on it.
8. Print:
   ```
   /consensus: starting consensus loop (engine-driven, expert=[expert])
   ```

### Init

Call `consensus-step` with `action: "init"`:
```
mcp__deliberation__consensus-step({ action: "init", prompt: "$ARGUMENTS", decision: "[decision]", bar: "[what blocks]", outOfScope: "[out of scope]", expert: "[expert]", cwd: "[cwd]", voices: ["[voice]"], files: [{ path: "docs/plan.md" }, { path: "src/server.js" }] })
```
`voices` is the one name from Setup step 4; leave it out only for a whole-panel run. An
`error` of `voices-unavailable` lists the names that can answer in `available`: pick again
from those by the step 4 rule and call `init` once more.
`files` is optional: pass the artifact under review and its sources (see "Files under
review" below); leave it out for a purely conceptual question.
`decision`, `bar` and `outOfScope` are the frame from Setup step 5. Keep the plan itself
in `prompt` (or in `files`), not in the frame.
`carry` is the text from Setup step 6; leave it out for a first run.
It returns `sessionId`, `status: "await_blind"`, `round: 1`, `maxRounds`, `closing`, the
`frame` as the engine stored it, `blindPrompt` and `estimate`. Carry the
`sessionId` through every later call. If it returns an `error` (e.g. `session-expired` on
a later call), report it and stop - the in-memory state was lost; re-run from `init`.

**Print the estimate** before the first round, on one line. `init` calls no provider, so
nothing is spent yet. `estimate` is `{ rounds, roundMs, runMs, costUsd, budgetMs, voices[] }`:
`roundMs`, `runMs` and `costUsd` are `{ low, high }` ranges or `null`, and each voice has
`{ source, model, calls, ms, tokens, costUsd, unpriced? }`; a voice's `ms`, `tokens` and
`costUsd` are each a range or `null`. `tokens` is the range of the token totals of its
earlier calls, and `null` when none of them has a total. The figures come from the
earlier calls of the same voices (`calls` of them; at most the last 20): a voice's time
spans its fastest and its slowest call, a round takes as long as its slowest voice (`roundMs`
holds the largest `low` and the largest `high` among the voices), and a run spans one round
and `rounds` rounds. They cover the
reviewers only: your own turns between the rounds, and your own tokens, are not in them.
```
/consensus: estimate = 1 to 5 rounds, 1m 16s to 3m 40s of reviewer time each, up to 18m 20s in all (gemini: 12 earlier calls); reviewer cost $0.21 to $2.75
```
- `runMs` is `null` (at least one voice has no earlier call on record): give the limits
  instead of a time: `no time estimate ([voices with calls: 0] not called yet); at most [rounds] rounds, and no round starts after [budgetMs as minutes] minutes of reviewer time`.
  `costUsd` can still hold a figure from the other voices: print it as usual.
  Leave the minutes out when `budgetMs` is `null`.
- `costUsd` is `null`: give tokens when a voice has them (`about 40k to 70k tokens a round`)
  and the reason from its `unpriced`: `no-price` -> `no price set for <model>` (the user can
  add one under `pricing` in the config), `no-split` -> `<source> does not report
  input and output tokens`, `no-calls` -> `no earlier calls`. For `codex` on a ChatGPT login add that calls
  count against the plan's limits and have no per-token bill.
- When `costUsd` covers only some voices, name the ones it leaves out.

### Round loop (driven by the returned status)

Repeat the following until a call returns `converged: true` or `status: "unresolved"`.
The engine owns the round number and the cap; read `round` from each response - never
assume a fixed count. **If any call returns an `error`** (e.g. `session-expired`,
`unexpected-action-for-status`, or a no-reason dismissal), report it and stop - the
in-memory `LoopState` for that `sessionId` may be gone, so recover by re-running from
`init`.

1. **Print the round header** using the returned `round`. When the response that opened
   the round has `closing: true`, this is the closing round: say so in the header.
   ```
   --- Round R ---
   --- Round R (closing round) ---
   ```

2. **Commit the blind verdict BEFORE revealing the panel.** In a message of its OWN,
   BEFORE the message that calls `record_blind`, Claude writes its own verdict from the
   returned `blindPrompt` only (it has not seen any panel output). When `blindPrompt`
   lists files under review, open and read each listed file first and judge them too. Use the strict
   shape so it is comparable to the panel:
   ```
   **Verdict**: APPROVE | REQUEST CHANGES | REJECT
   **Critical issues** (blockers by the frame's bar; empty = none):
     - `[category]` issue
   **One-line bottom line**: [single sentence]
   ```
   `[category]` is one of: `security`, `correctness`, `scope`, `ambiguity`,
   `performance`, `ops`. Judge the decision in the frame, by its bar: a point that does
   not block that decision is not a critical issue. Print:
   ```
   Claude blind (R{R}): APPROVE | REQUEST CHANGES | REJECT (N critical)
   ```
   Emitting it in an earlier message than `record_blind` makes the pre-commitment visible
   in the transcript. Do NOT edit it after seeing the panel; it appears verbatim in the
   final report.

3. **Record it** - in the NEXT message:
   ```
   mcp__deliberation__consensus-step({ action: "record_blind", sessionId: "[sid]", blindVerdict: "[your full blind verdict text]" })
   ```

4. **Dispatch the panel** (pass `cwd` here - this is where the peers run). FIRST, on the line
   before the call, print a short expectation note so the wait never looks like a hang (the
   call returns only after ALL voices finish; no partial output mid-call):
   ```
   Round R of [maxRounds]: dispatching the panel in parallel...
   ```
   From round 2 on, append the previous round's measured time (its slowest voice's `ms`,
   formatted like the round time footer) so the estimate is real, not a guess:
   ```
   Round R of [maxRounds]: dispatching the panel in parallel... (last round: 4m 42s, slowest: grok)
   ```
   Then call:
   ```
   mcp__deliberation__consensus-step({ action: "dispatch_peers", sessionId: "[sid]", cwd: "[cwd]" })
   ```
   The server dispatches the voices this loop started with: the one from Setup step 4, or
   for a whole-panel run the enabled built-ins + eligible OpenRouter delegates. It fans
   out in parallel, then parses each reply.
   It returns `opinions[]`: one
   `{ source, isError, errorKind?, message?, verdict, criticalIssues, excerpt?, model, reasoningEffort, ms }`
   per voice (`message` only on an errored voice, bounded plain text; `excerpt` only on a
   non-APPROVE voice whose reply had no `[category]` bullets: the first and last 600
   characters of its text, so you can still turn its objection into a decision). `source` is `codex`, `gemini`, `grok`, or `openrouter:<alias>`.
   Each entry of `criticalIssues` is a BLOCKER `{ id, category, description, condition? }`:
   `id` (`R2-1`) is its ledger id, which you pass back in your decision. A voice may also
   carry `notes[]`: points it does not block on, and `needs[]`: material it could not see
   and says the decision depends on (see "A reviewer that cannot read the repo" below).
   `countsAs: "REQUEST_CHANGES"` marks an
   APPROVE that still lists a blocker: it contradicts itself, and the engine counts it as
   a request for changes whatever you decide about that blocker.
   - On **round 1 only**, print the panel block (one line per voice from `opinions[]`),
     showing the real reasoning effort - `reasoningEffort` when it is set (Grok,
     OpenRouter, and Gemini on an API key with an effort in the config). When it is
     `null`, print `n/a (CLI)` for `codex` and `default` for `gemini` (the model's own
     thinking level):
     ```
     Consensus panel (round 1, typical 30-60s/round):
       - codex                          (built-in)    reasoning: n/a (CLI)
       - gemini                         (built-in)    reasoning: default
       - grok                           (built-in)    reasoning: high
       - or:<alias>                     (delegate)    reasoning: high
     ```
     If `opinions[]` has > 3 voices, also print:
     `Warning: N voting voices x up to maxRounds rounds = significant token cost AND a stricter convergence bar (every responding voice must APPROVE).`
   - Print a status line per voice (`isError: true` -> ERRORED, excluded from the bar):
     ```
     codex (R{R}): APPROVE (2 notes)
     gemini (R{R}): REQUEST CHANGES (3 blockers, 1 note)
     codex:sol (R{R}): APPROVE WITH CONDITIONS (2 conditions)
     grok (R{R}): ERRORED (missing-auth)
     ```
     Leave the counts out when they are zero. `APPROVE WITH CONDITIONS` is an APPROVE in
     the closing round whose blockers all have `condition: true`. For a voice with
     `countsAs`, print `APPROVE, counted as REQUEST CHANGES (1 blocker)`.
     An ERRORED codex voice whose `message` carries a login link and one-time code has no
     ChatGPT login yet; Deliberation started `codex login --device-auth`. Print that message
     in full under its status line: once the user approves, GPT joins from the next round.
     This is the fallback for a login that Setup step 3 cannot see (a spent `auth.json`).
     Never skip or work around the codex voice because it looks logged out; the dispatch is
     what starts the login and returns the code (`/deliberation:codex-login` does only the login).
   - **A lone voice that ERRORED on round 1:** a one-voice run has no second reviewer, so
     after its status line (and login message, if any) start over ONCE with a DIFFERENT
     voice from `providers`, by the order of Setup step 4: another GPT voice (not a
     `codex` one when the error is a missing login), otherwise `gemini`. Print
     `Switching to <name>: <first voice> did not answer.`, call `init` again with the same
     `prompt`, frame (`decision`, `bar`, `outOfScope`), `expert`, `cwd`, `files` and `carry`
     and the new `voices`, record the SAME blind
     verdict (you have seen no review), and dispatch. Do NOT start over when
     `workspaceMutated[]` names the errored voice: the files may have changed under your
     blind verdict, so report it and stop. With no different voice to switch to, or when
     the second voice errors too, stay in the loop you have; the engine ends it.
   - Use `or:<alias>` for human labels and canonical IDs in tool arguments. Round
     durations >=1s to whole seconds with minute/hour carry; retain ms below 1s.
   - After the per-voice lines, print a one-line round time footer from the voices' `ms`
     (the fan-out is parallel, so the round wall time ~ the slowest voice):
     ```
     Round time: 52s (slowest: gemini 52s)
     ```
   - Then, when `fileBlind[]` is non-empty, print it on one line. These responding voices
     cannot be shown to have the files: with `files`, they did not get every file under
     review (each opinion's `fileNotes` says why) or their run changed the workspace;
     without `files`, they are the file-blind voices, which saw only the plan text:
     ```
     Did not see the files: grok, or:glm
     ```
     When `workspaceMutated[]` is non-empty, print it on its own line too
     (`Changed the workspace: gemini`). A round with any such voice cannot certify a gate.
   - The reply may also carry `droppedProviders[]`: voices the circuit breaker removed
     after 2 consecutive failed rounds, so they are no longer dispatched (and no longer
     billed). Print them ONCE, on the round they first appear, and never list them among
     the ERRORED voices again:
     ```
     Dropped from the panel: grok (2 failed rounds running)
     ```
   - The reply can also be TERMINAL without an adjudication: `status: "unresolved"` with
     a `stopReason` of `all-providers-circuit-broken` (every voice was dropped),
     `no-providers` (none configured, or none can answer: `unavailableProviders[]` names
     them with the reason), or `budget-exhausted` (the reviewers' time reached
     `consensus.maxWallMs`; your own time between rounds does not count). Report the reason, the `finalReport` and the `spent` totals (as in Final
     output), then STOP - there is no session left to step.

   **Files under review (file-blind voices):** Grok, Gemini on an API key, and the
   OpenRouter, Bedrock, Ollama and LM Studio delegates do not walk the filesystem; Codex and
   Gemini on `agy` do. When the review is
   about files (a document, a diff, the modules a plan touches), pass the artifact and its
   sources as `init` `files`. Every `dispatch_peers` reads them fresh and attaches the same
   text to every file-blind voice; Codex and `agy`-backed Gemini get the path list and read
   the files from disk. A file that cannot be read (missing, outside `cwd`, not UTF-8 text, over
   256 KiB, or over 1 MiB in total) fails that dispatch with `review-file-invalid` before
   any voice is called: report it and stop. For a purely conceptual loop, or context that
   is not a file, keep summarizing it in the `init` `prompt`.

   **A reviewer that cannot read the repo** (Gemini on an API key is the usual one): it
   judges only the plan text and the attached files, and the server tells it so. Before
   `init`, list what the decision depends on and attach all of it: the artifact, the
   sources it cites, and the diff when the review is about a change. After a revision
   that adds material (a fix commit, a new diff, a file the plan now cites), write it to
   a file and pass the WHOLE list again as `files` on `submit_revision`: that list
   replaces the earlier one for the rounds that follow. Files already in the list are
   read fresh at every dispatch, so an edited file needs no new list.
   When the reviewer lacks something, its opinion carries `needs[]`. For each entry,
   either attach it in the next round, or put the fact it asks about into the revised
   plan, or say in your decision on its blocker why the decision does not depend on it.
   Never answer a need by describing a file the reviewer did not get.

   **Reviewing a diff:** write it to a file inside the repo first, for example
   `git diff master...HEAD > .review/pr-$(git rev-parse --short HEAD).diff` (`.review/` is
   gitignored; one file per head, never rewritten during a dispatch), and pass that path.
   Over 256 KiB, split it by path into `.review/pr-<sha>-N.diff` parts that together cover
   the whole diff and pass every part; if it still cannot fit the limits, stop and report
   it. Never stage it under `.git/`: Gemini (agy) treats `.git/` as outside the
   workspace and denies the read in print mode (`errorKind: "permission"`), and an
   advisory Gemini run has no shell, so it cannot run `git diff` itself.

   **Time-sensitive facts:** voices get today's UTC date and a no-denial rule from the
   server, but cannot retrieve anything. When the plan turns on latest or current
   versions, pricing, a roadmap, or whether a model or tool exists, verify it with your
   own tools first and put the facts, with as-of date and source, in the `init` `prompt`.

   **Server auto-attach (if configured):** when `orientation.enabled` is `true` in
   `config.json`, the server also attaches the orientation bundle to file-blind voices on
   `dispatch_peers`, after the files under review (when a voice's size limit is reached,
   orientation is dropped first). When `orientation.enabled` is `false`, `files` and the
   `init` `prompt` are the only ways to give file-blind voices repo context.

5. **Adjudicate (the arbiter role).** Build the issue pool from every RESPONDING voice's
   `criticalIssues` (its blockers) PLUS any critical issue from your own blind verdict.
   `notes[]` are not adjudicated: read them, use what helps, and they appear in the final
   report. For EACH blocker record a decision WITH a one-line reason, and pass the
   blocker's `id` (leave `id` out only for a point of your own):
   - `accept` - it meets the frame's bar: the decision would be wrong or unsafe unless
     this is fixed first. It will be fixed in the revision.
   - `dismiss` - false positive or already handled; reason REQUIRED (this includes walking
     back one of your OWN blind issues - that is a dismiss and needs a reason too).
   - `defer` - real, but it belongs to a later step; reason REQUIRED, and it names that
     step ("before the first prod run").
   - `condition` - closing round only, and only for a blocker with `condition: true`: you
     take the reviewer's condition as part of the outcome. See "Closing round" below.

   **Accept by the bar, not by habit.** A run in which every point is accepted and the
   plan grows each round does not converge: each new paragraph gives the reviewer new
   text to question. A point that is true but does not block the decision is a `defer`
   with the step it belongs to, or a `dismiss` with the reason.
   **Late blockers.** Round 1 of a first run is the round for new blockers, and the
   reviewer is told so. From round 2 on, and in every round of a follow-up run, it is
   asked to raise a new blocker only on what changed since the round (or run) before, or
   with the concrete failure it causes. A new blocker that does neither is a `defer`:
   give "raised late on unchanged material" as the reason and name the follow-up it goes
   to. A late blocker that shows a concrete failure is judged by the bar like any other.
   A voice whose opinion has `firstLook: true` returns its first verdict in this run (it
   errored before, or its login came later) and was asked for every blocker: none of its
   blockers is late, also when no voice answered in round 1 and also in the closing
   round. A follow-up run (one started with `carry`) has no `firstLook`.
   **No silent dismissal**: the engine THROWS if any `dismiss`/`defer` decision lacks a
   `reason`, surfacing as a structured error - so always include one. It also throws on
   an `id` that is not a blocker of this round.
   **File-blind approvals**: when `files` were passed, an APPROVE from a voice with
   `sawFiles: false` is not evidence that those files were read. Weigh it as a review of
   the plan text only. An APPROVE that comes with `needs[]` covers only what that voice
   saw: say so in the result.
   **Repeated-issue default**: if two or more sources raise substantially the same issue,
   `accept` it unless you have a concrete factual reason to dismiss ("out of scope" alone
   is not enough).

   Your adjudicated `verdict` is `APPROVE` only if zero accepted critical issues remain.
   Submit it:
   ```
   mcp__deliberation__consensus-step({
     action: "submit_adjudication",
     sessionId: "[sid]",
     verdict: "APPROVE" | "REQUEST_CHANGES" | "REJECT",
     decisions: [ { id, source, category, description, action: "accept"|"dismiss"|"defer"|"condition", reason } ]
   })
   ```
   - If the response has `converged: true`, the loop is done - go to Final output (use the
     returned `finalReport` + `confidence`, and `conditions[]` when present). The engine
     converges only when every responding peer APPROVED with no blocker left on its
     reply, none REJECTED, zero accepted critical issues remain, every condition of the
     closing round is kept, and your adjudicated verdict is APPROVE - so your APPROVE
     alone never converges.
   - If the response has `status: "unresolved"`, this was the closing round and it did
     not converge - the loop is done. Go to Final output with the returned `finalReport`
     and `openBlockers[]`.
   - Otherwise `status` is `await_revision` - continue. The response carries
     `blockersPerRound` (reviewer blockers in each round so far) and `stalled`.

   **Closing round** (the response that opened the round had `closing: true`): it is the
   last round and no revision follows it, so this adjudication ends the run.
   - The reviewer may APPROVE with conditions: blockers with `condition: true`, each one
     something that must be true before a step it names. Give EVERY one of them the
     action `condition` with its `id` when you accept it as part of the outcome. A
     `dismiss`, a `defer` or a missing decision for a condition leaves the run
     unresolved: you cannot drop a condition and keep the approval.
   - For a blocker that stays open, put your position in `reason`: with `accept`, the
     fix you propose (the report marks it "proposed, not reviewed"); with `dismiss` or
     `defer`, why. The final report shows the reviewer's text and yours side by side.
   - Only the reviewer's own `CONDITION:` lines can be conditions. You cannot turn an
     ordinary blocker into one.

6. **Revise the plan** (never in the closing round). Make the SMALLEST change that
   settles the accepted blockers: fix the sentence or step in question, and add no new
   mechanism, section or detail that no accepted blocker needs. Say what you
   deliberately did not change. Submit, with one line per accepted blocker in `answers`
   (the next round shows it to the reviewer next to that blocker, so it can check its
   own point instead of reviewing from the start):
   ```
   mcp__deliberation__consensus-step({ action: "submit_revision", sessionId: "[sid]", revisedPlan: "[full revised plan]", diffSummary: "[one line of what changed]", answers: [ { id: "R1-1", change: "[the change that answers it]" } ] })
   ```
   Add `files: [...]` (the whole list) when the reviewer cannot read the repo and the
   revision added material it must see, or it asked for some in `needs[]`.
   **A stalled loop.** When the adjudication response had `stalled: true` (from round 3
   on, the round brought no fewer new blockers than round 1 and raised none of the
   earlier ones again), the reviewer is going deeper, not converging. Tell the user in
   one line that the plan is too broad to sign off as text, and add `closing: true` to
   this `submit_revision`: the next round is then the closing round, before the cap.
   - `status` is `await_blind` for the next round - loop back to step 1 with the new
     `round` (and `closing`). Print revised plans only when they change materially.

### Final output

Synthesize from the engine's terminal response (`finalReport`, `confidence`, `evidence`, the round
count, `conditions[]`, `openBlockers[]`, `unmetNeeds[]`, `spent`) plus the adjudication decisions you recorded
across the loop. Never paste raw reviewer text, with one exception: conditions of
approval are given in the reviewer's words, as the engine's report lists them.

`spent` is `{ wallMs, reviewerMs, hostMs, rounds, costUsd, voices[] }`: `wallMs` runs from
`init` to this reply, `reviewerMs` is the time of the fan-outs, and `hostMs` is the rest,
which is yours. `voices[]` has one entry per voice and model (a voice whose answers report two
models has two): `{ source, model, calls, errors, ms, tokens, costUsd, unpriced? }`.
`tokens` is `{ input, cachedInput, output, total }`; inside it a count is `null` unless every
answered call reported it (thinking counts as output), and `tokens` itself is `null` when no
count is left. `unpriced: "no-split"` means the answered calls did not all report input and
output; `tokens` shows what they did report. `costUsd` is `null` unless the config's `pricing` has
the voice's model and every answered call reported input and output. A call that was
retried counts as two calls, the first of them an error. An errored call
reports no tokens, so what it cost is not in the figures: say so when `errors` is not 0.
Format durations like the round time footer, and print the figures as given: do not
estimate a price the server did not return.

`confidence` says how much stands behind the outcome, not how fast the run settled. The
engine sets it from `evidence`, by the first line that applies:
- `none`: the run did not converge.
- `low`: the approval is on conditions, or a reviewer asked in the last round for
  material it did not get, or no approving voice had the material.
- `high`: two or more approving voices had the material under review.
- `medium`: one approving voice had it.

A voice had the material when it got every file under review (or reads the repo itself)
and no voice of that round changed the workspace; without files under review the plan
text is the material, which every voice has unless its own run changed the workspace.
The number of rounds does not change the label. `high` takes a
second approving voice that had the material, so a run with one reviewer is `medium` at
most.

`evidence` is `{ rounds, approvals, withMaterial, materialUnknown, conditions, unmetNeeds,
blockers: { raised, accepted, dismissed, deferred, asCondition, undecided },
blockersPerRound[], blind[] }`. `blockers` counts the reviewers' blockers of this run by
your decision, without points of your own. `blind[]` has one entry per round, `{ round, verdict, accepted }`:
your blind verdict as the engine read it (the one verdict word on the first line of your
text that starts with "Verdict"; `null` when that line names none or several) and the
reviewer blockers you then accepted. `finalReport` prints the evidence; give those
lines as they are. Where your blind verdict was APPROVE in a round in which you then
accepted a reviewer blocker, say so in one line: it is what your own first reading missed.

Keep the `carry` text of the terminal reply as it is: if the material changes and is
reviewed again in this conversation, that run starts from it (Setup step 6).

The run ends in one of three ways. Say which in the first line of your answer:
- **CONVERGED**: both approve.
- **CONVERGED WITH CONDITIONS**: the reviewer approved in the closing round on
  conditions you kept. List every condition with the step it comes before. The
  decision stands only if they are met; confidence is `low`.
- **UNRESOLVED**: the closing round did not converge (or the run was cut short: see
  `stopReason`). The final plan is the last one the reviewer saw. For each open blocker
  give the reviewer's point, your position, and the options the user has (fix it as you
  propose, accept the risk, split the plan, test it in code instead of in text).

```
## /consensus result

**Mode**: arbiter-mediated consensus (external voices vote; Claude adjudicates + synthesizes; engine-driven loop)
**Decision**: [the frame's decision] (blocks: [the bar])
**Outcome**: CONVERGED in N rounds (confidence: high|medium|low) | CONVERGED WITH CONDITIONS (n) in N rounds (confidence: low) | UNRESOLVED after N rounds (confidence: none)
**Evidence**: [the evidence lines of `finalReport`]
**Time**: [spent.wallMs] in all across N rounds: reviewers [spent.reviewerMs], Claude [spent.hostMs] (blind verdicts, adjudication, revisions and any work between the rounds)
**Reviewer cost**: [per entry of spent.voices: `$costUsd (input / output tokens)`, or the counts its `tokens` holds, if any, and the reason from `unpriced`]; total [spent.costUsd, when not null]. Claude's own tokens are not included.
**Final plan**:
[the engine's finalReport plan]

**Conditions of approval** (on CONVERGED WITH CONDITIONS; the reviewer's words):
- {id} {source}: {condition, with the step it comes before}

**Open blockers** (on UNRESOLVED):
- {id} {source}: {the point} | Claude: {position or proposed fix, not reviewed} | Options: {what the user can decide}

**Not seen by the reviewer** (when `unmetNeeds[]` is present: what it asked for in the last round and did not get; its verdict covers only what it saw):
- {source}: {what it asked for}

**Round history** (CB = Claude blind; voice cols use APPR/RC/REJ or ERR; Adj = Claude adjudicated):
| Round | CB   | codex | gemini | grok | <delegates> | Adj  | Changes applied |
| 1     | RC   | RC    | RC     | RC   | RC          | RC   | added rollback step, clarified ownership |
| 2     | APPR | APPR  | APPR   | ERR  | APPR        | APPR | - (converged on responding voices) |

**Dismissed / deferred issues** (every dismiss/defer, with reason - no silent dismissal; includes Claude walking back its own blind issues):
- [R{n}] {source} raised "{issue}" -> dismissed: {one-line reason}
- [R{n}] {source} raised "{issue}" -> deferred to {step}: {one-line reason}

**Notes worth acting on** (the reviewer's non-blocking points you would take; skip the rest):
- {source}: {note}
```

## Stability rules

- **The engine owns the loop** - round counting, the convergence rule, the max-rounds cap
  (`consensus.maxRounds`, default 5, configurable), the ledger of blockers, the closing
  round, and the confidence label all live in `core/consensus-loop.js`. This command never
  re-implements them; it reads `round`/`closing`/`status`/`converged`/`finalReport` from
  each response.
- **A later run continues the earlier one** - a run on a new version of material an
  earlier run reviewed takes that run's `carry` on `init`. Its reviewer checks the earlier
  blockers first and raises a new one only on what changed or on a shown failure.
- **A fresh reader before a diff review** - Setup step 7 has a subagent on your own
  model review the diff first, with the frame and without your verdict. Its findings
  count only once you have reproduced them. It is not a vote and not a round.
- **One decision per run** - the frame from Setup step 5 heads every prompt. The reviewer
  may block on the frame itself, and the final report prints it.
- **The last round closes the run** - the round at the cap (or the round after a
  `submit_revision` with `closing: true`) has no revision step: its adjudication returns
  `converged` or `unresolved`. No plan that nobody reviewed is ever the result.
- **Conditions are the reviewer's** - only a `CONDITION:` line of the closing round can
  take the `condition` action, every one of them must take it for the run to converge,
  and the engine writes them into the report in the reviewer's words.
- **A blocker on an APPROVE blocks** - a reply that approves and still lists a blocker
  counts as REQUEST_CHANGES (`countsAs`), whatever you decide about that blocker.
- **One action per call, state by `sessionId`** - carry the `sessionId` from `init`
  through every later call. The store is in-memory and ephemeral: a `session-expired`
  error means restart from `init`.
- **Blind pre-commitment is visible** - emit the blind verdict in a message BEFORE the
  `record_blind` call. The engine gates the panel reveal on `record_blind`, so peers
  cannot be dispatched until the blind verdict is in.
- **One external voice by default** - Setup step 4 picks it (a GPT model by task
  difficulty, otherwise Gemini) and `init` `voices` fixes it for the whole loop. The
  configured panel runs in full when the user asks for it, or when neither can answer.
- **Claude cannot self-approve into consensus** - the engine requires every responding
  peer to APPROVE (and none to REJECT, and zero accepted critical issues) on top of your
  APPROVE.
- **No silent dismissal** - every `dismiss`/`defer` decision carries a `reason` or the
  engine rejects the adjudication. Repeated cross-source issues are accepted by default.
- **Persona is server-side** - pass the `expert` KEY; the server injects the persona.
  There is no prompt-file Glob and no inlined fallback in this command.
- **`cwd`** - pass `process.cwd()` on `init` AND on `dispatch_peers`; the server reads it
  from the `dispatch_peers` call (where the peers run) to resolve each provider's working
  directory. init's `cwd` is not carried forward to the fan-out.
- **Synthesize, never paste raw** - reviewer output never appears verbatim in the report.
- **Report as you go** - print the round header, the blind line, the panel block (round 1),
  and a per-voice status line each round. Long silences look like a hang.

## Heuristics for Claude's per-issue decisions

Ask one question of every blocker: would the decision in the frame be wrong or unsafe if
this were not fixed first?

- **accept**: yes. Fix it in the revision, with the smallest change that settles it.
- **dismiss**: already addressed, outside the frame, or theoretical (e.g. "what if
  the disk fails mid-write" on a non-critical caching plan). Reason REQUIRED; it appears
  in the final report.
- **defer**: right, but it does not block this decision and belongs to a later step.
  Name the step in the reason. The ledger shows the deferral to the reviewer in the next
  round, so it is not raised again without a new argument.
- **condition** (closing round): the reviewer's own condition, which you accept as part
  of the outcome. Disagree with it? Then `dismiss` it with your reason and let the run
  end unresolved: the user decides.

## Note: Stage 2 blind cross-review

Earlier revisions of this command ran a "Stage 2" anonymized peer cross-review as a
host-side step. It is intentionally NOT part of this engine-driven driver: the core loop
(`consensus-step`) has no Stage 2 model, and keeping it here would re-introduce the prose
reimplementation this rewrite removes. If anonymized cross-review proves valuable, it
should return as an engine feature (a `consensus-step` action), not as command prose.
The pre-review of Setup step 7 is command prose for a different reason: it needs a
session of the host's own model that has not seen this conversation, and only the host
can start one. It happens before `init` and touches none of the loop.
