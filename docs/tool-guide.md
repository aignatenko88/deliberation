# Deliberation tool guide

Host-neutral guidance for any AI coding agent connected to the Deliberation MCP
server (Claude Code, Cursor, Codex, Kiro, Antigravity, Windsurf, Zed, and
others): what the tools do and when to delegate. The per-host skills and Powers
are generated from this file by `scripts/sync-hosts.js`.

## What Deliberation is

A single MCP server that exposes GPT (via the Codex CLI), Gemini (via a Google
AI Studio API key, `GEMINI_API_KEY`; the Antigravity CLI `agy` is an opt-in
fallback), Claude (via Claude Code), Grok (via the xAI API), local models (Ollama, LM Studio), and
OpenRouter models (400+, advisory) as expert subagents. You stay the primary
agent. When a task benefits from a second opinion or cross-model review, call
one of the tools below, read the result, and apply your own judgment. Every tool
here is ADVISORY: this server reads and reasons, it never edits your files.
(Implementation exists only in the Claude Code plugin's standalone Gemini
bridge, which this server does not expose.)

If no provider answers yet, ask the user to run `npx -y @antonbabenko/deliberation-mcp init`
in a terminal: it finds their keys and CLI logins, writes the config, pings each provider and
runs one short demo consensus. It never prints key values.

### Claude reviewer

Claude is off by default. Set `providers.claude.enabled` to `true` in `config.json`
to use your Claude Code login and usage. The file-blind `claude` voice returns
structured reviews and cannot arbitrate. It runs without tools, MCP servers or
session persistence in an empty temporary directory. Check `panel` for the model
and pass the material inline with `files` on `consensus-step` at `init`.

### Gemini credentials

Set `GEMINI_API_KEY` (a Google AI Studio key from https://aistudio.google.com/apikey) in
the server's environment and every Gemini call goes to the
Gemini API, model `providers.gemini.apiModel` (default `gemini-flash-latest`). Without a key,
Gemini falls back to the Antigravity CLI (`agy`); `providers.gemini.transport` (`auto` /
`api` / `agy`) pins the choice; `api` never runs `agy` and also reads `GOOGLE_API_KEY`. Before choosing `agy`, read the Antigravity terms
(https://antigravity.google/terms, section 6): they list "Using third party software, tools,
or services to access the Service (e.g. using OpenClaw with Antigravity OAuth)" as a breach
that "may be grounds for suspension or termination of your Antigravity and/or Gemini CLI
accounts". This server drives `agy` as third-party software.

## Tools

Fan-out and single-provider:

- `ask-all` - send one question to enabled GPT, Claude, Gemini, Grok, local models, and
  configured OpenRouter models in parallel, get every answer back independently
  (no cross-talk).
- `consensus` - run the FULL multi-round convergence loop server-side with a provider
  arbiter (peer fan-out -> adjudicate -> revise, plus a blind pass per round when
  `consensus.blindVote` is on) and get the converged
  verdict in one call. Depth is `consensus.maxRounds` (config, default 5); pass
  `maxRounds` to override. Pass `synthesizeAlways:true` for a SINGLE arbiter synthesis
  pass instead of the loop (best for open questions): it returns a free-text `synthesis`
  (the enum `verdict` and `converged`/`confidence` are null, `rounds` is 1). Set a concrete
  `consensus.arbiter` (a provider or `openrouter:<alias>`) for the server-side pass; in
  `host` mode the tool returns the opinions for YOU to synthesize. An optional blind
  pre-vote (`consensus.blindVote`) is available on the synthesize path.
- `consensus-step` - drive the loop yourself as the arbiter, one action per call:
  `init` (returns a `sessionId` + blind prompt) -> `record_blind` (your pre-commit
  verdict) -> `dispatch_peers` (the server fans out to the panel) ->
  `submit_adjudication` (your verdict + per-issue accept/dismiss/defer, each dismiss
  needs a reason; a ruling may carry `evidence` of your check (in sign-off a dismissal or deferral
  must), `checked <path>:<line>`,
  `ran <command> -> <result>` or `unchecked: <why>` (never on a dismissal), which the reviewer
  sees next round) -> `submit_revision` (your revised plan), looping until a terminal status. State is held server-side by `sessionId` (ephemeral).
  Raw `init` defaults to `mode: "advisory"`. Its terminal notice reads “Advisory run: not a sign-off.”
  Use sign-off only when the user asks for it by name or the run continues an earlier sign-off.
  If you do not know the mode of an earlier review, ask. In an advisory run Codex and `agy`-backed
  Gemini can read the live project folder, including files Git ignores. Sign-off gives them a snapshot.
  To keep files or values from them in an advisory run, review a copy that holds only what the
  decision needs, and mask values so that they keep their format (a valid UUID of the same version,
  a number of the same length), or the placeholder itself becomes a finding.
  After `session-expired` start a new `init` in the same mode with the latest plan and the latest
  `files` and `diff` that run used. An advisory run idle for 2 hours ends unresolved on its next
  call and returns `carry`: pass it as `carry`. After a server restart list its unresolved findings in `prompt`.
  In sign-off change the reviewed files or commit only while the status is `await_revision`.
  At other times either one can end the run.
  For sign-off pass `mode: "signoff"`, `decision`, `bar`
  and `requiredChecks` (a nonempty array of checks to execute, or `unknown: <why>`).
  Include `userRequest`, the user's unedited message asking for the decision (up to
  8,000 characters). Reviewers see it and answer a fixed `challenge` every round.
  Set `decisionClass` to `design`, `infrastructure`, `security`, `data` or `other` (default).
  For infrastructure, security or data, show the owner the decision, bar, exclusions
  and checks before init. Pass `frameConfirmed: true` only if they confirm.
  Confirmation is host-reported. Agreement can converge in any class. Preserve
  `signedOff`, `missing`, the request, last challenge answers and checks still required.
  Use `check:<id>` for commands in `.github/consensus/checks.json`. The first
  matching name in `consensus.policyRemote` or the sole remote supplies
  commands and signers at its HEAD. Only a missing signer file permits
  `consensus.signersFallback` to supply keys. Both settings are config only.
  Show the owner the init `policy` and any `signersPolicy`. After convergence
  call `run_checks`. Show each payload and print its signing `command` for the
  owner. Never sign for them. Repeat `run_checks` with their `signaturePath`
  and `principal` per command. The export links local `node_modules` if present
  and runs with the owner's permissions. Restart on `stale-policy`.
  For each manual entry in `needsAttestation`, call
  `attest_check` with the exact `check` and the user's `evidence`. Print `command`
  for the user to inspect and run in their own terminal. Never run it yourself.
  Repeat `attest_check` with `check`, `signaturePath` and `principal`. Use the
  original loop id throughout. Report the latest `checks` and qualification.
  Changed plans or material require fresh evidence. If `convergedOnEarlierMaterial`
  is true, start a new review of the changed material.
  Print the **Not signed off because** section of the latest `finalReport`
  verbatim, including check details. `notSignedOff` gives the code, what is
  missing, who acts and the next step. Give the user `summaryPath` in your
  final message. A sign-off reply over 50 KB lists in `filed` the content fields it
  moved to private files; read each from `<field>Path` before acting on the reply. The private Markdown file updates after evidence changes.
  Print `scope.command` once after the sign-off init estimate. Ask the user to
  inspect the payload and run the command in their own terminal. Hardware keys
  and passphrase-protected Ed25519 keys both qualify. Never sign for the user
  or ask for their passphrase.
  Never start the signing window for the user. If they run `node scripts/attest.js watch`,
  direct them there for scope, claim and check requests. Still print each command as a fallback.
  After they sign, call `confirm_scope` with the init `sessionId`, their enrolled
  `principal` and `signaturePath` set to `scope.payloadPath` plus `.sig`.
  After convergence, if `unverified-claims` is missing, show the list and repeat
  with `unverifiedAcceptance.command`, its payload path and `accept_unverified`.
  Keep using the original loop id. Report the updated result including Signatures.
  Optional `premises` accepts 10 strings of up to 300 characters each. The engine
  lists them, critical assumptions without matching evidence and failed quotes in
  `unverified`. A nonempty list needs signed acceptance. Any `droppedPaths` prevent sign-off. Blocker
  `impact` flags are for display only. A changed model `identity` creates a new voice.
  Only distinct known identities count toward `consensus.qualifyQuorum` (config only, default 1).
  Sign-off init returns a `lineageId`. The local registry retains open findings for
  this project even with session persistence off or after a restart. Evidence
  updates can return `await_adjudication` if another attempt raised a finding.
  Continue with the original loop id. On `await_fresh`, print
  the progress line and call `dispatch_fresh` with `sessionId` and `cwd`. The server
  sends the final plan, frame, request and material without prior reviews to
  `consensus.freshVoice` or automatically selects Claude, Gemini or Codex, preferring
  a different vendor. An unavailable or failed fresh review leaves `fresh-pass` missing.
  Fresh findings and findings from other attempts can return `await_adjudication`
  even after a closing round. Rule only on entries without an action. Accept or
  dismiss `fresh:<voice>` blockers. The fresh reviewer joins the panel after an
  objection, with up to two extra rounds. After that panel approves, follow
  `await_fresh` again for a history-free review. A second objection ends the run
  unresolved with `fresh-reopened-twice`. Each final panel approver needs a valid
  round-1 frame. Report `missingIndependentFrames` when present. Report the Fresh pass and Lineage sections.
  The default `expert` is `signoff-reviewer`. Unknown keys fail sign-off init.
  Every persona reports `coverage` of correctness, security, data loss, rollback,
  failure modes and operability. A negative `frame.ok` creates a blocker.
  Unknown checks or items no approving reviewer checked cap confidence at low.
  Every selected voice
  must return valid JSON in the deciding round. Record one `VERDICT: APPROVE`,
  `VERDICT: REQUEST_CHANGES` or `VERDICT: REJECT` line followed only by
  `- [category] text` blockers. Rule by id once on each unrated current-round `ledger[]` entry
  including `host`. Give dismissals and deferrals a reason and `evidence` such as
  `checked src/a.js:12` or `ran npm test -> passed`. Only deferrals allow `unchecked: why`.
  Send `riskDecisions: [{id, action: "blocker"|"noted", reason, evidence?}]` for every
  `risks[]` item. Change the plan or files for accepted blockers and resolve open
  `needs[]` on revision via `needsAnswered: [{id, how: "supplied"|"unnecessary", reason}]`.
  Each voice must agree in `settled` to every accepted, dismissed or deferred
  blocker and noted risk on the final plan and material. A disagreement reopens the
  same id. When only acknowledgements are pending, resubmit the same plan.
  Missing votes at closing end the run unresolved with `unacknowledged` ids.
  Optional `diff: {target, head}` generates a virtual `review.diff` from the merge base.
  Sign-off stores unredacted file snapshots in the local Deliberation cache and returns
  final hashes in `material`. Changes during review, a dropped voice or a ledger over
  200,000 characters end the run unresolved. Plan-only confidence is at most low.
  Only the same voice's approval clears its objections, including a rejection
  without bullets. Plan or snapshot changes require new approvals.
  From `consensus.strictFromRound` (default 3, `0` off), a returning structured
  request for changes with only blockers outside correctness and security ends
  sign-off at dispatch as `stopped`. Report `openBlockers` and stop. A closing
  condition or earlier blocker id reference prevents that stop. Advisory runs stop
  once no objection left states its failure as `Input: ... Result: ... Expected: ...`,
  whatever its category. `stopped` is not
  agreement: show the open blockers and let the user decide.
  An advisory run agrees only when the last answer of every reviewer in it approves in
  valid JSON. A failed, refused, cut or free-text reply never clears an objection.
  `init` names free-text reviewers in `textOnly`: they report findings and cannot approve.
  While `config.json` is broken, `init` and every dispatch return `config-invalid` and call no reviewer.
  Rule on your own blind blockers too (`hostFindings`). After an accepted blocker the plan
  or a reviewed file must change (`revision-unchanged`). You may send `submit_adjudication`
  again before revising to change a ruling, or end a review-only run with
  `submit_revision` and `end: true`, which works in any status and keeps the findings open. Do not edit reviewed files
  between your blind verdict and the rulings: `blind-outdated` asks for a new blind
  verdict and `material-changed` ends the run.
  When the user does not want GPT, pass `exclude: ["codex"]`, which covers every
  voice with a GPT model. `opinions[].answer` holds the whole text of a free-text
  reviewer: rule on its points. `files: []` on `submit_revision` clears the file list.
  When a terminal reply starts with `askRating`, or the reply to `rate` holds `askReason`, `askShare`, `askReview` or `askSummary`, do what it says before you
  end your answer: it names the question for the user, its buttons and the `action: "rate"` call that saves
  the answer. Never choose for them. This plugin does not send the rating anywhere.
  `init` calls no provider and returns `estimate`: what the run is likely to take and cost
  on the reviewers' side (`roundMs`, `runMs` and `costUsd` as `{low, high}` ranges, with
  the round limit `rounds` and the budget for the reviewers' time `budgetMs`), from the earlier calls of the
  same voices; the time figures are `null` until every voice has a matching earlier call, the cost
  until a voice with a price has answered with input and output tokens. `dispatch_peers`
  and the reply that ends the run return `spent`: wall time split into reviewer and host
  time, and per voice and model its calls, tokens and price. Claude Code supplies
  the cost in `spent` when it reports a total for every answer. Other prices need the model under
  `pricing` in the config (USD per million tokens) and calls that report input and output
  tokens. Otherwise the entry has no price, and `unpriced` gives the reason.
  Pass your model name as `host` on `init` (up to 40 characters, no control characters,
  default `Claude`). Print `estimateLines` first, word for word, one entry per line.
  After each `record_blind`, `dispatch_peers`, `dispatch_fresh` and `submit_adjudication`, print
  `say` exactly as given: one or two sentences about the current step. On a terminal reply it
  holds the result in one sentence and a few points, so end your answer with it. Without a
  `say`, as in a sign-off, print `progressLines` the same way, one entry per line. `progress` includes
  the step, round, current opinions and decisions, cumulative counts, time spent,
  budget and estimated review time left. The figures exclude your own tokens.
  A loop signs off one decision. Pass it on `init` as `decision` (one yes-or-no question
  tied to the next action), with `bar` (what blocks it) and optionally `outOfScope`; the
  reviewers see this frame in every round and may block on the frame itself. In advisory mode without
  `decision` the engine asks whether the plan is safe and complete enough to start its
  first step. Each reviewer separates blockers (`criticalIssues[]`, each with an `id` such
  as `R2-1`) from `notes[]`, which never block; an APPROVE that still lists a blocker
  carries `countsAs: "REQUEST_CHANGES"` and does not converge. Pass each blocker's `id` in
  your decision, accept only what blocks the decision, `defer` what belongs to a later
  step, and keep a revision to the smallest change; `submit_revision` takes `answers`
  (`[{id, change}]`), which the next round shows next to each blocker.
  Round 1 asks the reviewers for every blocker they can find; from round 2 they are asked
  to raise a new one only on what changed since the previous round, or with the concrete
  failure it causes, and to put other new points under notes. A voice that returns its
  first verdict in a later round is not held to that rule, and its opinion carries
  `firstLook: true`: do not defer its blockers as late.
  Sign-off init without `carry` can return `followUpOf` for the latest matching
  project, decision and files. Show `followUpNotice`. If a match exists and
  the user did not ask for a fresh start, repeat init with `continue: true`
  and use the new session. Set `continue: false` for a fresh start. Without
  a choice, init imports nothing. You can also pass the
  terminal `carry` unchanged on `init`. Advisory accepts text. Sign-off requires an
  authenticated local `carry:<id>` token. Conditions, unresolved blockers, needs
  and risks reopen with their original ids. Include their original providers
  and model identities. Passing a token across projects explicitly shares these
  findings. Reconcile legacy tokens with the original report and local lineage
  before use. The new ids continue after earlier ids.
  Follow-ups apply the late blocker rule immediately without a first look, except
  when `followUpOnChangedMaterial` is true. Then round 1 collects all blockers.
  In both consensus loops, `opinions[].structured` indicates whether the reviewer was
  asked for schema-validated JSON. A reply with `invalidReply: true` counts as a response
  and blocks agreement. Show its message. It does not trip the circuit breaker. Mark
  verdicts with `structured: false` as "(text)". Only the `consensus` tool counts text approvals, which make
  confidence low. The final `evidence.unstructured` counts these approvals.
  The reply that ends a run carries `confidence` and `evidence`. The label follows the
  evidence (which approving voices had the material under review, conditions, material not
  given), not the number of rounds: `high` takes two approving voices that had the material.
  Only when the user asks for a fresh reader, a host that can start a subagent without this
  conversation lets one review the plan or diff before `init`, with the frame and without the
  host's verdict. It runs on the model the host's own command names, otherwise on the host's
  model. The host fixes what it can reproduce, or lists it as open when the change is not the
  host's to edit. Skip it in a follow-up run whose earlier run had one.
  That reader is not a vote and never another vendor's model.
  A voice that cannot read the repo judges only the plan text and the `files` you pass.
  When it lacks material, its opinion carries `needs[]`: attach it by passing the whole
  file list again as `files` on `submit_revision`, or answer it in the revised plan.
  The round at the cap is the CLOSING round (`closing: true` in the response that opens
  it). A reviewer may APPROVE with conditions (blockers with `condition: true`).
  Follow the returned status for the fresh pass and any reopened review.
  Terminal replies list `conditions[]` or `openBlockers[]` as applicable. Give
  every condition the action `condition` with its `id`: a dismissed, deferred or undecided
  condition leaves the run unresolved. When `submit_adjudication` returns `stalled: true` (from
  round 3, a round with at least as many new blockers as the round two before it), stop
  patching: revise to a changed approach and pass `closing: true` on `submit_revision` to make
  the next round the closing round.
  `init` takes an optional `voices` (names from `panel` with `for: "consensus"`): the loop
  uses those for the main panel and caps the quorum floor at their count. A name that
  is not in the panel fails `init` with `voices-unavailable` (it lists `available`).
  `/consensus` uses it to run Claude plus one voice: a GPT model picked by task difficulty,
  otherwise Gemini.
  `dispatch_peers` may report `droppedProviders[]` - peers the circuit breaker removed
  after 2 consecutive failed rounds, so they are no longer dispatched or billed; print
  them once, and stop listing them as errored. It can also return a TERMINAL
  `status: "unresolved"` with `stopReason` `objector-dropped` (a reviewer failed 2 rounds in a
  row and never approved since; offer a new run without it), `quorum-lost`, `all-providers-circuit-broken` (every peer
  dropped), `no-providers`, or `budget-exhausted` (the reviewers' time reached `consensus.maxWallMs`; your own time between rounds does not count) - report the reason and
  the `finalReport`, then stop; there is no session left to step.
  When the review is about files, pass the artifact and its sources on `init` as
  `files: [{ path }]` (up to 20, relative to `cwd`, which is then required; duplicates are
  kept once). Every
  `dispatch_peers` reads them fresh (256 KiB per file, 1 MiB in total, UTF-8 text only) and
  attaches the same text to every file-blind voice (Claude, Grok, OpenRouter, Bedrock, Ollama,
  LM Studio, Gemini on the API key, and any provider that does not declare it reads the
  repo); voices that read the repo get the path list. An
  unreadable file returns `review-file-invalid` and nothing is sent. Each opinion carries
  `sawFiles` (and `fileNotes` for files its bridge could not attach), and the reply lists
  `fileBlind[]`: responding voices that cannot be shown to have the files (undelivered, or
  their read-only run changed the workspace), plus `reviewFiles[]` (the paths this round
  reviewed) and `workspaceMutated[]` (every voice, errored or not, that changed the
  workspace). An APPROVE from a voice with
  `sawFiles: false` is not evidence that the files were read. Keep context that is not a
  file, or a purely conceptual question, in the `init` `prompt`.
- `ask-gpt` / `ask-gemini` / `ask-grok` / `ask-openrouter` - one question to one
  provider for a single-shot second opinion. `ask-gpt` goes to codex; when codex is turned
  off in config or not installed and a Bedrock model record names an OpenAI model, the first
  such record answers instead, and the result's `provider` is `bedrock:<id>`. That voice
  does not read the repo, so pass `files`. When an HTTP provider (Grok, OpenRouter and
  the other model records) could not attach a `files` entry, the result lists it in
  `fileNotes` (`{ id, path, channel, delivered: false, reason }`; a `{dir}` gives one row
  per file, or one row when it matched nothing). These notes never reach the text a consensus
  voice's verdict is parsed from; the standalone OpenRouter and Grok tools add one bounded
  trailing line, `[attachments not delivered: ...]`, to their content text. On `ask-all`,
  `ask-one`, `consensus` and the expert tools, a relative `files` path resolves under `cwd`
  and an absolute path is read where it is (a symlink is refused when its target leaves both
  its own folder and `cwd`), so the HTTP providers get the same files that
  Codex and Gemini read from disk. `ask-all` also lists each voice that answered without some
  of its files in a top-level `warnings[]`. `consensus-step` `init` files are unchanged:
  they must stay inside `cwd` and are read once by the server.
- `panel` - return the exact provider names `ask-all` would dispatch for the current
  config + expert (enabled, healthy built-ins + eligible OpenRouter aliases, fanout cap
  applied), WITHOUT calling them. `unavailable[]` names enabled built-ins, and model records
  whose provider fails its health check (a Bedrock record with no key or no AWS credentials), that cannot answer
  right now (CLI not on PATH, no credential) with the reason - they are skipped by every
  fan-out, so report them once rather than treating them as errors. `needsLogin[]` names
  panel members that have no login yet but stay on the panel (codex on a fresh machine):
  run `codex-login` and let the user approve BEFORE dispatching, so GPT answers from the first
  call. `models{}` maps each name to the model it runs (`null` when only the CLI knows it),
  so a host can pick voices by model. Pass `for: "consensus"` for the consensus panel. No provider calls and never starts
  a login; the only write is one local dashboard journal line, and only when that journal is on.
  When the local dashboard journal is on (`dashboard.enabled`), it also returns a `runId`
  (the ask-all panel only): pass it to every `ask-one` of that fan-out so the dashboard
  draws them as one run. Optional `prompt` is recorded on that run, never sent to a provider.
- `codex-login` - start (or join) the ChatGPT device login for GPT and return its link and
  one-time code, without asking GPT anything. Show the returned `message` to the user as-is;
  GPT answers once they approve. Call it before a fan-out when `panel.needsLogin` contains
  `codex`, then ask the user to approve and call it again to confirm `authenticated`. Never
  skip a GPT call because GPT looks logged out: with no login, `ask-gpt` / `ask-one codex`
  start the same login and return the same code.
- `ask-one { provider, prompt }` - one question to ONE provider named by `panel`
  (e.g. `codex`, `codex:<id>`, `bedrock:<id>`, `grok`, `openrouter:<alias>`). The progress pattern: call `panel`, then
  issue one `ask-one` per name **in a single turn** so they run concurrently and each
  result lands independently as it finishes - visible per-provider progress with parallel
  wall-time, instead of the one opaque `ask-all` call. (The single-call `ask-all` still
  works; `ask-one` is the progressive alternative.)
  Pass the returned `fanoutId` to every `ask-one` in that group. It exists even
  with logging disabled, pins panel/settings, rejects duplicates and expires.
  The longest pinned peer limit supplies a shared deadline; each request still
  obeys its own host ceiling. Group expiry/shutdown cancels outstanding members.
  Optional `runId` (from `panel`, also accepted by the `ask-*` tools) joins the call to
  that dashboard run; an id this server's `panel` did not open is ignored.
- `analyze` - read-only run analytics. Reads the opt-in debug log (per-model p50/p95/max
  latency over SUCCESSFUL calls, mean tokens, cached share of prompt tokens, error rate,
  reasoning effort) and the session
  store (verdict agreement rate) and the run journals (`contribution`: accepted blockers per
  `/consensus` run, per model), then returns advisory tuning suggestions (disable a
  slow/redundant model in `ask-all`, lower an OpenRouter model's reasoning, adjust
  `maxFanout`), plus OpenRouter compare links. Two lenses reported side by side - timing and
  agreement are NOT joined. `configuredOnly` (default true) hides models missing from the
  current config so a retired model cannot drive the numbers; `since` (`24h`, `7d`, ...)
  windows both lenses. Needs `debug.enabled` for the timing lens. Writes nothing.
- `doctor` - read-only health check, the same one the Claude Code doctor command runs. Returns
  `{ findings[], summary, paths, signoff[] }`. Pass the project `cwd` or the server
  uses its working directory. Show the separate `signoff` checks for local policy,
  allowed signers, check ids, signing key protection and main and fresh reviewers.
  No fetching or prompting occurs. Each finding has `check`, `status`
  (`ok`/`warn`/`fail`/`info`), `message` and an optional `fix`. It covers config validity
  (including unknown top-level keys the schema rejects), provider CLIs and keys (codex with
  its credential source, agy, `XAI_API_KEY`, the OpenRouter key, local provider records), the
  `sessions.persist` / `debug.enabled` flags, the host tool-call cap, the session store, and a
  warning when Gemini runs through the Antigravity CLI (its terms list third-party OAuth
  access as grounds for account suspension; a Gemini API key avoids that). Pass
  `shellSessionsDir` (the dir your shell resolves) to get a path-drift finding. Stat and env
  probes plus `codex --version` and `codex exec --help` check CLI and schema support.
  The tool makes no provider API calls, starts no login and writes nothing. Call
  it first when a provider is missing from `panel` or `analyze` comes back empty.
- `ping-models` - one short real call ("reply pong") to every model in `ask-all` or
  `consensus`: the enabled built-ins and every model record with `askAll` or `consensus` on,
  ignoring `routing.maxFanout` and `experts`. Each call uses the model's configured model,
  effort, timeout and `maxTokens` and skips the cache, so it shows a dead key, missing model
  access, a wrong model ID, a too-small `maxTokens` or a too-short timeout. Returns
  `{ results[], unavailable[], summary }`; each result has `name`, `context`, `model`, `reasoningEffort`,
  `timeoutMs`, `maxTokens`, `ms`, `ok`, `errorKind`/`message` on failure, `deadlineMs` and
  `deadlineSource` (the deadline the call ran under and what set it: `own`, `host`, `outer` or
  `shared`), `tokensIn` /
  `tokensOut`, `called` (whether a request was sent) and `reply`/`pong` on success. A CLI with no login is listed as unavailable and
  never logged in. A queued model is not called once the tool call is cancelled or the host
  cap is spent (`errorKind` `cancelled` / `skipped`). Providers run in parallel, models on one provider one at a time. Billed: one
  call per model, plus one retry on a transient error.

Every result carries `provider`, `model`, `text`, `ms` (wall time), and the effective
`reasoningEffort` (real value for HTTP providers; `null` for the Codex CLI and Gemini on
`agy`). Claude and HTTP providers also include token `usage`;
the Codex CLI reports a total only.

Expert personas (pass as the tool, or via the `expert` argument on the fan-out
tools to apply one persona to every delegate):

- `architect` - system design, tradeoffs, complex decisions.
- `plan-reviewer` - check a plan is executable before work starts.
- `scope-analyst` - catch ambiguities and hidden requirements before planning.
- `code-reviewer` - bugs, security holes, maintainability on a diff or file.
- `security-analyst` - threat modeling and vulnerability assessment.
- `researcher` - external libraries, APIs, and best practices, with evidence.
- `debugger` - ranked root-cause hypotheses and the smallest safe fix.
- `writing-editor` - line edits and a rewrite of prose that keep every fact and the author's voice. Use it when writing, reviewing, or updating text someone publishes under their name, including a draft you just wrote for them; pass a voice file or writing samples as evidence. Also use it for landing page, product website, or launch copy, including the headline and lede, even when some strings are pinned: it keeps locked strings verbatim and reports any that fail its reader test under Author decisions instead of skipping them. Pass the audience (who reads it, what they already know) and a source of truth (README, spec) when you have them.

Session tools (only useful when `sessions.persist` is enabled in config; they report
"persistence disabled" otherwise). When on, `consensus`, the host-driven `consensus-step`
loop (on a terminal converged/stopped/unresolved transition), and `ask-all` return a `sessionId`.
Records include the question, verdict, issue summaries and any sign-off plan. Set
`sessions.captureText: true` to also persist each provider's response body (secret-scrubbed
plus a best-effort PII pass). The metrics-only debug log never stores body text either way:

- `session-get { sessionId }` - fetch a recorded run (opinions, verdict, annotations).
  Advisory runs include `finalPlan`. Sign-off includes `finalPlan`, `planVersion` and `finalPlanHash` alongside `question`.
- `session-revisit { sessionId }` - re-run the recorded question with the current
  providers/config and save a linked child record. A `consensus` record replays its
  mode (the loop, or a synthesize pass). A `consensus-step` record keeps its files under
  review as `reviewFiles` metadata; a revisit does not attach them again.
- `session-annotate { sessionId, note }` - append a note to a run's audit trail.

There is no list tool: get the `sessionId` from the original run's result, or browse the store dir
(`~/.cache/deliberation/sessions/`). See TECHNICAL.md "Session persistence" for a worked example.

Every fan-out, single-provider, and expert tool takes a `prompt`. Give it full context: the goal, the relevant code
or paths, and any prior attempts. The experts do not share your session, so a
self-contained prompt gets a better answer.

### Tool surface

The config key `surface` (or `DELIBERATION_SURFACE` in the server's environment; the config
key wins) decides which tools the server lists. `all`, the default, lists everything above.
`consensus` lists only `consensus`, `consensus-step`, `panel`, `codex-login`, `analyze`,
`doctor`, `ping-models` and the session tools; a call to any other tool returns an error that names the
setting. When a tool this guide describes is not in your tool list, the surface is
`consensus`: use `consensus` or `consensus-step` and do not look for the others.

## Performance + debugging (optional)

These apply to every MCP host, not just Claude Code:

- **Per-provider progress** - prefer `panel` + parallel `ask-one` (above) when you want
  to watch each model finish instead of waiting on one opaque `ask-all` call.
- **Orientation auto-attach** - on by default (`"orientation": { "enabled": true }` in
  `config.json`): the server automatically attaches a small repo bundle (AGENTS.md or CLAUDE.md,
  manifests, and README.md, up to `maxFiles` files, default 6, within a `maxBytes`
  content budget, default 16000 bytes, about 4K tokens; a file that does not fit is
  cut and marked as truncated) to file-blind
  providers (Claude, Grok, OpenRouter, Bedrock, Ollama, LM Studio and Gemini on an API key) when they carry no files of their own.
  This gives them the same repo grounding that Codex and Gemini on `agy` get by walking the
  filesystem. Set `enabled` to
  `false` to opt out when the repo root holds files you do not want sent to those providers.
  This setting does not cover files passed to `consensus-step` `init`: those go to every
  file-blind voice each round whatever it is. With orientation on, the bundle follows them.
- **Timeouts** - each provider ships its own ceiling (codex 600s, gemini 300s, grok 180s,
  OpenRouter 180s). Raise them all with `"providers": { "defaults": { "timeout": 600000 } }`;
  override one with `providers.<name>.timeout` (`providers.openrouter.defaults.timeout` for
  OpenRouter), and a pinned model's `models.<id>.timeout` beats both. Read at server start,
  so a change needs a restart. A result that errors with `errorKind: "timeout"` at almost
  exactly the ceiling hit the limit rather than the model stalling. If the host itself caps
  tool calls (`MCP_TOOL_TIMEOUT`; Claude Code on the web sets 60000), every ceiling is clamped
  5s under it and the timeout message names the cap. Hosts that take a per-server `timeout`
  in the MCP server entry (Claude Code does, ahead of `MCP_TOOL_TIMEOUT`) get it from the
  server config - the Claude Code plugin manifest declares 1800000 and mirrors it into the
  server env so the clamp follows the real cap; on other hosts raise the cap where the host
  is launched, not in `config.json`.
- **Long replies** on the OpenAI-compatible bridge use direct HTTP(S) when the
  effective timeout exceeds 290 seconds. The deadline applies even if headers
  or the next chunk take over 300 seconds, with streaming on or off.
  The Gemini API and OpenRouter stream partial replies and usage by default.
  Set `providers.gemini.stream` or `providers.openrouter.stream` to `false` to opt out.
  Bedrock, Ollama and LM Studio default to `false`. Enable `providers.<name>.stream`
  only with support for `stream_options.include_usage`. A model's `models.<id>.stream`
  overrides the provider. Tools still return one answer.
- **OpenRouter with only a key** - with `OPENROUTER_API_KEY` set and no OpenRouter record in
  `models` (or no config file), a built-in panel of `z-ai/glm-5.3-flashx` (default for a
  bare `ask-openrouter`), `openai/gpt-6.1-sol` and `google/gemini-3.8-flash` takes part in
  `ask-all` and `consensus`; `openrouter-list` marks those records `builtin: true`. Any
  OpenRouter record in `models` replaces the panel; `providers.openrouter.enabled: false`
  turns it off.
- **Disabled providers** - `providers.<name>.enabled: false` turns a provider off for every
  tool. Fan-out tools leave it out; `ask-gpt` / `ask-gemini` / `ask-grok` / `ask-openrouter`,
  `ask-one` and the standalone bridges return `errorKind: "disabled"` (not retried) without
  calling it, and the message names the key and config file that turn it back on. Read per call.
  `ask-gpt` with codex off is the one exception: a Bedrock record that names an OpenAI model
  answers it.
  `openrouter-list` still answers (it reads the config and calls nothing).
- **Model records** - `providers.openrouter.defaults` (preset, reasoning efforts, temperature)
  and a caller's `preset` apply to `provider: "openrouter"` records only. Bedrock records fall
  back to `providers.bedrock.defaults` (efforts, temperature, `maxTokens`, `timeout`) for any
  field they do not set; Ollama and LM Studio records use their own fields. A record's `maxTokens` sets the output limit
  (`max_completion_tokens` on Bedrock, `max_tokens` elsewhere); AWS documents at least 8192
  for Amazon Ergo-1.0. An empty completion from any OpenAI-compatible provider
  fails with `errorKind: "parse"` and names `finish_reason`, or with `errorKind: "truncated"`
  when the output limit ran out. A record whose provider is
  unhealthy (Bedrock with no key) is listed in `panel.unavailable` and takes no
  `routing.maxFanout` slot; a keyless proxy behind `providers.openrouter.apiBase` counts as
  healthy without `OPENROUTER_API_KEY`.
- **OpenRouter presets** - set presets by ID via `providers.openrouter.preset`, `providers.openrouter.defaults.preset`, or `models.<id>.preset` (or pass `preset` directly) to apply upstream provider routing rules (such as price-based sorting to save cost, or automatic fallback routing) and parameter defaults.
- **Retries** - a failed call is retried once, and only for `network`, `rate-limit` (waiting
  for the upstream's `Retry-After`), and `empty` (a provider that exited clean but returned a
  stub instead of an answer). `timeout` and auth/config errors are not retried.
  An advisory `consensus-step` round never retries: the failure counts as an objection and the next round asks again.
- **Debug log** - set `"debug": { "enabled": true }` in `config.json` to append one JSON
  line per provider call and per consensus round to `<XDG cache>/deliberation/debug.jsonl`
  (override with `DELIBERATION_DEBUG_LOG`). It records latency, reasoning effort, HTTP
  token usage, and voting/approval outcomes - never prompts, responses, or issue text.
  OFF by default.
- **Problems log** - set `"debug": { "problems": { "enabled": true } }` to append one JSON
  line per attachment a voice did not receive (path and reason) and per failed provider
  call (`errorKind`, `errorCode`; no error text, which can echo the prompt) to
  `<XDG cache>/deliberation/problems.jsonl` (override with `debug.problems.path` or
  `DELIBERATION_PROBLEMS_LOG`). It works without `debug.enabled`, so you can watch it, for
  example with `tail -f`, for failures a session did not show. It never records prompts or
  answers, but it does record file paths. OFF by default. The standalone
  bridge tools (`openrouter`, `grok`, `gemini`) do not write it.
- **Dashboard** - set `"dashboard": { "enabled": true }` in `config.json` to journal every
  run to `<XDG cache>/deliberation/runs/` (override with `DELIBERATION_RUNS`), then run
  `deliberation-mcp dashboard` (or `node server/mcp/index.js dashboard` from a checkout) and
  open the printed `http://127.0.0.1:<port>/?t=<token>` URL. It is a read-only browser view
  of live and past runs as state graphs, with config, provider health, stats, and an Analyzer
  (drop candidates, per-project health, request size vs timeouts; every run records its
  calling project from the tool's `cwd`, grouped by git remote `org/repo` with each checkout
  as a workspace). `deliberation-mcp dashboard --stop` stops it. Loopback
  only, token-protected; `dashboard.capture` is `metadata` (default) or `content` (prompts
  and responses, secret-scrubbed), and PII is redacted in the browser unless
  `dashboard.showPII`. Needs a browser on the same machine. OFF by default.
- **Live progress notifications** - the server declares the MCP `logging` capability and
  emits `notifications/message` per provider as it settles during a fan-out. Hosts that
  render server log notifications mid-call show this automatically (Claude Code does not -
  hence the `panel` + `ask-one` pattern there).

## When to delegate

Delegate only when the user asks for it in the current session: they run a
Deliberation command, name a model or provider, or ask for a second opinion or
consensus. Do not call these tools on your own because a task looks like it would
benefit. Once the user has asked, typical uses are:

- Reviewing a plan or an architecture decision before you commit to it.
- A security review of auth, untrusted input, or a new endpoint.
- A second opinion on a question, or on a fix that has failed twice.
- Cross-model consensus on a high-stakes or contested call.

Without an ask from the user, do the work yourself.

**Time-sensitive questions.** Every delegate prompt already carries today's UTC
date and a rule not to call an unrecognized model, tool, or version
non-existent. Delegates still cannot look anything up (Grok and OpenRouter have
no tools). When the question turns on latest or current versions, pricing, a
roadmap, or whether a model or tool exists, verify it first with whatever
retrieval this host has, and put the facts in the delegation prompt with their
as-of date and source.

## Config history and human display

Runs pin a sanitized effective config snapshot and full SHA-256 `configId`, plus
runtime/activation IDs. Config history persists only when debug, sessions or
dashboard telemetry is enabled. Dashboard manifests require journaling; they
report observed runtimes, not a complete inventory. Recently observed heartbeats
are not process-liveness proof. Restart-only edits appear as pending settings.

Use `analyze {groupBy:"config", since:"24h"}` for historical config groups; narrow
with full `configId` or `unknown`, and optionally `activationId`. Stats uses the
same intersecting filters, selecting whole runs by start time. Missing CLI usage
is unknown, not zero; cached results are reuse, not fresh samples or token spend.
Recommendations are advisory and scoped to config/workload/settings cohorts.

For human reports render `openrouter:<alias>` as `or:<alias>`, retaining canonical
IDs in tool arguments and stored data. Round durations >=1s to whole seconds
with minute/hour carry; keep milliseconds below 1s. Show effective Ask effort and
Consensus effort separately; CLI-inherited values remain unknown.

`routing.timeoutPolicy` defaults to `longest-peer` for parallel peer dispatch,
intentionally extending shorter configured caps up to the longest selected cap.
Set `per-provider` to retain individual limits. Host and consensus budgets always
win; retries consume the same absolute deadline. Single calls and sequential
arbiter phases retain their own limits.

## Updating

If you run the standalone server via `npx -y @antonbabenko/deliberation-mcp`,
each fresh resolve picks up the latest published version. `npx` caches resolved
packages, so if you keep getting an old build, clear the cached copy (steps below)
or pin/refresh the version in your host's MCP config.
(The Claude Code plugin manifest is a separate mechanism and does not affect
non-Claude hosts.)

The npm package ships the server only, not the repository's `scripts/` folder.
After an update:

```bash
# stop the dashboard; prints "no running dashboard" if none runs
npx -y @antonbabenko/deliberation-mcp dashboard --stop
# drop the cached old build of this package (macOS, Linux)
find ~/.npm/_npx -type d -path '*/@antonbabenko/deliberation-mcp' -prune -exec rm -rf {} +
```

On Windows, `dashboard --stop` is not supported: close the dashboard process first, then
delete the `@antonbabenko\deliberation-mcp` folders under `%LocalAppData%\npm-cache\_npx`.

Then restart the Deliberation MCP server in your host, or restart the host. The
`reload-mcp` skill or command (Codex, Antigravity, OpenCode) gives the same steps.
In a clone of the Deliberation repository, `bash scripts/commands/reload-mcp.sh` clears the cached package, restarts the dashboard
and audits the running Deliberation processes.

If you use the dashboard, start it again on the new version with
`npx -y @antonbabenko/deliberation-mcp dashboard`.
