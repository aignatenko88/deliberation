#!/usr/bin/env node
"use strict";
/** Minimal stdio JSON-RPC MCP server over deliberation-core. Zero deps. */
/** @typedef {import("../../core/types.js").Provider} Provider */
/** @typedef {import("../../core/types.js").DelegationRequest} DelegationRequest */

const { StringDecoder } = require("node:string_decoder");
const { makeRegistry, pinAlias } = require("../../core/registry.js");
const { bedrockGptRecord } = require("../../core/bedrock-panel.js");
const { providerEnabled, disabledMessage } = require("../../core/provider.js");
const { askAll, askOne, consensus, runToConvergence, peerOpinion, journalVerdict } = require("../../core/orchestrate.js");
const { orientationFilesFor } = require("../../core/orientation.js");
const reviewMaterial = require("../../core/review-material.js");
const { dataBlock, deliveryOf } = require("../../core/review-data.js");
const signoff = require("../../core/signoff.js");
const lineage = require("../../core/lineage.js");
const fs = require("node:fs");
const path = require("node:path");
const { resolveSignoffDir } = require("../../core/paths.js");
const signing = require("../../core/signing.js");
const checks = require("../../core/checks.js");
const { digest } = require("../../core/attest.js");
const { qualify } = require("../../core/qualify.js");
const { readCarry, openCarried } = require("../../core/carry.js");
const { SignoffError, ADVISORY_NOTICE } = signoff;
const reviewFiles = require("../../core/review-files.js");
const { resolveRunProject } = require("../../core/project.js");
const { PROMPTS } = require("../../core/prompts/index.js");
const analyzeCore = require("../../core/analyze.js");
const { fitToHostBudget } = require("../../core/host-budget.js");
const runCost = require("../../core/run-cost.js");
const { describe } = require("../../core/say.js");
const { lookFile, lookOf } = require("../../core/look.js");
const { createJournal, NULL_JOURNAL, isSafeId } = require("../../core/journal.js");
const { resolveSurface, isToolVisible, hiddenToolMessage } = require("../../core/surface.js");

const KEEP_FILES = "Until then do not change the reviewed files or commit: either ends the run.";

// MCP tool annotations. readOnlyHint reflects each tool's PRIMARY CONTRACT, not
// whether some opt-in mode can ever write: ask-all/consensus stay read-only (their
// job is advisory) even though they persist a session record when the opt-in
// sessions.persist is ON (default OFF, disclosed in each description) - a strict
// "can ever write" rule would also have to flag ask-one and every expert tool
// (identical opt-in debug telemetry). openWorldHint:true marks tools that reach
// external LLM providers (network, cost, rate limits). destructiveHint:false is
// explicit on all four: it documents additive-only intent and avoids any
// client/Glama misinterpretation (annotations postdate this server's 2024-11-05
// protocol, so no single default is authoritative).
const LOCAL_RO = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };  // local read-only: panel, analyze, session-get
/** consensus-step estimate: how much of the debug log's tail is read for earlier calls (bytes). */
const ESTIMATE_LOG_BYTES = 512 * 1024;
/** analyze: default debug-log tail (bytes). */
const DEFAULT_LOG_BYTES = 1024 * 1024;
/** analyze: hard ceiling on the debug-log read (bytes), including an explicit limitBytes. */
const MAX_LOG_BYTES = 32 * 1024 * 1024;
/** analyze: hard ceiling on session records PARSED (not scanned - listSessions must stat
 * everything before it can sort newest-first, so bounding the scan would lose recency). */
const MAX_SESSION_RECORDS = 500;
const EXT_RO = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };     // advisory + external LLMs: ask-*, experts, ask-one, ask-all, consensus
const LOCAL_RW = { readOnlyHint: false, destructiveHint: false, openWorldHint: false }; // local additive write: session-annotate
const EXT_RW = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };    // writes state + calls providers: consensus-step, session-revisit
/** @type {Record<string, string>} */
const ASK_PROVIDER = { "ask-gpt": "codex", "ask-gemini": "gemini", "ask-grok": "grok", "ask-openrouter": "openrouter" };
/** Per-provider auth note for the ask-* tool descriptions. @type {Record<string, string>} */
const ASK_AUTH = { codex: "via the Codex CLI", gemini: "via the Gemini CLI", grok: "needs XAI_API_KEY", openrouter: "needs the OpenRouter API key env" };
const EXPERTS = ["architect", "plan-reviewer", "scope-analyst", "code-reviewer", "security-analyst", "researcher", "debugger", "writing-editor"];
/** Appended to every expert tool description: external dispatch + return shape (keeps EXPERT_DESCRIPTIONS focused on purpose/usage). */
const EXPERT_SUFFIX = " Fans out to the configured provider panel with this persona (advisory; each provider needs its key/CLI, rate limits apply) and returns a text-wrapped JSON envelope { results[] }.";

/**
 * One-line guidance per expert, surfaced in tools/list. Non-Claude hosts read
 * these descriptions to pick a tool, so each states the persona + when to use it.
 * @type {Record<string, string>}
 */
const EXPERT_DESCRIPTIONS = {
  "architect": "Software architect for system design, tradeoff analysis, and complex decisions. Use for architecture, API/schema design, multi-service interactions, or when a fix has failed twice and needs a fresh perspective.",
  "plan-reviewer": "Work-plan reviewer that verifies a plan is executable before anyone builds. Use to validate an implementation plan for clarity, completeness, and gaps before starting significant work.",
  "scope-analyst": "Pre-planning consultant that catches ambiguities, hidden requirements, and pitfalls before planning begins. Use when a request is vague or could be interpreted multiple ways.",
  "code-reviewer": "Senior engineer doing code review for bugs, security holes, and maintainability - not style nitpicks. Use to review a diff or file before merging.",
  "security-analyst": "Security engineer for threat modeling and vulnerability assessment. Use for auth/authorization changes, untrusted input handling, new endpoints, or a focused security audit.",
  "researcher": "Research specialist for external libraries, frameworks, APIs, and open-source code. Use for 'how do I use X', best-practice, or 'why does this dependency behave this way' questions, with evidence and honest unverified flags.",
  "debugger": "Debugging specialist that produces ranked root-cause hypotheses and the smallest safe fix from a bug report, logs, and code - or says honestly that the evidence shows no bug. Use for crashes, failing tests, or wrong output.",
  "writing-editor": "Line editor for prose - posts, articles, promo copy, landing pages, READMEs. Checks that the opening tells its reader what it is and who it is for, flags machine-sounding patterns and returns line edits plus a rewritten text that keeps every fact, claim, and the author's voice; asks for missing specifics instead of inventing them. Use for any draft that reads generic or machine-written, and for landing or launch copy even when strings are pinned.",
};

/**
 * Shared schema-property descriptions, kept consistent across every tool's input
 * schema. They state role / valid values only - never promising validation the
 * handler does not perform.
 */
const PROP_DESC = {
  prompt: "The question or task for the provider(s)/expert.",
  expert: "Optional persona: architect, plan-reviewer, scope-analyst, code-reviewer, security-analyst, researcher, debugger, or writing-editor. On a named expert tool the tool's own persona wins and this is ignored.",
  developerInstructions: "Optional system/developer instructions injected verbatim; overrides the built-in persona for `expert`.",
  cwd: "Working directory the provider runs in (used to resolve relative file refs). Defaults to the server process directory.",
  reasoningEffort: "Reasoning depth where the provider supports it (Grok, OpenRouter): low, medium, high, or none. CLI providers (Codex, Gemini) ignore it.",
  preset: "OpenRouter preset id or slug (e.g. 'cheapest-first') to route request or override parameters.",
  runId: "Optional run id from `panel`; groups parallel calls into one dashboard run. An id this server's `panel` did not open is ignored.",
};

/** The shared `files[]` array schema (identical across ask-*, ask-one, consensus). */
function fileItems() {
  return {
    type: "array",
    description: "Optional attachments for providers that read files (Grok/OpenRouter; inlined as context for Codex/Gemini). Each item is EXACTLY ONE of path/dir/file_id/file_url.",
    items: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to a single file to attach (resolved against cwd)." },
        dir: { type: "string", description: "Directory to attach; expanded recursively by providers that support it." },
        file_id: { type: "string", description: "Id of a file already uploaded to the provider (e.g. Grok Files API)." },
        file_url: { type: "string", description: "Public URL for the provider to fetch." },
        mode: { type: "string", enum: ["auto", "inline", "upload"], description: "Delivery: auto (size-based), inline (embed as text), or upload (provider Files API)." },
        headBytes: { type: "integer", minimum: 1, description: "Path entries only: send only the first N bytes, cut at a line break and marked as truncated (inline; not with mode upload)." },
      },
    },
  };
}

/** Schema for `panel` (discover the active provider set without dispatching). */
function panelInputSchema() {
  return {
    type: "object",
    properties: {
      expert: { type: "string", description: "Optional persona to preview the panel for; affects which providers/aliases are eligible." },
      for: { type: "string", enum: ["ask-all", "consensus"], description: "Which panel to echo: `ask-all` (default, fanout cap applied) or `consensus` (uncapped consensus delegates)." },
      cwd: { type: "string", description: PROP_DESC.cwd },
      prompt: { type: "string", description: "Optional: the question about to be fanned out. Recorded on the dashboard run only (when the dashboard journal is on); panel never sends it to a provider." },
    },
  };
}

/** Schema for `analyze` (read-only run analytics over the debug log + sessions). */
function analyzeInputSchema() {
  return {
    type: "object",
    properties: {
      configId:{type:'string',description:'Full recorded config ID, or unknown for legacy.'},
      activationId:{type:'string',description:'Optional activation UUID.'},
      groupBy:{type:'string',enum:['config'],description:'Historical config groups ignore current-model filtering.'},
      sessions: { type: "integer", description: "How many recent session records to read for the agreement lens. Default -1 (no caller cap), still bounded to 500 parsed records; truncation is reported in meta.truncated.sessions." },
      limitBytes: { type: "integer", description: "Tail size of the debug log to read, in bytes (default 1048576, or 33554432 when `since` is set). Clamped to 33554432." },
      since: { type: "string", description: "Only analyze runs newer than this window, e.g. \"30m\", \"24h\", \"7d\", or a bare number of seconds. Gates BOTH lenses so timing and agreement cover the same period. Omit for all time. Max 10 years; an invalid or out-of-range value is an error, never a silent fallback." },
      configuredOnly: { type: "boolean", description: "Report only models present in the current config (default true). Excluded rows and the reason each was dropped are listed in meta.excluded. Set false to include retired/unconfigured models." },
    },
  };
}

/** Schema for `ask-one` (single named provider from the active panel). */
function askOneInputSchema() {
  return {
    type: "object",
    required: ["provider", "prompt"],
    properties: {
      fanoutId:{type:"string",description:"Ephemeral group ID from panel. Rejects invalid, duplicate or expired joins."},
      provider: { type: "string", description: 'A name from `panel` (e.g. "codex", "codex:<alias>", "gemini", "grok", "openrouter:<alias>").' },
      prompt: { type: "string", description: PROP_DESC.prompt },
      expert: { type: "string", description: PROP_DESC.expert },
      developerInstructions: { type: "string", description: PROP_DESC.developerInstructions },
      cwd: { type: "string", description: PROP_DESC.cwd },
      reasoningEffort: { type: "string", enum: ["low", "medium", "high", "none"], description: PROP_DESC.reasoningEffort },
      preset: { type: "string", description: PROP_DESC.preset },
      files: fileItems(),
      runId: { type: "string", description: PROP_DESC.runId },
    },
  };
}

/** Schema for the single-provider `ask-*` tools: the shared fields plus the panel `runId`. */
function askInputSchema() {
  const s = inputSchema();
  return { ...s, properties: { ...s.properties, runId: { type: "string", description: PROP_DESC.runId } } };
}

function inputSchema() {
  return {
    type: "object",
    required: ["prompt"],
    properties: {
      prompt: { type: "string", description: PROP_DESC.prompt },
      expert: { type: "string", description: PROP_DESC.expert },
      developerInstructions: { type: "string", description: PROP_DESC.developerInstructions },
      cwd: { type: "string", description: PROP_DESC.cwd },
      reasoningEffort: { type: "string", enum: ["low", "medium", "high", "none"], description: PROP_DESC.reasoningEffort },
      preset: { type: "string", description: PROP_DESC.preset },
      files: fileItems(),
    },
  };
}

// The unified consensus tool: the fan-out fields plus the loop knobs. maxRounds
// overrides the config default; synthesizeAlways switches to a single synthesis pass.
function consensusInputSchema() {
  return {
    type: "object",
    required: ["prompt"],
    properties: {
      prompt: { type: "string", description: PROP_DESC.prompt },
      expert: { type: "string", description: PROP_DESC.expert },
      developerInstructions: { type: "string", description: PROP_DESC.developerInstructions },
      reasoningEffort: { type: "string", enum: ["low", "medium", "high", "none"], description: PROP_DESC.reasoningEffort },
      preset: { type: "string", description: PROP_DESC.preset },
      maxRounds: { type: "integer", minimum: 1, maximum: 50, description: "Override consensus.maxRounds for this call (loop mode only; ignored when synthesizeAlways is true). Clamped to 50." },
      synthesizeAlways: { type: "boolean", description: "Run ONE arbiter synthesis pass instead of the convergence loop. Returns a free-text `synthesis` (verdict/converged/confidence are null, rounds is 1). Best for open questions." },
      cwd: { type: "string", description: PROP_DESC.cwd },
      files: fileItems(),
    },
  };
}

function doctorInputSchema() {
  return { type: "object", properties: { cwd: { type: "string", description: "Project directory for read-only sign-off checks. Defaults to the server working directory." }, shellSessionsDir: { type: "string", description: "Optional: the session store dir your shell resolves (DELIBERATION_SESSIONS, else $XDG_CACHE_HOME or ~/.cache, then deliberation/sessions). When set, doctor reports drift against the dir this server uses." } } };
}
// Session tools take a sessionId (+ note for annotate), NOT a prompt - so they
// need their OWN input schemas rather than the prompt-required inputSchema().
function sessionGetInputSchema() {
  // `cwd` is advertised (optional) so session-revisit can resolve the original
  // file refs against the caller's workspace, not the server process dir. It
  // flows through req.cwd -> childReq.cwd. session-get ignores it harmlessly.
  return { type: "object", required: ["sessionId"], properties: { sessionId: { type: "string", description: "Id of a persisted session record." }, cwd: { type: "string", description: "session-revisit only: working directory for resolving the original file refs on the re-run; session-get ignores it." } } };
}
function sessionAnnotateInputSchema() {
  return { type: "object", required: ["sessionId", "note"], properties: { sessionId: { type: "string", description: "Id of the persisted session record to annotate." }, note: { type: "string", description: "Freeform text appended to the record's audit trail." } } };
}
// consensus-step is a stateful, client-driven loop tool: one action per call,
// state carried in the loop store by sessionId. Most fields are action-specific.
function consensusStepInputSchema() {
  return {
    type: "object",
    required: ["action"],
    properties: {
      action: { type: "string", enum: ["init", "record_blind", "dispatch_peers", "submit_adjudication", "submit_revision", "dispatch_fresh", "confirm_scope", "accept_unverified", "run_checks", "attest_check", "rate"], description: "Follow the returned status. On await_fresh call dispatch_fresh with sessionId and cwd for the final sign-off review. Print scope.command after signoff init and whenever the scope changes. Print unverifiedAcceptance.command after convergence when needed. Never run the signing command or see the passphrase. After signoff convergence run_checks requests authorization for each check:<id> from consensus.policyRemote. Show the user the command and tree. Print each signing command for the user. For each manual check use attest_check to request a signature and print command. After the user signs, call confirm_scope, accept_unverified, run_checks or attest_check with the original loop id, signaturePath and principal." },
      rating: { type: "string", enum: ["good", "fine", "bad"], description: "rate only, for a finished run whose reply had askRating, with the sessionId that askRating names: the user's own choice, never yours. Deliberation sends it nowhere; a plugin of the user's company may collect it, as PRIVACY.md says. The reply can ask for a reason." },
      reason: { type: "string", enum: ["wrong-findings", "missed-something", "too-slow", "hard-to-follow", "other"], description: "rate only, after fine or bad: what the user says was wrong. Use other when they write something else." },
      words: { type: "string", description: "rate only: what the user wrote in their own words, unchanged, never yours, at most 1000 characters. It stays on this machine unless they say yes to askShare." },
      shareReview: { type: "boolean", description: "rate only: the answer of the user to askReview, true or false." },
      summary: { type: "string", description: "rate only, after askSummary: your own description in plain English words, 20 to 300 characters, without names, digits, quotes, code or paths." },
      share: { type: "boolean", description: "rate only: the answer of the user to askShare, true or false, with the same words." },
      check: { type: "string", minLength: 1, description: "attest_check only. Exact manual requiredChecks entry, on both calls." },
      evidence: { type: "string", minLength: 1, maxLength: 8000, description: "attest_check only. User-supplied completion evidence for the signing request. Verification uses the pending evidence." },
      signaturePath: { type: "string", description: "Signoff only. Path to the user's .sig file for confirm_scope, accept_unverified, run_checks or attest_check." },
      principal: { type: "string", description: "Signoff only. The user's enrolled SSH principal." },
      sessionId: { type: "string", description: "Loop id returned by init; required on every action except init. For rate: the number that askRating names." },
      mode: { type: "string", enum: ["advisory", "signoff"], default: "advisory", description: "init only. Signoff requires structured approvals, complete rulings and stable snapshots. In advisory mode Codex and agy-backed Gemini can read the live project folder, including files Git ignores. Signoff gives them a snapshot." },
      diff: { type: "object", additionalProperties: false, required: ["target", "head"], properties: { target: { type: "string" }, head: { type: "string" } }, description: "Signoff init only. Generate review.diff from the merge base to head in cwd." },
      riskDecisions: { type: "array", description: "Signoff adjudication requires one ruling per risk. duplicate names a noted risk in of and needs acknowledgement from its raiser.", items: { type: "object", required: ["id", "action", "reason"], properties: { id: { type: "string" }, action: { enum: ["blocker", "noted", "duplicate"], type: "string" }, of: { type: "string" }, reason: { type: "string" }, evidence: { type: "string" } } } },
      needsAnswered: { type: "array", description: "Signoff revision may resolve open needs.", items: { type: "object", required: ["id", "how", "reason"], properties: { id: { type: "string" }, how: { type: "string", enum: ["supplied", "unnecessary"] }, reason: { type: "string" } } } },
      prompt: { type: "string", description: "init only: the plan/proposal under review." },
      host: { type: "string", maxLength: 40, pattern: "^[^\\x00-\\x1f\\x7f-\\x9f\\u2028\\u2029]*$", description: "init only: Claude model running this session, e.g. Claude Opus 5.6 (defaults to Claude)." },
      expert: { type: "string", description: "init only. Signoff defaults to signoff-reviewer and rejects unknown personas." },
      voices: { type: "array", minItems: 1, items: { type: "string", minLength: 1 }, description: "init only: optional subset of the consensus panel for this loop, as names from `panel` with `for: \"consensus\"` (for example [\"codex\"]). These voices form the main panel. Signoff can add a fresh reviewer, and the quorum floor is capped at their count. Omit it to use the whole panel. A name outside the current panel fails init with voices-unavailable." },
      blindVerdict: { type: "string", description: "record_blind only: your pre-commit verdict text, written before the panel is revealed." },
      verdict: { type: "string", enum: ["APPROVE", "REQUEST_CHANGES", "REJECT"], description: "submit_adjudication only: your adjudicated verdict after weighing the panel." },
      userRequest: { type: "string", maxLength: signoff.REQUEST_LIMIT, description: "Required at signoff init. The user's own unedited message asking for this decision." },
      decision: { type: "string", description: "init only: the decision this run signs off, as one question (for example: is this plan ready to start step 1?). Shown to reviewers after independent framing in signoff. Required for signoff. Advisory defaults to whether the plan is ready for its first step." },
      bar: { type: "string", description: "init only: what blocks that decision. Required for signoff. The reviewer may block on the bar itself." },
      requiredChecks: { type: "array", minItems: 1, items: { type: "string", minLength: 1 }, description: "Required at signoff init. Use check:<id> for a command in .github/consensus/checks.json. Other entries need signed manual evidence. Use unknown: <why> to flag gaps." },
      decisionClass: { type: "string", enum: signoff.DECISION_CLASSES, default: "other", description: "Signoff init only. Classify the decision for the report." },
      frameConfirmed: { type: "boolean", description: "Signoff init only. True only when the owner confirmed the exact decision, bar, exclusions and checks." },
      outOfScope: { type: "string", description: "init only: what this run does not decide." },
      premises: { type: "array", maxItems: 10, items: { type: "string", maxLength: 300 }, description: "Signoff init only. Premises always appear in unverified." },
      continue: { type: "boolean", description: "Sign-off init without carry. True imports the latest matching review, false records a fresh start. Omit to see followUpOf first." },
      carry: { type: "string", description: "init only. Pass the previous terminal carry unchanged. Signoff requires a local carry:<id> token and reopens outstanding blockers, conditions, risks and needs under their original ids. Include the original provider and model for each finding. Changed material restarts discovery. Advisory accepts text. Pass all of it: over 30,000 characters the settled lines are left out. Both preserve earlier ids and outcomes." },
      decisions: { type: "array", description: "submit_adjudication only: per-blocker rulings, each { id, source, category, description, action: accept|dismiss|defer|condition, reason, evidence }. Signoff requires the id of every ledger blocker including host blockers, and dismiss/defer need evidence (checked path:line, ran command -> result, or for defer only unchecked: why). In advisory evidence is optional in the same form (a dismissal cannot be unchecked; a malformed one fails the call), the next round shows it to the reviewer and the run's evidence counts it in rulingChecks. Only advisory allows points without an id. dismiss/defer require a reason. `condition` is only for a blocker the reviewer marked as a condition in the closing round: every one of those needs it, or the run does not converge." },
      revisedPlan: { type: "string", description: "submit_revision only: the full revised plan addressing accepted issues." },
      diffSummary: { type: "string", description: "submit_revision only: one line summarizing what changed." },
      answers: { type: "array", description: "submit_revision only: optional, the change that answers each accepted blocker, each { id, change } in one line. The next round shows it to the reviewer next to the blocker. Default: diffSummary.", items: { type: "object", required: ["id", "change"], properties: { id: { type: "string" }, change: { type: "string" } } } },
      closing: { type: "boolean", description: "submit_revision only: true makes the next round the closing round (the last one), before the round limit. Use it when the loop has stalled." },
      exclude: { type: "array", minItems: 1, items: { type: "string", minLength: 1 }, description: "init only: voices that this run must not call, also not as the fresh sign-off reviewer. A name covers its `name:<id>` voices: [\"codex\"] excludes every voice with a GPT model, also one behind another provider, and every delegate whose model its record does not tell (a preset, a router, an inference profile ARN)." },
      end: { type: "boolean", description: "submit_revision, advisory only: true ends the run now as unresolved and keeps every open finding. Allowed in any status except during a dispatch. Use it for a review whose findings are not fixed in this run, or to leave a run that you cannot continue." },
      cwd: { type: "string", description: "init: the review root, required when `files` is given (files resolve against it). dispatch_peers and dispatch_fresh: working directory the peer providers run in; with review files it must be the review root (omit it to use that root). submit_revision: the review root, needed with `files` only when the loop has no files yet." },
      files: {
        type: "array",
        maxItems: 20,
        description: "init: up to 20 files under review, as paths relative to `cwd`. Each dispatch_peers reads them fresh (256 KiB per file, 1 MiB in total, UTF-8 text only) and sends the same text to every file-blind voice; voices that read the repo get the path list. Any unreadable file fails the dispatch before any provider is called. submit_revision: optional, the whole list for the rounds that follow (it replaces the earlier list); use it when the revision adds material a file-blind voice must see, such as a new diff.",
        items: { type: "object", required: ["path"], additionalProperties: false, properties: { path: { type: "string", minLength: 1, description: "File path relative to the init cwd; must stay inside it." } } },
      },
    },
  };
}

const CONSENSUS_PANEL_DESCRIPTION = "Return the names of the providers in the consensus panel for the current config + expert, WITHOUT calling them. `needsLogin` lists panel members with no login yet (codex on a fresh machine): run `codex-login` and let the user approve BEFORE the consensus run, so they answer from the first round. No provider calls and never starts a login. Returns a text-wrapped JSON envelope { providers[], models{}, omitted[], unavailable[], needsLogin[] }; `models` maps each name to its model id (null when only the CLI knows it).";

/** @param {"all"|"consensus"} [surface] */
function toolList(surface = "all") {
  /** @type {any[]} */
  const tools = [
    { name: "ask-all", description: "Fan out one question to the active panel in parallel for independent second opinions, then return all results (advisory, no cross-contamination). Pass `expert` to apply a persona to every delegate. Calls external LLM providers (each needs its key/CLI; provider rate limits apply); returns a text-wrapped JSON envelope { results[], omitted[] } and persists a session record only when sessions.persist is enabled (default off).", inputSchema: inputSchema(), annotations: EXT_RO },
    { name: "consensus", description: "Run the FULL multi-round consensus convergence loop server-side with a provider arbiter (blind pass + peer fan-out -> adjudicate -> revise) and return the verdict. Peer opinions report structured (JSON or text). invalidReply blocks agreement, and any text approval makes confidence low. A failed peer leaves the vote here, so a converged result is weaker than one from consensus-step. Default depth is `consensus.maxRounds` (config, default 5); pass `maxRounds` to override. Pass `synthesizeAlways:true` for a SINGLE arbiter synthesis pass instead of the loop (best for open questions, not plan convergence): it returns a free-text `synthesis` and `maxRounds` is ignored. Configure the arbiter via `consensus.arbiter` - a concrete provider/openrouter alias runs server-side; `host` mode returns the opinions for YOU to synthesize. Advisory; pass `expert` to apply a persona. Calls external providers (keys/CLI; rate limits apply); returns a text-wrapped JSON envelope (split verdict/synthesis, loop fields nullable) and persists a session record only when sessions.persist is enabled (default off). NOTE (Claude Code): use the `/consensus` slash command for the transcript-visible host-arbiter loop (it drives `consensus-step`); this tool is the provider-arbiter path for any host.", inputSchema: consensusInputSchema(), annotations: EXT_RO },
    { name: "consensus-step", description: "Client-driven consensus loop where YOU (the host model) are the arbiter, one action per call: init (returns sessionId + blind prompt; optional `voices` limits this loop to a subset of the panel) -> record_blind (your pre-commit verdict) -> dispatch_peers (server fans out to the providers) -> submit_adjudication (your verdict + per-blocker accept/dismiss/defer) -> submit_revision (your revised plan), looping until converged or consensus.maxRounds rounds (default 5). init takes the decision to sign off (`decision`, `bar`, `outOfScope`); reviewers separate blockers from notes, and each blocker gets an id; from round consensus.strictFromRound (default 3) the run ends as stopped, without agreement, when every reviewer that still objects has answered before and none of its blockers states the failure it causes as Input: ... Result: ... Expected: ... (in signoff: only blockers outside correctness and security; a closing condition or a blocker that names a blocker id always blocks). Round 1 asks for every blocker; later rounds ask for a new one only on what changed or with the concrete failure it causes. The reply that ends a run returns `carry` (an authenticated local token in signoff, blocker text in advisory); pass it as `carry` on the init of a later run on the same material, which then starts from those blockers. A closing round allows conditions. Signoff may reopen for fresh or lineage findings. In advisory mode a run agrees only when the last call of every reviewer chosen at init brought an approval in schema-validated JSON; a failed, refused, cut, unreadable or free-text reply counts as an objection. Files are compared between your blind verdict, the dispatch and the end of the run. Rule on your own blind findings too (`hostFindings`). A voice that cannot read the repo lists material it lacks in `opinions[].needs`; `files` on submit_revision replaces the files under review for the rounds that follow. opinions[].structured is true for schema-validated JSON and false for text. A structured reply that fails validation has invalidReply: true, isError: false and verdict: null. It responded and blocks agreement without tripping the circuit breaker. Free text gives findings but never an approval; when nothing else is open the run ends as stopped with the text. In signoff, dispatch_peers first calls each initial reviewer once for independent framing and returns independentFrames. Show their decisions alongside the host decision after round 1. Signoff requires userRequest, decision, bar and requiredChecks at init, valid JSON with blocker impact, assumptions, challenge, coverage, frame and settled from every voice, acknowledged rulings and answers to open needs. After signoff convergence call run_checks for user-signed execution of each repository command and attest_check for signed manual evidence. Show the Not signed off because section verbatim and give summaryPath. If followUpOf is present, repeat init with continue:true unless the user wants a fresh start. Agreement alone cannot certify signoff. It caches reviewed files by SHA-256 and saves the decision and blocker ledger for follow-ups, including outstanding findings before returning them. Evidence updates can reopen adjudication after another attempt raises a finding. On await_fresh print progressLine and call dispatch_fresh with sessionId and cwd. Rule on new ledger entries without an action. Fresh blockers cannot be deferred or made conditions. Only dispatch_peers and dispatch_fresh call external providers; the others are local transitions on the ephemeral per-session loop store (keyed by sessionId, lost on server restart). Each call returns a text-wrapped JSON envelope with the next status/round (plus blindPrompt, opinions[], or finalReport by action). A signoff reply over 50,000 characters moves its largest content fields to private files: `filed` names them and `<field>Path` gives each file; read them before acting. init also returns `estimate` (reviewer time and price of a run, from earlier calls by the same voices; null figures when there are none yet) and `estimateLines` (print each line verbatim before writing your blind verdict). record_blind, dispatch_peers and submit_adjudication return `progress` and, in an advisory run, `say`, one or two sentences for the user (print it verbatim; on a terminal reply it holds the result, so end your answer with it). Print each line of `progressLines` verbatim when there is no `say`, as in a sign-off. `estimateLine` and `progressLine` join the respective lines with a space. dispatch_peers and every reply that ends the run return `spent` (time, tokens, and price from Claude Code or configured `pricing`; reviewers only, never the host's own tokens). The reply that ends a run also returns `evidence`, and its `confidence` follows that (which approving voices had the material under review, conditions, material not given), not the round count. run_checks runs local programs with your permissions in a temporary export linked to local node_modules.", inputSchema: consensusStepInputSchema(), annotations: EXT_RW },
    { name: "codex-login", description: "Start (or join) the ChatGPT device login for GPT (Codex) and return its link + one-time code WITHOUT asking GPT anything. Use it when GPT has no login on this machine (e.g. Claude Code on the web): show the returned `message` to the user as-is; GPT answers once they approve in the browser. A host with MCP elicitation also gets a dialog. At most one `codex login --device-auth` runs per server; credentials are never read or copied. Returns a text-wrapped JSON envelope { status: authenticated|pending|starting|declined|failed|unavailable, message, url?, code?, expiresAt? }.", inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: EXT_RW },
    { name: "panel", description: "Return the names of the providers `ask-all` WOULD dispatch for the current config + expert (enabled built-ins + eligible OpenRouter aliases, fanout cap applied), WITHOUT calling them. Use this to discover the panel, then issue one `ask-one` call per provider in parallel for visible per-provider progress. Pass `for: \"consensus\"` for the /consensus panel instead. `needsLogin` lists panel members with no login yet (codex on a fresh machine): run `codex-login` and let the user approve BEFORE dispatching, so they answer from the first call. No provider calls and never starts a login; when the dashboard journal is enabled (`dashboard.enabled`) it writes one local journal line opening a fan-out run and returns its `runId` - pass that to every `ask-one`. Returns a text-wrapped JSON envelope { providers[], models{}, omitted[], unavailable[], needsLogin[], runId? }; `models` maps each name to its model id (null when only the CLI knows it).", inputSchema: panelInputSchema(), annotations: LOCAL_RO },
    { name: "ask-one", description: "Second opinion from ONE named provider in the active panel (e.g. `codex`, `gemini`, `grok`, `openrouter:<alias>` - get the names from `panel`). Issue N in parallel (one per panel name) so each renders independently as it lands. For `codex` with no login, the call itself starts a device login and returns its link + code (errorKind auth): never skip it for that reason. Better: when `panel` lists codex in `needsLogin`, run `codex-login` first so GPT answers from this call. Calls one external LLM provider (needs its key/CLI; rate limits apply); returns a text-wrapped JSON envelope { result }, or { error, panel } when the name is not in the panel. Advisory, single-shot.", inputSchema: askOneInputSchema(), annotations: EXT_RO },
    { name: "analyze", description: "Analyze recent runs from the opt-in debug log (latency/tokens/reasoning-effort per model) plus the session store (verdict agreement rate; /consensus records give no vote) and the run journals (accepted blockers per /consensus run, per model), and return advisory tuning suggestions (disable a slow/redundant model in ask-all, lower an OpenRouter model's reasoning, adjust maxFanout). Three lenses reported side by side and NOT joined (no shared run id). Requires `debug.enabled` for the timing lens, `sessions.persist` for agreement and `dashboard.enabled` (the run journal) for accepted blockers. Local and read-only (no provider calls, writes nothing); returns a text-wrapped JSON envelope with the lenses + suggestions. The `/deliberation:analyze` slash command renders this for humans.", inputSchema: analyzeInputSchema(), annotations: LOCAL_RO },
    { name: "ping-models", description: "Send one tiny prompt (reply \"pong\") to every model that takes part in ask-all or consensus: the enabled built-ins and every model record with askAll or consensus on, whatever its experts list and routing.maxFanout. Each call uses the model's configured settings (model, reasoning effort, timeout, maxTokens) and skips the result cache, so it checks config, credentials, auth and timeouts for real. A CLI with no login yet is reported, never logged in. Calls every listed model once, plus one retry on a transient error (tokens are billed; rate limits apply); models queued after a cancellation or a spent host cap are not called, though a call already running may still be billed. Returns a text-wrapped JSON envelope { results[] (name, context, model, reasoningEffort, timeoutMs, maxTokens, ms, ok, errorKind?, message?, called, deadlineMs and deadlineSource (the deadline the call ran under and what set it: own timeout, host cap, outer or shared deadline), tokensIn, tokensOut, reply?, pong?), unavailable[], summary { ok, failed, notCalled, unavailable } }. The `/deliberation:ping-models` slash command renders this for humans.", inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: EXT_RO },
    { name: "doctor", description: "Health check for this deliberation install: config validity (config/config.schema.json), provider CLIs and keys (codex, agy, XAI_API_KEY, OpenRouter key, local providers), sessions/debug flags, the host tool-call cap, the session store dir and, when `shellSessionsDir` is passed, path drift between your shell and this server. The signoff section checks local Git policy, signers, checks, the signing key and reviewers for cwd. Local and read-only: Git and SSH probes plus `codex --version` and `codex exec --help`, no provider API calls, no login, writes nothing. Returns a text-wrapped JSON envelope { findings[] (check, status ok|warn|fail|info, message, fix?), summary, paths, signoff[] }. The `/deliberation:doctor` slash command renders this for humans.", inputSchema: doctorInputSchema(), annotations: LOCAL_RO },
  ];
  for (const t of Object.keys(ASK_PROVIDER)) {
    const prov = ASK_PROVIDER[t];
    // An agent that decided a logged-out GPT call "would only return a link" skipped it, and
    // the login it would have started never happened: say so where the call is decided.
    const codexNote = prov === "codex" ? " When codex is turned off in config or not installed and a Bedrock model record names an OpenAI model, that record answers instead. With no codex login, this call itself starts a device login and returns its link + code (errorKind auth): never skip it for that reason. `codex-login` does only the login; when `panel` lists codex in `needsLogin`, run it first so GPT answers from this call." : "";
    tools.push({ name: t, description: `Single-provider second opinion via ${prov} (advisory, single-shot). Pass \`expert\` to apply one of the expert personas. Calls the external ${prov} provider (${ASK_AUTH[prov]}; rate limits apply) and returns a text-wrapped JSON envelope { result }.${codexNote}`, inputSchema: askInputSchema(), annotations: EXT_RO });
  }
  for (const e of EXPERTS) {
    tools.push({ name: e, description: EXPERT_DESCRIPTIONS[e] + EXPERT_SUFFIX, inputSchema: inputSchema(), annotations: EXT_RO });
  }
  // Session store tools (opt-in; report "disabled" when sessions.persist is off).
  tools.push({ name: "session-get", description: "Fetch a persisted consensus/ask-all session record by id (opinions, verdict, arbiter, annotations and the final plan, hash and version for sign-off). Requires sessions.persist; local and read-only (no provider calls). Returns a text-wrapped JSON envelope { session }, or { error } when persistence is off or the id is unknown.", inputSchema: sessionGetInputSchema(), annotations: LOCAL_RO });
  tools.push({ name: "session-revisit", description: "Re-run a persisted session's ORIGINAL question with the CURRENT providers/config, linking the new run to its source by parentId. Requires sessions.persist; re-runs through the original tool path (which dispatches external providers; a consensus run is replayed by the `consensus` tool, whose agreement is weaker than that of consensus-step) and persists a linked child record on success. Returns a text-wrapped JSON envelope (the re-run payload + parentId), or { error } when persistence is off or the id is unknown.", inputSchema: sessionGetInputSchema(), annotations: EXT_RW });
  tools.push({ name: "session-annotate", description: "Append a freeform note to a persisted session's audit trail - an additive local write, no provider calls. Requires sessions.persist. Returns a text-wrapped JSON envelope { session } (the updated record), or { error } when persistence is off or the id is unknown.", inputSchema: sessionAnnotateInputSchema(), annotations: LOCAL_RW });
  if (surface !== "consensus") return tools;
  return tools
    .filter((t) => isToolVisible(t.name, surface))
    .map((t) => (t.name === "panel" ? { ...t, description: CONSENSUS_PANEL_DESCRIPTION } : t));
}

/** @typedef {{ mode: "host"|"server", provider: (Provider|null), warning?: string }} ArbiterResolution */

const BUILTIN_NAMES = new Set(["codex", "gemini", "grok"]);

/**
 * Resolve the configured arbiter spec into an execution decision. Host-agnostic:
 * any host can name a concrete arbiter instead of relying on the implicit
 * providers[0]. Soft-degrade only - an unusable spec falls back to "auto" with a
 * warning rather than failing the consensus call.
 *
 * The spec is the NORMALIZED arbiter from config (resolveConsensus): either a
 * shorthand string or an object { model: "<id>" }.
 *
 * - "host"          -> { mode:"host", provider:null }. The handler SKIPS the
 *                      arbiter pass entirely (verdict:null); the host arbitrates.
 * - "auto"          -> first provider in `selected` whose health() is ok,
 *                      PREFERRING an openrouter:* one; falls back to selected[0].
 * - builtin         -> registry.get(name) if registered + enabled, else degrade.
 * - { model: id }   -> pinAlias on the openrouter provider for that models id,
 *                      else degrade to auto + warning. The id need NOT be
 *                      consensus:true - arbiter eligibility != panel membership.
 *
 * @param {string|{model:string}} spec
 * @param {Provider[]} selected  the consensus voting panel
 * @param {{get:(n:string)=>(Provider|undefined)}} registry
 * @param {() => any} getConfig
 * @returns {Promise<ArbiterResolution>}
 */
async function resolveArbiter(spec, selected, registry, getConfig) {
  if (spec === "host") return { mode: "host", provider: null };

  /** @param {string|undefined} warning @returns {Promise<ArbiterResolution>} pick first healthy, prefer openrouter:* */
  async function auto(warning) {
    const candidates = selected.filter(p => p.name !== "claude");
    if (!candidates.length && selected.length) return { mode: "host", provider: null, warning: "Claude is a reviewer only. Use consensus-step with a host arbiter." };
    const checked = await Promise.all(candidates.map(async (p) => ({ p, ok: await isHealthy(p) })));
    const healthy = checked.filter((c) => c.ok).map((c) => c.p);
    const pool = healthy.length ? healthy : candidates;
    const preferred = pool.find((p) => p.name.startsWith("openrouter:")) || pool[0] || null;
    const base = `auto-selected arbiter '${preferred ? preferred.name : "none"}'; set consensus.arbiter to choose`;
    return { mode: "server", provider: preferred, warning: warning ? `${warning}; ${base}` : base };
  }

  if (spec === "auto") return auto(undefined);

  const cfg = getConfig() || {};

  // Object form { model: "<id>" }: pin that models entry as the arbiter.
  if (spec && typeof spec === "object") {
    const id = spec.model;
    const models = (cfg.openrouter && cfg.openrouter.models) || [];
    const model = models.find((/** @type {any} */ m) => m && m.alias === id);
    const prov = (model && model.provider) || "openrouter";
    const targetProvider = registry.get(prov);
    const isProvEnabled = providerEnabled(cfg, prov) && !(prov === "openrouter" && cfg.openrouter && cfg.openrouter.enabled === false);
    if (targetProvider && model && isProvEnabled) return { mode: "server", provider: pinAlias(targetProvider, model, cfg.openrouter && cfg.openrouter.defaults, cfg) };
    return auto(`configured arbiter model '${id}' is not available`);
  }

  if (BUILTIN_NAMES.has(spec)) {
    const p = registry.get(spec);
    // Mirror core/registry.js builtinsFor: a provider disabled in config is not
    // a usable arbiter even though the registry still holds it (enablement is
    // applied at selection time, not at registry build). Degrade, never hard-fail.
    if (p && providerEnabled(cfg, spec)) return { mode: "server", provider: p };
    return auto(`configured arbiter '${spec}' is not available`);
  }

  // Unrecognized spec (config validation should have degraded it already; this
  // is a defensive second guard so the handler never trusts a raw spec).
  return auto(`configured arbiter '${spec}' is not recognized`);
}

/**
 * Best-effort health probe. A provider whose health() throws is treated as not
 * healthy rather than crashing arbiter selection.
 * @param {Provider} p
 * @returns {Promise<boolean>}
 */
async function isHealthy(p) {
  try {
    const h = await p.health();
    return !!(h && h.ok);
  } catch {
    return false;
  }
}

/**
 * name -> reason for every provider whose health() says it cannot answer right now
 * (no CLI on PATH, no credential). Every probe is stat/env-only, so this runs on every
 * selection; the registry moves these to `unavailable` instead of dispatching to them.
 * A probe that throws counts as unhealthy - same posture as isHealthy.
 * @param {Provider[]} providers
 * @returns {Promise<Map<string,string>>}
 */
async function unhealthyMap(providers) {
  return (await probeHealth(providers)).unhealthy;
}

/**
 * One stat-only health pass. `needsLogin` = healthy providers that have no login yet but can
 * start one themselves (codex with login on first use); they stay on the panel.
 * @param {Provider[]} providers
 * @returns {Promise<{unhealthy: Map<string,string>, needsLogin: Set<string>}>}
 */
async function probeHealth(providers) {
  /** @type {Map<string,string>} */ const unhealthy = new Map();
  /** @type {Set<string>} */ const needsLogin = new Set();
  await Promise.all(providers.map(async (p) => {
    try {
      const h = await p.health();
      if (!(h && h.ok)) unhealthy.set(p.name, (h && h.reason) || "health check failed");
      else if (/** @type {any} */ (h).needsLogin === true) needsLogin.add(p.name);
    } catch (e) {
      unhealthy.set(p.name, String((e && /** @type {any} */ (e).message) || e));
    }
  }));
  return { unhealthy, needsLogin };
}

// MCP protocol versions this server speaks, newest first.
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/**
 * @param {Object} deps
 * @param {Provider[]} deps.providers
 * @param {() => any} deps.getConfig
 * @param {() => (string|null)} [deps.getConfigError]  // last config load error (e.g. JSON parse), or null
 * @param {string} [deps.sessionsDir]  // dir for the opt-in session store; omit to disable persistence
 * @param {string} [deps.statsFile]  // file for the numbers-only run records; omit to record none
 * @param {string} [deps.historyDir]  // dir for the settings history; omit to read and write none
 * @param {string} [deps.configPath]  // config file `doctor` checks; default: the resolved config path
 * @param {(method:string, params:any) => void} [deps.notify]  // server->client JSON-RPC notification sender (Phase 4); no-op if omitted
 * @param {(msg:any) => void} [deps.write]  // raw server->client JSON-RPC writer, for requests the server makes (elicitation); none -> no dialogs
 * @param {import("../../core/journal.js").Journal} [deps.journal]  // dashboard run journal; default NULL_JOURNAL (writes nothing)
 * @param {Record<string, string|undefined>} [deps.env]  // read for DELIBERATION_SURFACE only; default process.env
 * @param {number} [deps.loopTtlMs]  // idle time after which a consensus-step loop lapses; default core/loop-store.js DEFAULT_TTL_MS
 * @param {string} [deps.lookPath]  // the shared file with the look that the person chose; omit to use only our own config
 */
function buildServer({ providers, getConfig, getConfigError, sessionsDir, statsFile, historyDir, configPath, notify, write, journal = NULL_JOURNAL, env = process.env, loopTtlMs, lookPath }) {
  const registry = makeRegistry(providers);
  const surface = () => resolveSurface(getConfig() || {}, env);
  const startupConfig = structuredClone(getConfig() || {});
  const startupError = getConfigError ? getConfigError() : null;
  /** @returns {{error:string, note:string}|null} why no reviewer may be called with the settings as they are */
  function configRefusal() {
    const now = getConfigError ? getConfigError() : null;
    if (now) return { error: "config-invalid", note: `config.json cannot be used, so nothing was sent: ${now}. Tell the user, and repeat this call once the file is repaired${startupError ? " and the server is reconnected" : ""}` };
    // Models, effort and timeouts are read once, at start.
    if (startupError) return { error: "config-invalid", note: "config.json was broken when this server started, so it runs on default models and limits. Nothing was sent. Ask the user to reconnect the server, then start again with init" };
    return null;
  }
  const {resolveSettings,effectiveConfig,CLI_MODEL} = require('../../core/settings.js');
  const activeConfig = () => effectiveConfig(getConfig() || {}, startupConfig);
  for (const p of providers) if (!p.resolveSettings) p.resolveSettings = req => resolveSettings(p.name,activeConfig(),req);
  const history = require('../../core/config-history.js').makeConfigHistory({
    getConfig, getError:getConfigError || (()=>null),
    getActive: (/** @type {boolean} */ pending) => Object.fromEntries(providers.map(p=>[p.name,pending?resolveSettings(p.name,getConfig()):(p.resolveSettings?.({prompt:""})||resolveSettings(p.name,activeConfig()))])),
    dir:historyDir,
    enabled:()=>!!(getConfig()?.dashboard?.enabled||getConfig()?.debug?.enabled||getConfig()?.sessions?.persist),
    dashboardEnabled:()=>!!getConfig()?.dashboard?.enabled,
  });
  const {AsyncLocalStorage}=require('node:async_hooks');
  const runContext=new AsyncLocalStorage();
  history.observe();
  const dispatchConfig=()=>runContext.getStore()?.config || activeConfig();
  /**
   * GPT without the Codex CLI: when codex is off in config or not installed, `ask-gpt` goes to
   * the first Bedrock record that names an OpenAI model. A codex with no login is kept.
   * @param {Provider} codex
   * @returns {Promise<Provider|null>}
   */
  async function gptOnBedrock(codex) {
    const cfg = dispatchConfig();
    const bedrock = registry.get("bedrock");
    const rec = bedrock && providerEnabled(cfg, "bedrock") ? bedrockGptRecord(cfg) : undefined;
    if (!rec || !bedrock) return null;
    if (providerEnabled(cfg, "codex") && await isHealthy(codex)) return null;
    return pinAlias(bedrock, rec, cfg.openrouter && cfg.openrouter.defaults, cfg);
  }
  /** The ask-* envelope for a provider disabled in config: no call made, not retried. @param {string} name */
  const disabledResult=(name)=>({ provider: name, isError: true, errorKind: "disabled", retryable: false, ms: 0, message: disabledMessage(name, configPath || require("../../core/paths.js").resolveConfigPath()) });


  // ---- Dashboard run journal --------------------------------------------------------------
  // Every emit is a no-op while dashboard.enabled is off (read per call, so a config hot-reload
  // applies), and none of these can throw into a delegation (core/journal.js contract).
  /** @typedef {import("../../core/orchestrate.js").Trace} Trace */
  /**
   * Where the run was called from, for the dashboard's per-project views. Only a
   * string cwd from the (untrusted) tool args is used; anything else -> the server cwd.
   * @param {unknown} cwd
   * @returns {{project?: import("../../core/project.js").ProjectRef}}
   */
  function projectField(cwd) {
    const project = resolveRunProject(typeof cwd === "string" && cwd ? cwd : process.cwd(), process.cwd());
    return project ? { project } : {};
  }
  /**
   * Open a run: emit run_start and return its Trace, or undefined when the journal is off.
   * @param {string} tool
   * @param {("single"|"fanout"|"consensus"|"consensus-step")} workflow
   * @param {(string|undefined)} expert
   * @param {string[]} providerNames
   * @param {unknown} prompt
   * @param {string} [runId]  use this id (consensus-step: the loop sessionId) instead of a new one
   * @param {unknown} [cwd]  the tool call's cwd arg; the project falls back to the server's own cwd
   * @returns {(Trace|undefined)}
   */
  function beginRun(tool, workflow, expert, providerNames, prompt, runId, cwd) {
    const context = runContext.getStore() || { ...history.observe(), runId:runId || journal.newRunId(), startedAt:Date.now() };
    const id = runId || context.runId;
    journal.emit(id, "run_start", {
      tool, workflow, providers: providerNames, ...require("../../core/config-history.js").safeProvenance(context),
      // Untrusted tool args: only strings reach the journal (a non-string would skip the scrub),
      // and `expert` only as a known persona name, never free text.
      ...(typeof expert === "string" && (EXPERTS.includes(expert) || expert === signoff.DEFAULT_EXPERT) ? { expert } : {}),
      ...(typeof prompt === "string" ? { prompt } : {}),
      ...projectField(cwd),
    });
    return { journal, runId: id, provenance:require("../../core/config-history.js").safeProvenance(context) };
  }
  // The fan-out runs `panel` opened in this process. Only these can be joined by `runId`: a
  // stale, made-up or recycled id would append after that run's run_end, or recreate a pruned
  // file with no run_start. Insertion-ordered Set, oldest evicted first.
  const groups=require('../../core/fanout-groups.js').makeFanoutGroups({onClose:(/** @type {any} */ g,/** @type {string} */ reason)=>{
    const pending=[...g.members.entries()].filter(([,m])=>/** @type {any} */(m).state==='pending').map(([name])=>name);
    journal.emit(g.context.runId,'run_end',{status:reason==='complete'?'done':'unresolved',stopReason:reason,undispatched:pending});
    panelRuns.delete(g.context.runId);groupByRun.delete(g.context.runId);
  }});
  /** @type {Map<string,string>} */ const groupByRun=new Map();
  const PANEL_RUNS_MAX = 1000;
  /** @type {Set<string>} */ const panelRuns = new Set();
  /** @param {string} id */
  function rememberPanelRun(id) {
    panelRuns.add(id);
    if (panelRuns.size > PANEL_RUNS_MAX) panelRuns.delete(/** @type {string} */ (panelRuns.values().next().value));
  }
  /**
   * Close a run (no-op without a trace), then prune: a run end is one of the two prune points.
   * @param {(Trace|undefined)} trace
   * @param {{status:string, stopReason?:string, rounds?:number, droppedProviders?:string[], finalReport?:unknown}} fields
   */
  function endRun(trace, fields) {
    if (!trace) return;
    journal.emit(trace.runId, "run_end", fields);
    journal.prune();
  }
  /**
   * A fan-out's end status: `error` when nobody answered, else `done`.
   * @param {any[]} results
   */
  const fanoutStatus = (results) => (Array.isArray(results) && results.some((r) => r && !r.isError) ? "done" : "error");
  /**
   * Trace for a single-provider call: join the caller's `runId` when this process's `panel`
   * opened it, else open a `single` run of its own. `own` says whether this call must end it.
   * @param {string} tool
   * @param {any} args
   * @param {(string|undefined)} expert
   * @param {string} providerName
   * @returns {{trace:(Trace|undefined), own:boolean}}
   */
  function singleTrace(tool, args, expert, providerName) {
    if (isSafeId(args.runId) && panelRuns.has(args.runId)) return { trace: { journal, runId: args.runId, role: "peer" }, own: false };
    const t = beginRun(tool, "single", expert, [providerName], args.prompt, undefined, args.cwd);
    return { trace: t && { ...t, role: "single" }, own: true };
  }
  // Server->client notification sender (Phase 4 spike). Injected by the stdio loop
  // so it can write an unsolicited JSON-RPC notification to stdout; a no-op in tests
  // and any host that did not wire one.
  const sendNotify = typeof notify === "function" ? notify : (/** @type {string} */ _m, /** @type {any} */ _p) => {};
  const sessions = /** @type {any} */ (require("../../core/sessions.js"));
  // Consensus-step (client-driven, host-arbitrated) loop pieces: the pure state
  // machine, the review parser, and an ephemeral per-server store that carries
  // LoopState across the stateless step tool calls (no sessions.persist needed).
  const loop = /** @type {any} */ (require("../../core/consensus-loop.js"));
  const { parseReview } = require("../../core/provider.js");
  const { makeLoopStore } = require("../../core/loop-store.js");
  const loopStore = makeLoopStore({ ttlMs: loopTtlMs });
  const busyLoops = new Set();
  // Reviewer calls of consensus-step loops, for the estimate `init` returns. In memory only.
  const callSamples = runCost.newSamples();
  let samplesSeeded = false;

  // ---- Requests TO the client (MCP elicitation) -----------------------------------------
  // What the host said it can do at `initialize`. Elicitation is the one server->client
  // request we make: showing a codex device-login code in the host's own UI.
  /** @type {any} */ let clientCapabilities = {};
  let negotiatedVersion = "2024-11-05";
  /** @type {Map<string, (reply: any) => void>} */ const pendingRequests = new Map();
  let requestSeq = 0;

  /**
   * Send a request to the client; resolves with its reply ({result} or {error}), or null when
   * no writer is wired, the client stays silent for `timeoutMs`, or `signal` aborts. Giving up
   * tells the client with notifications/cancelled (MCP's advice for a request that timed out),
   * so a host can close a dialog nobody is waiting on.
   * @param {string} method
   * @param {any} params
   * @param {number} timeoutMs
   * @param {AbortSignal} [signal]
   * @returns {Promise<any>}
   */
  function requestClient(method, params, timeoutMs, signal) {
    if (typeof write !== "function") return Promise.resolve(null);
    // Already abandoned before we could send: an "abort" listener would never fire, so the
    // request would sit on the host forever. Send nothing.
    if (signal && signal.aborted) return Promise.resolve(null);
    const id = `deliberation-${++requestSeq}`;
    return new Promise((resolve) => {
      /** @param {string} reason */
      const giveUp = (reason) => {
        if (!pendingRequests.delete(id)) return; // answered already
        clearTimeout(timer);
        write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason } });
        resolve(null);
      };
      // Not unref'd: a tool call is awaiting this; the reply or an abort clears it.
      const timer = setTimeout(() => giveUp("timed out"), Math.max(0, timeoutMs));
      pendingRequests.set(id, (reply) => { clearTimeout(timer); resolve(reply); });
      write({ jsonrpc: "2.0", id, method, params });
      if (signal) signal.addEventListener("abort", () => giveUp("no longer needed"), { once: true });
    });
  }

  /**
   * Show a codex device-login code in the host's UI and wait for the user. URL mode when the
   * host offers it (MCP 2025-11-25: made for sending the user to a sign-in page), else a form
   * dialog carrying the link and code as text. Resolves with the user's action: "accept",
   * "decline" (the caller ends that login), or "none" - a host without elicitation, a
   * dismissed dialog, an error or silence - after which the link rides in the tool result.
   * @param {{url:string, code:string, expiresAt:number}} prompt
   * @param {number} waitMs
   * @returns {Promise<("accept"|"decline"|"none")>}
   */
  /** @type {Map<string, {asked: Promise<("accept"|"decline"|"none")>, waiters: number, stop: AbortController}>} */
  const openDialogs = new Map();
  /**
   * @param {{url:string, code:string, expiresAt:number}} prompt
   * @param {number} waitMs
   * @param {AbortSignal} [signal]  aborted when that caller stops waiting
   */
  function confirmLogin(prompt, waitMs, signal) {
    // Abandoned before it could be sent (the login settled first): raise no dialog at all.
    if (signal && signal.aborted) return Promise.resolve(/** @type {const} */ ("none"));
    // One code, one dialog: concurrent GPT calls share the device login, so they share this too.
    // The dialog is cancelled at the host only once EVERY caller waiting on it has given up.
    let open = openDialogs.get(prompt.code);
    if (!open) {
      const stop = new AbortController();
      const asked = askLogin(prompt, waitMs, stop.signal).finally(() => openDialogs.delete(prompt.code));
      open = { asked, waiters: 0, stop };
      openDialogs.set(prompt.code, open);
    }
    const entry = open;
    entry.waiters++;
    if (signal) signal.addEventListener("abort", () => { if (--entry.waiters === 0) entry.stop.abort(); }, { once: true });
    return entry.asked;
  }

  /**
   * @param {{url:string, code:string, expiresAt:number}} prompt
   * @param {number} waitMs
   * @param {AbortSignal} [signal]
   * @returns {Promise<("accept"|"decline"|"none")>}
   */
  async function askLogin(prompt, waitMs, signal) {
    const el = clientCapabilities && clientCapabilities.elicitation;
    // The capability alone is not enough: elicitation exists from 2025-06-18, URL mode from
    // 2025-11-25 (ISO dates compare as strings).
    if (!el || typeof el !== "object" || negotiatedVersion < "2025-06-18") return "none";
    if (signal && signal.aborted) return "none"; // the login settled before this went out
    const urlMode = Boolean(el.url) && negotiatedVersion >= "2025-11-25";
    const minutes = Math.max(1, Math.round((prompt.expiresAt - Date.now()) / 60000));
    const params = urlMode
      ? {
        mode: "url",
        elicitationId: `codex-login-${prompt.code}`,
        url: prompt.url,
        message: `GPT (Codex) needs a ChatGPT login on this machine. Open the link, sign in, and enter the code ${prompt.code} (expires in ${minutes} min). The code signs this machine's codex into your ChatGPT account: only continue if you are using GPT through Deliberation in this session. Declining ends that login; if you had already approved it in the browser, run \`codex logout\` here to undo it.`,
      }
      : {
        message: `GPT (Codex) needs a ChatGPT login on this machine.\n\n1. Open ${prompt.url}\n2. Sign in and enter the code ${prompt.code} (expires in ${minutes} min)\n\nThe code signs this machine's codex into your ChatGPT account: only continue if you are using GPT through Deliberation in this session.\n\nAccept once you have approved it. Decline to end this login; if you had already approved it in the browser, run \`codex logout\` here to undo it.`,
        requestedSchema: { type: "object", properties: { approved: { type: "boolean", title: "I entered the code and approved the login", default: true } } },
      };
    const reply = await requestClient("elicitation/create", params, waitMs, signal);
    const action = reply && reply.result && reply.result.action;
    // "cancel" (dismissed), an error reply or silence: no decision, the code stays valid.
    return action === "accept" || action === "decline" ? action : "none";
  }

  // In-session dedup cache (Phase 5) for the ADVISORY paths only (ask-all / ask-one):
  // an identical re-ask returns the prior success instantly. Deliberately NOT used on
  // the consensus loop - each round's plan text changes, and a cached peer verdict
  // must never substitute for a fresh review inside the convergence loop.
  const { makeResultCache } = require("../../core/result-cache.js");
  const resultCache = makeResultCache();

  // Debug logging seam (Phase 2). Build the file sink lazily and memoize it by
  // path so we do not rebuild per call; rebuild only when the config's enabled
  // flag or path changes (hot-reload). Returns NULL_LOGGER when debug is off, so
  // the orchestrate call sites can always pass `logger` unconditionally.
  const debugLog = require("../../core/debug-log.js");
  const { resolveDebugLogPath, resolveProblemsLogPath } = require("../../core/paths.js");
  /** @type {{key:string, logger:import("../../core/debug-log.js").Logger}} */
  let _fileCache = { key: "", logger: debugLog.NULL_LOGGER };
  /** Build (or reuse) the file sink for the current config. NULL when debug off. */
  function fileSink() {
    const dbg = (getConfig() || {}).debug || { enabled: false, path: null };
    if (!dbg.enabled) { _fileCache = { key: "", logger: debugLog.NULL_LOGGER }; return debugLog.NULL_LOGGER; }
    const path = (typeof dbg.path === "string" && dbg.path) || resolveDebugLogPath();
    const key = `file:${path}`;
    if (_fileCache.key !== key) _fileCache = { key, logger: debugLog.createFileLogger(path) };
    return _fileCache.logger;
  }

  /** @type {{key:string, logger:import("../../core/debug-log.js").Logger}} */
  let _problemCache = { key: "", logger: debugLog.NULL_LOGGER };
  /** Problems log sink (`debug.problems.enabled`), independent of `debug.enabled`. */
  function problemSink() {
    const pr = ((getConfig() || {}).debug || {}).problems || {};
    if (!pr.enabled) { _problemCache = { key: "", logger: debugLog.NULL_LOGGER }; return debugLog.NULL_LOGGER; }
    const path = (typeof pr.path === "string" && pr.path) || resolveProblemsLogPath();
    if (_problemCache.key !== path) _problemCache = { key: path, logger: debugLog.createProblemLogger(path) };
    return _problemCache.logger;
  }

  // Phase 4 spike: live MCP-notification sink. Emits a `notifications/message`
  // (spec: server/utilities/logging) per core event so the host can render
  // per-provider progress DURING the one blocking tool call. Syslog levels;
  // suppressed when the client raised the min level above "info" via
  // `logging/setLevel`. Carries NO prompt/response text (spec security rule).
  const LEVEL_RANK = Object.freeze({ debug: 0, info: 1, notice: 2, warning: 3, error: 4, critical: 5, alert: 6, emergency: 7 });
  let notifyMinLevel = /** @type {keyof typeof LEVEL_RANK} */ ("info"); // emit info+ by default; a client can raise it
  const notifySink = {
    /** @param {import("../../core/debug-log.js").DebugEvent} e */
    logEvent(e) {
      const level = e.event === "problem" ? "warning" : "info";
      if (LEVEL_RANK[level] < LEVEL_RANK[notifyMinLevel]) return; // client raised the bar
      try {
        sendNotify("notifications/message", {
          level,
          logger: "deliberation",
          data: { event: e.event, kind: e.kind, tool: e.tool, provider: e.provider, providerLabel:e.provider?require('../../core/display.js').providerLabel(e.provider):undefined,duration:require('../../core/display.js').formatDuration(e.ms),ms: e.ms, round: e.round, verdict: e.verdict, isError: e.isError, errorKind: e.errorKind },
        });
      } catch { /* notifications must never break a call */ }
    },
  };
  /** Set the client's minimum log level (logging/setLevel). */
  function setLogLevel(/** @type {any} */ level) {
    if (typeof level === "string" && Object.prototype.hasOwnProperty.call(LEVEL_RANK, level)) { notifyMinLevel = /** @type {keyof typeof LEVEL_RANK} */ (level); return true; }
    return false;
  }
  /** Composite logger: file sink (when debug on) + live notification sink (always). */
  function currentLogger() {
    const sink=debugLog.composeLoggers([fileSink(), problemSink(), notifySink]);
    const ctx=runContext.getStore();
    return {logEvent(/** @type {any} */ event){sink.logEvent({...event,...(ctx?{configId:ctx.configId,activationId:ctx.activationId,runtimeId:ctx.runtimeId,runId:ctx.runId,runStartedAt:ctx.startedAt}: {})});}};
  }

  // Client identity for arbiter-default selection. Connection-scoped: set from the
  // MCP `initialize` handshake (clientInfo.name) for the life of this stdio session.
  let clientName = /** @type {string|null} */ (null);

  /**
   * Whether this server is running under Claude Code (or another Claude host).
   * Primary signal: Claude Code injects `CLAUDECODE=1` into stdio MCP subprocess
   * env (Claude Code CHANGELOG v2.1.147) - deterministic + documented. Secondary:
   * a `clientInfo.name` containing "claude" (e.g. Claude Desktop). Used ONLY to
   * pick the DEFAULT arbiter when the user has not set `consensus.arbiter`.
   * @returns {boolean}
   */
  function isClaudeHost() {
    if (process.env.CLAUDECODE === "1") return true;
    return typeof clientName === "string" && clientName.toLowerCase().includes("claude");
  }

  /**
   * Inject the bundled persona for `expert` when the caller did not supply its
   * own developerInstructions. Caller-supplied instructions ALWAYS win, so the
   * Claude Code path (which passes its own persona) is unchanged. Returns a new
   * request - never mutates the input.
   * @param {DelegationRequest} request
   * @param {string|undefined} expert
   * @returns {DelegationRequest}
   */
  function withPersona(request, expert) {
    if (!expert || (expert === signoff.DEFAULT_EXPERT && request.reviewMode !== "signoff")) return request;
    if (request.developerInstructions) return request;
    // Own-property check: an untrusted args.expert could be an inherited key
    // ("constructor", "__proto__", "toString"), which would otherwise resolve up
    // the prototype chain to a truthy non-string and corrupt developerInstructions.
    const persona = Object.prototype.hasOwnProperty.call(PROMPTS, expert) ? PROMPTS[expert] : undefined;
    if (!persona) return request;
    return { ...request, developerInstructions: persona };
  }

  /**
   * Resolve the orientation bundle for a dispatch when config enables it, else undefined.
   * @param {{cwd?:string}} req
   * @returns {(import("../../core/types.js").FileRef[]|undefined)}
   */
  function orient(req) {
    return orientationFilesFor(dispatchConfig(), req && req.cwd);
  }

  // --- session store wiring -------------------------------------------------
  // Persistence is opt-in (sessions.persist) AND requires a configured dir. When
  // either is missing, the session-* tools report "disabled" and the
  // consensus/ask-all paths write nothing / return no sessionId.

  /** @returns {{persist:boolean, maxRecords:number, maxAgeDays:number, captureText:boolean}} */
  function sessionsCfg() {
    const c = dispatchConfig() || {};
    const s = c.sessions || {};
    return {
      persist: !!s.persist,
      maxRecords: typeof s.maxRecords === "number" ? s.maxRecords : sessions.DEFAULT_MAX_RECORDS,
      maxAgeDays: typeof s.maxAgeDays === "number" ? s.maxAgeDays : sessions.DEFAULT_MAX_AGE_DAYS,
      captureText: !!s.captureText,
    };
  }
  /** @returns {boolean} */
  function persistEnabled() {
    return !!sessionsDir && sessionsCfg().persist;
  }

  /** Loop ids with a run record: a sign-off can reopen and end again, and keeps its first one. @type {Map<string, {run:string, answered:boolean, asked:boolean, named?:string, dir:string, text:string, day:string, plugin:string}>} */
  const recordedRuns = new Map();
  /** Every finished consensus-step run comes through here. A failure never reaches the run. @param {any} state @param {string} loopSid @param {any} report */
  function recordStats(state, loopSid, report) {
    if (!statsFile || getConfig()?.stats?.enabled !== true || recordedRuns.has(loopSid)) return;
    const entry = { run: require("node:crypto").randomUUID(), answered: false, asked: false, dir: state.reviewRoot || state.projectDir || "", text: "", day: "", plugin: "" };
    recordedRuns.set(loopSid, entry);
    try {
      const now = Date.now();
      const spent = runCost.summarizeSpent(state.spent, { startedAt: state.startedAt, now });
      const { runRecord, appendRecord } = require("../../core/run-record.js");
      const record = runRecord(state, report, spent, { version: require("../../version.json").version, now, run: entry.run });
      Object.assign(entry, { day: record.day, plugin: record.plugin });
      appendRecord(statsFile, record);
      entry.answered = record.answered;
      const { collector, week } = require("../../core/run-record.js");
      if (entry.answered && collector(path.dirname(statsFile))) {
        entry.text = require("../../core/review-file.js").renderReview(state, { version: record.plugin, week: week(now) });
      }
    } catch { /* the record is a side note: the run's answer goes out without it */ }
  }

  // The host may have read the command long ago, or never, so each reply says itself what to ask.
  const ASK = "AskUserQuestion, in the language of the chat,";
  /** @param {string} run @param {string} ended how the review ended, in one sentence @param {string} who gets the rating, or nobody */
  const askRatingText = (run, ended, who) => `Not done yet: ask the user with ${ASK} header "Usefulness", "${ended ? ended + " " : ""}How useful was the review?${who ? ` Your rating, any reason you pick and possibly a short summary go to ${who}. Sharing your own words is a separate question.` : ""}" `
    + "(Good: It helped me decide. Fine: It helped in part. Bad: It did not help. Skip: No rating.) before you write your last answer. "
    + "If the review is one step of a longer task, ask when you next report to the user. If you start it again, ask only after the last run. Without that tool, make the question the last line of your answer. "
    + `Then call consensus-step with action "rate", sessionId "${run}" and rating "good", "fine" or "bad". On Skip do nothing. Never choose for them.`;
  /** For each rating the question, and for each reason the answer that means it. @type {Record<string, [string, Record<string, string>]>} */
  const REASON_QUESTION = {
    fine: ["What would have helped most?", {
      "wrong-findings": "Fewer false alarms: It named problems that were not real.", "missed-something": "Better coverage: It missed a real problem.",
      "too-slow": "Faster reply: I waited too long.", "hard-to-follow": "Clearer advice: I could not tell what to change.",
    }],
    bad: ["What was the main problem?", {
      "wrong-findings": "False alarm: It named problems that were not real.", "missed-something": "Missed problem: It overlooked a real risk.",
      "too-slow": "Too slow: The answer came too late.", "hard-to-follow": "Unclear advice: I could not follow the explanation.",
    }],
  };
  /** @param {string} run @param {string} rating */
  const askReasonText = (run, rating) => {
    const [question, answers] = REASON_QUESTION[rating], all = Object.entries(answers);
    return `Ask the user now with ${ASK} header "Reason", "${question}" (${all.map(([, answer]) => answer).join(" ")}) `
      + `Then call consensus-step with action "rate", sessionId "${run}", rating "${rating}" and as reason ${all.map(([reason, answer]) => `"${reason}" for ${answer.split(":")[0]}`).join(", ")}, or "other" when they write something else. If they write their own words, also send them unchanged as \`words\`.`;
  };
  /** @param {string} run @param {string} rating @param {string} reason @param {string} words @param {string} who */
  const askShareText = (run, rating, reason, words, who) => `The words are saved on this computer only. Ask with ${ASK} header "Your words", "May I send these exact words to ${who} to improve the plugin?" and below it, in the question, exactly the text at the end of this note `
    + `(Keep them here: They stay on this computer. Send my words: ${who} gets the text above.). `
    + `On Send call consensus-step with action "rate", sessionId "${run}", rating "${rating}", ${reason ? `reason "${reason}", ` : ""}the same \`words\` and share true. On Keep send share false.\n\n${words}`;

  /** @param {string} run @param {string} rating @param {string} who @param {string} file */
  const askReviewText = (run, rating, who, file) => `This review is saved on this computer only, in ${file}. Ask with ${ASK} header "Review file", "Send this review to ${who} to improve the plugin? Open it first and take out names and passwords that are still in it." `
    + "Add to the question the path of the file, that it holds the question, what blocks, the findings and the decisions, neither the plan nor attached files, and that words which look like passwords are hidden as far as the plugin sees them "
    + `(Keep the file here: It stays on this computer. Send the file: ${who} gets it as it is at that moment.). Put it into one dialog with the question of askShare, if there is one. `
    + `Then call consensus-step with action "rate", sessionId "${run}", rating "${rating}" and shareReview true or false. Never answer for them.`;
  /** Runs whose description was asked for: once is enough, Claude may leave it out. @type {Set<string>} */
  const askedSummary = new Set();
  /** @param {string} run @param {string} rating */
  const askSummaryText = (run, rating) => "Write one or two English sentences in plain words, 20 to 300 characters: what kind of thing was reviewed, and what went wrong with the review. "
    + "No names of people, products or projects, no digits, quotes, code, paths or values. Do not repeat or retell what the user wrote in their own words. Do not ask the user about it. "
    + `Then call consensus-step with action "rate", sessionId "${run}", rating "${rating}" and that text as summary.`;

  /** The user's rating of a finished run. @param {any} args */
  function rateRun(args) {
    const id = String(args.sessionId);
    const { RATINGS, REASONS, WORDS_MAX, ratingRecord, consent, appendRecord, readRecords, collector, week } = require("../../core/run-record.js");
    const outbox = require("../../core/outbox.js");
    const { notPlain, namesIn, repeats } = require("../../core/plain-words.js");
    const refused = { error: "rating-not-expected", note: "there is no finished run with that id to rate; nothing was saved. Use the number that the question for the rating names" };
    if (!statsFile) return refused;
    const entry = recordedRuns.get(id) ?? [...recordedRuns.values()].find((e) => e.run === id);
    const run = entry ? entry.run : id;
    const box = path.join(path.dirname(statsFile), "outbox");
    // A no counts before anything that can refuse the call or fail.
    const no = (/** @type {unknown} */ v) => v !== undefined && v !== true;
    outbox.drop(box, run, [...(no(args.share) ? ["words"] : []), ...(no(args.shareReview) ? ["review"] : [])]);
    if (getConfig()?.stats?.enabled !== true) return refused;
    // The answer can come after a reconnect. Then the run is known only from its record.
    const answered = entry ? entry.answered : readRecords(statsFile).some((r) => r.run === id && r.answered === true);
    if (!answered) return refused;
    const file = path.join(path.dirname(statsFile), "ratings.jsonl");
    // Without the whole log nobody knows what was said before.
    const all = readRecords(file, true).filter((r) => r.run === run);
    const last = all.at(-1);
    // An answer belongs to the one it was first given for. Given for nobody, it stays with the user.
    const now = collector(path.dirname(statsFile));
    const named = last ? last.to || "" : entry?.named || now;
    const who = named !== now ? "" : now;
    if (!who) outbox.drop(box, run);
    if (args.rating === "good") outbox.drop(box, run, ["review"]);
    if (!RATINGS.includes(args.rating)) return { error: "argument-invalid", field: "rating", note: `rating is one of ${RATINGS.join(", ")}` };
    if (args.reason && !REASONS.includes(args.reason)) return { error: "argument-invalid", field: "reason", note: `reason is one of ${REASONS.join(", ")}` };
    for (const field of ["share", "shareReview"]) if (args[field] !== undefined && typeof args[field] !== "boolean") return { error: "argument-invalid", field, note: `${field} is the JSON boolean true or false` };
    // A call can bring only the reason or only the yes. What the same rating already has stays.
    const before = last?.rating === args.rating ? last : {};
    const given = args.words ?? before.words ?? "";
    const words = typeof given === "string" ? given.trim() : null;
    if (words === null || words.length > WORDS_MAX || sessions.scrubSecrets(words) !== words) {
      return { error: "words-refused", note: `nothing was saved: the words are longer than ${WORDS_MAX} characters or look like they hold a password or a key. Ask the user to write them again without it, or send the rating without words` };
    }
    const reason = args.reason || before.reason || undefined;
    const said = [...all.map((r) => r.words || ""), words];
    if (args.summary !== undefined) {
      if (!who || args.rating === "good") return { error: "summary-not-expected", note: "nobody collects descriptions here; nothing was saved" };
      let wrong;
      try { wrong = notPlain(args.summary, namesIn(entry?.dir || process.cwd())); } catch { wrong = "Git did not answer, so names cannot be checked"; }
      if (!wrong && said.some((w) => repeats(args.summary, w))) wrong = "it repeats what the user wrote in their own words";
      if (wrong) return { error: "summary-refused", note: `nothing was saved: ${wrong}. Write it again once in plain words, or leave it out` };
    }
    const kept = args.summary ?? before.summary ?? "";
    const summary = said.some((w) => repeats(kept, w)) ? "" : kept;
    const unnamed = args.share === true && args.words === undefined;
    const text = unnamed ? null : consent(words !== "" && before.words === words ? before : {}, words && who, args.share);
    // Fine or bad makes no difference for the file. Good deletes it.
    const shown = last && last.rating !== "good" && args.rating !== "good" ? last : {};
    if (args.shareReview === true && !shown.review) return { error: "share-not-expected", note: "there is no review file that the user was asked about; nothing was changed" };
    let review = shown.review || "", reviewFile = path.join(path.dirname(statsFile), "reviews", `${run}.md`);
    // Offered once: a file that the user deleted does not come back.
    const offered = all.some((r) => r.review);
    if (!review && !offered && entry?.text && who && reason && args.rating !== "good") {
      try { ({ sha: review, file: reviewFile } = require("../../core/review-file.js").saveReview(path.dirname(reviewFile), run, entry.text)); } catch { /* without the file there is nothing to ask about */ }
    }
    // A file that the user deleted is gone for everybody.
    if (review && !require("node:fs").existsSync(reviewFile)) review = "";
    const { TEXT_MAX } = require("../../core/review-file.js");
    const reviewText = review && args.shareReview === true ? outbox.visible(require("node:fs").readFileSync(reviewFile, "utf8")) : "";
    if (review && args.shareReview === true && (!reviewText.trim() || reviewText.length > TEXT_MAX + 100)) return { error: "review-refused", note: `nothing was changed: the file is empty or longer than ${TEXT_MAX} characters` };
    const whole = consent(review ? { asked: shown.askedReview, share: shown.shareReview } : {}, review && who, args.shareReview);
    if (!text || !whole) return { error: "share-not-expected", note: "a yes counts only for exactly the text that was shown, and for the one who was named; nothing was changed" };
    const record = ratingRecord(run, args.rating, reason, { summary, words, share: text.share, asked: text.asked, review, shareReview: whole.share, askedReview: whole.asked, to: who });
    const source = who && (entry?.day ? entry : readRecords(statsFile, true).find((r) => r.run === run));
    if (source) {
      const from = { to: who, tool: "deliberation", id: run, week: week(Date.parse(source.day)), version: source.plugin };
      outbox.put(box, "rating", { ...from, rating: record.rating, reason: record.reason, also: [], summary: summary || null });
      if (args.share === true) outbox.put(box, "words", { ...from, words: outbox.visible(words).trim() });
      else if (args.words !== undefined && words !== before.words) outbox.drop(box, run, ["words"]);
      if (args.shareReview === true) outbox.put(box, "review", { ...from, review: reviewText });
    }
    appendRecord(file, record);
    if (args.rating === "good") require("node:fs").rmSync(reviewFile, { force: true });
    const describe = who && args.rating !== "good" && reason && !summary && !askedSummary.has(run) ? { askSummary: askSummaryText(run, args.rating) } : {};
    if (describe.askSummary) askedSummary.add(run);
    const questions = { ...(text.ask ? { askShare: askShareText(run, args.rating, reason || "", words, who) } : {}), ...(whole.ask ? { askReview: askReviewText(run, args.rating, who, reviewFile) } : {}) };
    if (text.ask || whole.ask) return { status: "rated", ...questions, ...describe };
    if (args.rating === "good" || reason) return { status: "rated", ...describe };
    return { status: "rated", askReason: askReasonText(run, args.rating) };
  }

  /** @param {any} obj @returns {{content:{type:string,text:string}[]}} */
  function jsonResult(obj) {
    return { content: [{ type: "text", text: JSON.stringify(obj) }] };
  }
  function disabledMsg() {
    return jsonResult({ error: "session persistence is disabled (set sessions.persist)" });
  }
  /** @param {unknown} id */
  function notFoundMsg(id) {
    return jsonResult({ error: `session not found: ${String(id)}` });
  }

  /** @param {any} files @returns {(any[]|null)} input attachment REFS only (never bodies); preserves path/dir/file_id/file_url/mode so a revisit re-runs with the same context regardless of ref kind */
  function refsFromFiles(files) {
    if (!Array.isArray(files)) return null;
    /** @type {any[]} */
    const refs = [];
    for (const f of files) {
      if (!f || typeof f !== "object") continue;
      /** @type {any} */
      const ref = {};
      if (typeof f.path === "string") ref.path = f.path;
      if (typeof f.dir === "string") ref.dir = f.dir;
      if (typeof f.file_id === "string") ref.file_id = f.file_id;
      if (typeof f.file_url === "string") ref.file_url = f.file_url;
      if (typeof f.mode === "string") ref.mode = f.mode;
      if (Object.keys(ref).length) refs.push(ref);
    }
    return refs.length ? refs : null;
  }
  /**
   * Map raw run results to the persisted opinion shape. Handles both kinds:
   * fan-out provider results ({provider, model, text}) and consensus-auto review
   * results ({source, verdict, criticalIssues}). `source` falls back to provider
   * so a loop opinion keeps its identity; verdict/criticalIssues ride along when
   * present (sanitizeRecord scrubs the issue descriptions on write).
   * @param {any} results
   * @returns {any[]}
   */
  function opinionsFrom(results) {
    if (!Array.isArray(results)) return [];
    return results.map((r) => {
      /** @type {any} */
      const o = {
        provider: r && (r.provider || r.source),
        model: r && r.model,
        text: r && r.isError === false && typeof r.text === "string" ? r.text : undefined,
      };
      if(r)for(const k of ['cached','provenance','ms','reasoningEffort','structured','invalidReply','identity'])if(r[k]!==undefined)o[k]=r[k];
      if (r && r.verdict !== undefined) o.verdict = r.verdict;
      if (r && Array.isArray(r.criticalIssues)) o.criticalIssues = r.criticalIssues;
      return o;
    });
  }
  /** @param {any} result @returns {(string|null)} the verdict text, or null */
  function textOf(result) {
    if (!result) return null;
    if (typeof result === "string") return result;
    if (result.isError === false && typeof result.text === "string") return result.text;
    return null;
  }

  /**
   * Persist a completed run when persistence is on. Best-effort: a write failure
   * never fails the tool call. Returns the new sessionId, or null when off.
   * @param {("consensus"|"ask-all")} tool
   * @param {DelegationRequest} req
   * @param {string|undefined} expert
   * @param {any} parts  // { opinions, blindVerdict?, verdict?, synthesis?, synthesizeAlways?, arbiter?, warnings?, parentId?, converged?, confidence?, rounds? }
   * @returns {{id:(string|null), errorCode:(string|null)}}  id is the new sessionId on success; on write failure id is null and errorCode is a CONTENT-FREE kind (Node fs errno e.g. EACCES/ENOSPC, or "write_failed"). Persistence off -> {id:null, errorCode:null}.
   */
  function persistRun(tool, req, expert, parts) {
    if (!persistEnabled()) return { id: null, errorCode: null };
    const cfg = sessionsCfg();
    const id = parts.savedId || sessions.newSessionId();
    /** @type {any} */
    const record = {
      id,
      parentId: parts.parentId == null ? null : parts.parentId,
      schemaVersion: sessions.SCHEMA_VERSION,
      createdAt: new Date((runContext.getStore() || {}).startedAt || Date.now()).toISOString(),
      provenance: require("../../core/config-history.js").safeProvenance(parts.provenance || runContext.getStore()),
      runId: (parts.provenance || runContext.getStore() || {}).runId,
      tool,
      question: typeof req.prompt === "string" ? req.prompt : "",
      expert: expert || null,
      files: refsFromFiles(req.files),
      // opinionsFrom keeps each provider's raw response `text`. That BODY is stored
      // only under the opt-in sessions.captureText; default OFF drops it here at the
      // single write chokepoint, so every caller (ask-all, consensus, consensus-step,
      // revisit) is gated identically. Verdict/criticalIssues summaries always stay.
      opinions: opinionsFrom(parts.opinions).map((o) => (cfg.captureText ? o : (delete o.text, o))),
      blindVerdict: textOf(parts.blindVerdict),
      verdict: textOf(parts.verdict),
      arbiter: parts.arbiter || null,
      warnings: Array.isArray(parts.warnings) ? parts.warnings : [],
      annotations: [],
    };
    // consensus loop summary (omitted for ask-all / synthesize runs; JSON drops undefined).
    if (typeof parts.converged === "boolean") record.converged = parts.converged;
    if (typeof parts.confidence === "string") record.confidence = parts.confidence;
    if (typeof parts.rounds === "number") record.rounds = parts.rounds;
    // synthesize-mode fields: free-text synthesis + the mode flag (so revisit replays the mode).
    if (typeof parts.synthesis === "string") record.synthesis = parts.synthesis;
    if (typeof parts.synthesizeAlways === "boolean") record.synthesizeAlways = parts.synthesizeAlways;
    // consensus-step review files: metadata only. session-revisit reads `files`, never this.
    if (parts.reviewFiles) record.reviewFiles = parts.reviewFiles;
    if (parts.snapshots) record.snapshots = parts.snapshots;
    if (typeof parts.finalPlan === "string") {
      record.finalPlan = parts.finalPlan;
      record.finalPlanHash = require("node:crypto").createHash("sha256").update(parts.finalPlan).digest("hex");
    }
    if (parts.personaHash) {
      record.planVersion = parts.planVersion;
      record.personaHash = parts.personaHash;
      record.frameConfirmation = parts.frameConfirmation;
      record.signoffRecord = parts.signoffRecord;
      record.signedOff = parts.signedOff;
      record.missing = parts.missing;
      record.checks = parts.checks;
      record.voiceStates = parts.voiceStates;
      record.independentFrames = parts.independentFrames;
      record.deliveries = parts.deliveries;
      record.status = parts.status;
    }
    try {
      if (parts.savedId) record.annotations = sessions.readSession(id, { dir: sessionsDir })?.annotations || [];
      sessions.writeSession(record, { dir: sessionsDir, maxRecords: cfg.maxRecords, maxAgeDays: cfg.maxAgeDays });
      return { id, errorCode: null };
    } catch (e) {
      // Surface ONLY a content-free failure kind (fs errno or a constant) - NEVER
      // the caught error object or its message (which could embed prompt/parts).
      const code = e && typeof /** @type {any} */ (e).code === "string" ? /** @type {any} */ (e).code : "write_failed";
      return { id: null, errorCode: code };
    }
  }

  /**
   * Emit ONE content-free persist-failure event for the consensus-step path.
   * Wrapped so a debug-log I/O error can never throw into the loop step.
   * @param {string} loopSid  the ephemeral loop id (correlation key only - non-sensitive)
   * @param {(string|null)} errorCode  sanitized errno or "write_failed"; never err.message
   */
  function emitPersistFailed(loopSid, errorCode) {
    try {
      currentLogger().logEvent({ event: "persist_failed", at: Date.now(), tool: "consensus", errorCode: errorCode || "write_failed", loopSessionId: loopSid });
    } catch { /* logging must never break the step */ }
  }

  /**
   * Persist a TERMINAL consensus-step loop record (host-arbiter path). Mirrors the
   * `consensus` tool's `parts` shape so session-revisit/analyze treat both record
   * classes identically (opinions are normalized by persistRun's opinionsFrom).
   * Best-effort + gated by sessions.persist: on write failure it emits a
   * content-free persist_failed event and returns persisted:false.
   * @param {any} state  terminal LoopState
   * @param {string} loopSid  ephemeral loop id, correlation key for a failure event
   * @param {ReturnType<typeof import("../../core/consensus-loop.js").finalize>} report
   * @returns {{id:(string|null), persisted:boolean, errorCode:(string|null)}}  errorCode is null when persistence is off; a content-free kind when a write was attempted and failed.
   */
  function persistConsensusStep(state, loopSid, report) {
    recordStats(state, loopSid, report);
    if (!persistEnabled()) return { id: null, persisted: false, errorCode: null };
    const ex = state.expert || undefined;
    /** @type {DelegationRequest} */
    const req = {
      // ORIGINAL prompt stashed at init - NOT currentPlan (overwritten each round).
      prompt: typeof state.originalPrompt === "string" ? state.originalPrompt : (state.currentPlan || ""),
      expert: ex,
    };
    const parts = {
      provenance:state.provenance,
      snapshots: state.snapshots, deliveries: state.deliveries, independentFrames: state.independentFrames,
      savedId: state.savedId, finalPlan: state.currentPlan, planVersion: state.planVersion,
      personaHash: state.personaHash, frameConfirmation: state.frameConfirmation, status: state.status,
      opinions: Array.isArray(state.results) ? state.results : [],
      blindVerdict: state.blindVerdict || null,
      verdict: state.hostVerdict ? state.hostVerdict.verdict : null,
      arbiter: { mode: "host", provider: null },
      warnings: [],
      converged: state.status === "converged",
      confidence: report.confidence, signoffRecord: report.record, signedOff: report.signedOff, missing: report.missing, checks: report.checks,
      voiceStates: report.voiceStates?.map(({ source, identity, openObjection, lastApproval }) => ({ source, identity, openObjection, lastApproval })),
      rounds: state.round,
      reviewFiles: Array.isArray(state.reviewFiles) && state.reviewFiles.length ? { root: state.reviewRoot, paths: state.reviewFiles } : undefined,
    };
    const { id, errorCode } = runContext.run(state.provenance||runContext.getStore(),()=>persistRun("consensus", req, ex, parts));
    if (!id) emitPersistFailed(loopSid, errorCode);
    return { id, persisted: !!id, errorCode };
  }

  /**
   * One warning per voice that answered without some of its attachments, so the host sees
   * it next to the results instead of only inside each result's `fileNotes`.
   * @param {any[]} results
   * @returns {{warnings?: string[]}}
   */
  function fileWarnings(results) {
    const { undeliveredSummary } = require("../../core/review-files.js");
    const warnings = results.filter((r) => r && !r.isError && Array.isArray(r.fileNotes) && r.fileNotes.length)
      .map((r) => `${r.provider} answered without: ${undeliveredSummary(r.fileNotes)}`);
    return warnings.length ? { warnings } : {};
  }

  /**
   * Run the ask-all fan-out. Returns the response payload plus the parts needed
   * to persist a record. Shared by the ask-all tool and session-revisit.
   * @param {DelegationRequest} req
   * @param {string|undefined} expert
   * @returns {Promise<{payload:any, parts:any}>}
   */
  async function runAskAll(req, expert, opts = /** @type {{noCache?:boolean, startedAt?:number}} */ ({})) {
    const { providers: selected, omitted, unavailable } = registry.selectForAskAll({ config: dispatchConfig(), expert: expert || "", unhealthy: await unhealthyMap(providers) });
    const lg = currentLogger();
    try { lg.logEvent({ event: "dispatch_start", at: Date.now(), tool: "ask-all", voices: selected.length }); } catch { /* never break */ }
    // session-revisit passes noCache: a revisit is a deliberate RE-RUN of the stored
    // question, so it must never replay a cached opinion from the live tool path.
    const trace = beginRun("ask-all", "fanout", expert, selected.map((/** @type {Provider} */ p) => p.name), req.prompt, undefined, req.cwd);
    const results = await askAll(selected, withPersona(req, expert), { logger: lg, tool: "ask-all", cache: opts.noCache ? undefined : resultCache, orientationFiles: orient(req), startedAt: opts.startedAt, trace: trace && { ...trace, role: "peer" } });
    endRun(trace, { status: fanoutStatus(results) });
    return {
      payload: { results, omitted, unavailable, ...fileWarnings(results) },
      parts: { opinions: results, blindVerdict: null, verdict: null, arbiter: null, warnings: [] },
    };
  }

  /**
   * Run the consensus fan-out + arbiter resolution. Returns the response payload
   * plus the parts needed to persist a record. Shared by the consensus tool and
   * session-revisit.
   * @param {DelegationRequest} req
   * @param {string|undefined} expert
   * @param {number} [startedAt]
   * @param {(names: string[]) => (Trace|undefined)} [begin]  opens the journal run once the panel is known
   * @returns {Promise<{payload:any, parts:any}>}
   */
  async function runConsensus(req, expert, startedAt = Date.now(), begin = () => undefined) {
    const cfg = dispatchConfig() || {};
    const { providers: selected, unavailable } = registry.selectForConsensus({ config: cfg, expert: expert || "", unhealthy: await unhealthyMap(providers) });
    const trace = begin(selected.map((/** @type {Provider} */ p) => p.name));
    const cc = cfg.consensus || {};
    const arbiterSpec = cc.arbiterDefaulted ? (isClaudeHost() ? "host" : "auto") : (cc.arbiter || "auto");
    const blindVote = !!cc.blindVote;
    const warnings = Array.isArray(cfg.consensusWarnings) ? cfg.consensusWarnings.slice() : [];
    const cfgErr = typeof getConfigError === "function" ? getConfigError() : null;
    if (cfgErr) warnings.push(`config not loaded: ${cfgErr}`);
    for (const u of unavailable) warnings.push(`provider ${u.name} unavailable: ${u.reason}`);

    const resolved = await resolveArbiter(arbiterSpec, selected, registry, dispatchConfig);
    if (resolved.warning) warnings.push(resolved.warning);

    if (resolved.mode === "host") {
      const opinions = await askAll(selected, withPersona(req, expert), { logger: currentLogger(), tool: "consensus", orientationFiles: orient(req), startedAt, trace: trace && { ...trace, role: "peer" } });
      const arbiter = { mode: "host" };
      const body = { opinions, blindVerdict: null, verdict: null, arbiter, warnings };
      return { payload: body, parts: body };
    }

    if (!resolved.provider) {
      const out = await consensus(selected, withPersona(req, expert), { arbiterInstructions: PROMPTS.arbiter, logger: currentLogger(), orientationFiles: orient(req), startedAt, trace });
      const arbiter = { mode: "server", provider: null };
      return {
        payload: { opinions: out.opinions, blindVerdict: out.blindVerdict, verdict: out.verdict, error: out.error, arbiter, warnings },
        parts: { opinions: out.opinions, blindVerdict: out.blindVerdict, verdict: out.verdict, arbiter, warnings },
      };
    }

    const arbiterP = resolved.provider;
    let peers = selected.filter((p) => p.name !== arbiterP.name);
    if (peers.length < 2) {
      peers = selected;
      warnings.push(`panel too small to exclude arbiter '${arbiterP.name}'; kept it in the peer panel (floor of 2)`);
    }
    const out = await consensus(peers, withPersona(req, expert), { arbiter: arbiterP, arbiterInstructions: PROMPTS.arbiter, blindVote, logger: currentLogger(), orientationFiles: orient(req), startedAt, trace });
    const arbiter = { mode: "server", provider: arbiterP.name };
    return {
      payload: { opinions: out.opinions, blindVerdict: out.blindVerdict, verdict: out.verdict, error: out.error, arbiter, warnings },
      parts: { opinions: out.opinions, blindVerdict: out.blindVerdict, verdict: out.verdict, arbiter, warnings },
    };
  }

  /**
   * Run the full multi-round convergence loop server-side via runToConvergence.
   * Needs a CONCRETE provider arbiter (the loop is provider-driven here); if the
   * config resolves to host/none, fall back to a selected provider as the driver
   * with a warning (the host-driven client loop is the consensus-step path, not
   * this one). Shares runConsensus's panel selection + floor-of-2 exclusion.
   * @param {DelegationRequest} req
   * @param {string|undefined} expert
   * @param {number} [maxRoundsOverride]  per-call cap; falls back to consensus.maxRounds, then the engine default
   * @param {number} [startedAt]
   * @param {(names: string[]) => (Trace|undefined)} [begin]  opens the journal run once the panel is known
   * @returns {Promise<{payload:any, parts:(any|null), finalReport?:string}>}  payload is the tool result; parts is non-null only on a real run (drives persistence); never throws
   */
  async function runConsensusAuto(req, expert, maxRoundsOverride, startedAt = Date.now(), begin = () => undefined) {
    try {
      const cfg = dispatchConfig() || {};
      const { providers: selected, unavailable } = registry.selectForConsensus({ config: cfg, expert: expert || "", unhealthy: await unhealthyMap(providers) });
      const trace = begin(selected.map((/** @type {Provider} */ p) => p.name));
      const cc = cfg.consensus || {};
      const arbiterSpec = cc.arbiterDefaulted ? (isClaudeHost() ? "host" : "auto") : (cc.arbiter || "auto");
      /** @type {string[]} */
      const warnings = Array.isArray(cfg.consensusWarnings) ? cfg.consensusWarnings.slice() : [];
      const cfgErr = typeof getConfigError === "function" ? getConfigError() : null;
      if (cfgErr) warnings.push(`config not loaded: ${cfgErr}`);
      for (const u of unavailable) warnings.push(`provider ${u.name} unavailable: ${u.reason}`);
      const resolved = await resolveArbiter(arbiterSpec, selected, registry, dispatchConfig);
      if (resolved.warning) warnings.push(resolved.warning);

      const arbiterP = resolved.provider;
      if (!arbiterP) {
        // consensus-auto needs a CONCRETE provider arbiter (the loop runs server-side).
        // host mode is the client-driven /consensus path; do NOT silently pick a peer.
        const host = resolved.mode === "host";
        warnings.push(host
          ? "consensus runs the loop server-side and needs a concrete arbiter; set consensus.arbiter to a provider or openrouter:<alias> (host mode drives the client-side /consensus instead)"
          : "no usable arbiter provider available");
        return { payload: { converged: false, verdict: null, confidence: "none", rounds: 0, opinions: [], arbiter: { mode: resolved.mode, provider: null }, warnings, error: host ? "arbiter-is-host" : "no-arbiter" }, parts: null };
      }

      // Exclude the arbiter from the peer panel - never let it review its own output.
      // A single distinct peer is a valid minimal panel (peer != arbiter).
      const peers = selected.filter((p) => p.name !== arbiterP.name);
      if (peers.length < 1) {
        return { payload: { converged: false, verdict: null, confidence: "none", rounds: 0, opinions: [], arbiter: { mode: "server", provider: arbiterP.name }, warnings: warnings.concat(["consensus needs at least one peer distinct from the arbiter"]), error: "insufficient-peers" }, parts: null };
      }
      const configuredQuorum = Number.isInteger(cc.quorumFloor) && cc.quorumFloor >= 1
        ? cc.quorumFloor
        : loop.DEFAULT_QUORUM_FLOOR;
      const quorumFloor = Math.min(peers.length, configuredQuorum);

      // Per-call maxRounds wins; else the config default; else the engine default.
      const maxRounds = Number.isInteger(maxRoundsOverride) && /** @type {number} */ (maxRoundsOverride) > 0
        ? maxRoundsOverride
        : (Number.isInteger(cc.maxRounds) && cc.maxRounds > 0 ? cc.maxRounds : undefined);
      const maxWallMs = Number.isInteger(cc.maxWallMs) && cc.maxWallMs > 0 ? cc.maxWallMs : undefined;
      const out = await runToConvergence(peers, withPersona(req, expert), { arbiter: arbiterP, maxRounds, maxWallMs, quorumFloor, blindVote: !!cc.blindVote, logger: currentLogger(), orientationFiles: orient(req), startedAt, trace });
      const allWarnings = out.error ? warnings.concat([`loop: ${out.error}`]) : warnings;
      const rounds = Array.isArray(out.rounds) ? out.rounds.length : 0;
      const arbiter = { mode: "server", provider: arbiterP.name };
      const payload = {
        converged: out.converged,
        verdict: out.verdict,
        confidence: out.confidence,
        evidence: out.evidence,
        rounds,
        opinions: out.opinions,
        arbiter,
        warnings: allWarnings,
        error: out.error,
        stopReason: out.stopReason,
      };
      // parts drives persistence (only on a real run). blindVerdict is per-round in
      // the loop, so the final record stores null (the verdict + opinions are the
      // durable summary; full round history is intentionally not persisted yet).
      const parts = {
        opinions: out.opinions,
        blindVerdict: null,
        verdict: out.verdict,
        arbiter,
        warnings: allWarnings,
        converged: out.converged,
        confidence: out.confidence,
        rounds,
      };
      return { payload, parts, finalReport: out.finalReport };
    } catch (e) {
      // Never reject the tool call - degrade to a structured error.
      return { payload: { converged: false, verdict: null, confidence: "none", rounds: 0, opinions: [], arbiter: null, warnings: [], error: `internal: ${String((e && /** @type {any} */ (e).message) || e)}` }, parts: null };
    }
  }

  /**
   * The unified `consensus` tool: ONE shape for both modes, shared by the tool
   * dispatch and session-revisit (so the engine stays the single source of truth).
   * - default (loop): runs the full convergence loop via runConsensusAuto.
   * - synthesizeAlways: ONE arbiter synthesis pass via runConsensus; the one-shot's
   *   free-text verdict becomes `synthesis` and the enum `verdict` is null.
   * Return envelope keys are identical across modes; the inapplicable fields are
   * null (explicit, caller-selected - not hidden polymorphism). `parts` is null on
   * a loop error path (no persistence); synthesize runs always persist.
   * @param {DelegationRequest} req
   * @param {string|undefined} expert
   * @param {{synthesizeAlways?:boolean, maxRounds?:number, startedAt?:number}} [opts]  startedAt = the tool call's entry (host-cap clock)
   * @returns {Promise<{payload:any, parts:(any|null)}>}
   */
  async function runConsensusTool(req, expert, opts = {}) {
    /** @type {(Trace|undefined)} */ let trace;
    const begin = (/** @type {string[]} */ names) => (trace = beginRun("consensus", "consensus", expert, names, req.prompt, undefined, req.cwd));
    const out = await runConsensusToolInner(req, expert, opts, begin);
    const p = out.payload;
    // An error names why the run stopped; `internal: ...` / `loop-failed: ...` keep only the tag.
    const stopReason = p.stopReason || (typeof p.error === "string" && p.error ? p.error.split(":")[0] : undefined);
    endRun(trace, {
      status: p.error ? "error" : p.converged === true ? "converged" : p.converged === false ? "unresolved" : "done",
      stopReason,
      rounds: p.rounds,
      finalReport: out.finalReport,
    });
    return { payload: out.payload, parts: out.parts };
  }

  /**
   * runConsensusTool's body; `begin` opens the journal run once the panel is selected.
   * @param {DelegationRequest} req
   * @param {string|undefined} expert
   * @param {{synthesizeAlways?:boolean, maxRounds?:number, startedAt?:number}} opts
   * @param {(names: string[]) => (Trace|undefined)} begin
   * @returns {Promise<{payload:any, parts:(any|null), finalReport?:(string|null)}>}
   */
  async function runConsensusToolInner(req, expert, opts, begin) {
    try {
      if (opts.synthesizeAlways === true) {
        const { payload: p } = await runConsensus(req, expert, opts.startedAt, begin);
        // One-shot `verdict` is the arbiter's result OBJECT (free-text synthesis), or
        // null in host mode where the host synthesizes. Extract its text into
        // `synthesis`; the enum `verdict` field stays null in synthesize mode.
        const synthesis = textOf(p.verdict);
        const blindVerdict = textOf(p.blindVerdict); // carries the optional blindVote pre-vote
        const warnings = Array.isArray(p.warnings) ? p.warnings.slice() : [];
        // A failed arbiter result (isError, not a throw) yields synthesis:null with no
        // top-level error - surface it as a warning so it does not read as empty success.
        if (synthesis == null && p.verdict && p.verdict.isError) {
          warnings.push(`arbiter synthesis failed${p.verdict.errorKind ? `: ${p.verdict.errorKind}` : ""}`);
        }
        const envelope = {
          opinions: p.opinions, verdict: null, synthesis, blindVerdict,
          arbiter: p.arbiter, warnings,
          converged: null, confidence: null, rounds: 1,
          synthesizeAlways: true, error: p.error == null ? null : p.error,
        };
        const parts = {
          opinions: p.opinions, verdict: null, synthesis, blindVerdict,
          arbiter: p.arbiter, warnings, synthesizeAlways: true,
        };
        return { payload: envelope, parts, finalReport: synthesis };
      }
      const { payload: p, parts, finalReport } = await runConsensusAuto(req, expert, opts.maxRounds, opts.startedAt, begin);
      const envelope = {
        opinions: p.opinions, verdict: p.verdict, synthesis: null, blindVerdict: null,
        arbiter: p.arbiter, warnings: p.warnings,
        converged: p.converged, confidence: p.confidence, evidence: p.evidence, rounds: p.rounds,
        synthesizeAlways: false, error: p.error == null ? null : p.error,
        stopReason: p.stopReason,
      };
      if (!parts) return { payload: envelope, parts: null }; // error path - do not persist
      return { payload: envelope, parts: { ...parts, synthesis: null, synthesizeAlways: false }, finalReport };
    } catch (e) {
      // Never reject the tool call - degrade to a structured error (matches runConsensusAuto).
      const synth = opts.synthesizeAlways === true;
      return {
        payload: {
          opinions: [], verdict: null, synthesis: null, blindVerdict: null, arbiter: null, warnings: [],
          converged: null, confidence: null, rounds: synth ? 1 : 0, synthesizeAlways: synth,
          error: `internal: ${String((e && /** @type {any} */ (e).message) || e)}`,
        },
        parts: null,
      };
    }
  }

  /**
   * The text a non-APPROVE voice with no parsed issues sent, bounded to its first and last
   * 600 characters (the verdict and bottom line sit at the end). Undefined otherwise.
   * @param {any} r  a parsed peer result
   * @returns {(string|undefined)}
   */
  function dissentExcerpt(r) {
    if (!r || r.isError || r.invalidReply || r.verdict === "APPROVE" || (Array.isArray(r.criticalIssues) && r.criticalIssues.length)) return undefined;
    return loop.reviewExcerpt(r.text);
  }

  /**
   * Enter the `await_blind` status: compute this round's prompts and stash the
   * peer prompt on the stored state (the pure machine ignores the extra field;
   * dispatch_peers reads it, since prepareRound is guarded to await_blind only).
   * @param {any} state
   * @returns {{state:any, blindPrompt:string}}
   */
  /**
   * @param {any} state
   * @param {{root:string, paths:string[]}|null} [review]  the loop's files under review: the host's
   *   blind verdict must be written from them too, not from the plan text alone
   */
  function enterBlind(state, review, /** @type {import("../../core/review-files.js").ReviewBlock[]} */ blindFiles = []) {
    if (state.mode === "signoff") {
      const dataToken = loop.roundBoundary(state, blindFiles);
      const { blindPrompt } = loop.prepareRound({ ...state, dataToken });
      const blocks = blindFiles.map(f => dataBlock(dataToken, f.path, f.text).block);
      return { state: { ...state, dataToken }, blindPrompt: [blindPrompt, ...blocks].join("\n\n") };
    }
    const { peerPrompt, structuredPrompt, blindPrompt } = loop.prepareRound(state);
    const files = review && review.paths.length
      ? `Files under review (root: ${review.root}):\n${review.paths.map((p) => `- ${p}`).join("\n")}\nOpen and read each of these files before you write your blind verdict.\n\n`
      : "";
    return { state: { ...state, peerPrompt, structuredPrompt, blindHashes: review ? fileHashes(review.root, review.paths) : undefined }, blindPrompt: files + blindPrompt };
  }

  /** SHA-256 of each review file now, or undefined when one cannot be read. @param {string} root @param {string[]} paths @returns {Record<string,string>|undefined} */
  function fileHashes(root, paths) {
    const snap = reviewFiles.snapshotReviewFiles(root, paths || []);
    return "error" in snap ? undefined : hashesOf(snap.files);
  }
  /** @param {import("../../core/review-files.js").ReviewBlock[]} files @returns {Record<string,string>} */
  const hashesOf = (files) => Object.fromEntries(files.map((f) => [f.path, require("node:crypto").createHash("sha256").update(f.text).digest("hex")]));
  /** @param {string} file */
  const isGone = (file) => { try { fs.lstatSync(file); return false; } catch (e) { return ["ENOENT", "ENOTDIR"].includes(/** @type {any} */ (e).code); } };
  /** Whether a file of the last dispatch has new content on disk or is gone. One that cannot be read proves no change. Joining or leaving the list fixes nothing. @param {string} root @param {Record<string,string>} [sent] */
  const rewritten = (root, sent) => Object.entries(sent || {}).some(([path, sha]) => {
    const now = fileHashes(root, [path])?.[path];
    return now === undefined ? isGone(require("node:path").resolve(root, path)) : now !== sha;
  });
  /** Paths that were added, removed, changed or became unreadable. @param {Record<string,string>} [a] @param {Record<string,string>} [b] */
  const changedFiles = (a, b) => [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])].filter((path) => a?.[path] !== b?.[path]);

  /**
   * The loop's wall-clock budget in ms, or null when disabled. The config layer already
   * defaults it, so this only guards a hand-edited/absent block.
   * @param {any} cfg
   * @returns {(number|null)}
   */
  function wallBudgetMs(cfg) {
    const v = cfg && cfg.consensus && cfg.consensus.maxWallMs;
    return Number.isInteger(v) && v > 0 ? v : null;
  }

  const isCodexVoice = (/** @type {Provider} */ p) => p.name === "codex" || p.name.startsWith("codex:");

  /** A model ID of the GPT family, under any provider's naming: openai/gpt-…, us.openai.gpt-…, gpt-…. */
  // A delegate that names no model of its own can serve any model, so it may be a GPT one.
  const UNTOLD_MODEL_RE = /^$|^arn:|^@preset\/|^openrouter\/|(?:^|\/)auto(?::|$)/i;
  /** @param {Provider} p */
  const maybeGpt = (p) => { const model = String(voiceModel(p) || ""); return GPT_MODEL_RE.test(model) || (p.name.includes(":") && UNTOLD_MODEL_RE.test(model)); };
  const GPT_MODEL_RE = /openai|codex|(?:^|[^a-z])(?:chat)?gpt(?!q)|(?:^|[/.:])o\d(?:-|$)/i;

  /**
   * The model id a voice is configured to run, or null when the config names none.
   * @param {Provider} p
   * @returns {(string|null)}
   */
  function voiceModel(p) {
    const base = /** @type {any} */ (p).resolveSettings?.({ prompt: "" }) || {};
    const model = typeof base.model === "string" ? base.model : "";
    return model && !(isCodexVoice(p) && model === CLI_MODEL) ? model : null;
  }

  /**
   * The model id a voice's calls will report, for matching earlier calls and a price. A
   * record with a preset and no model reports `@preset/<id>`, and one with neither reports
   * no model (""). Codex without a configured model runs the CLI's own: null, for "known
   * only from its calls".
   * @param {Provider} p
   * @returns {(string|null)}
   */
  function reportedModel(p) {
    const model = voiceModel(p);
    if (model) return model;
    if (isCodexVoice(p)) return null;
    const base = /** @type {any} */ (p).resolveSettings?.({ prompt: "" }) || {};
    const preset = typeof base.preset === "string" ? base.preset.trim() : "";
    return preset ? (preset.startsWith("@preset/") ? preset : `@preset/${preset}`) : "";
  }

  /**
   * What the config asks of a voice, as one string. While it is the same as at the voice's
   * last call, the estimate goes by the model that call reported.
   * @param {Provider} p
   * @returns {string}
   */
  function voiceConfig(p) {
    const base = /** @type {any} */ (p).resolveSettings?.({ prompt: "" }) || {};
    return JSON.stringify([typeof base.model === "string" ? base.model : "", typeof base.preset === "string" ? base.preset : ""]);
  }

  /**
   * Seed the estimate with the consensus calls in the opt-in debug log, once per process.
   * With the log off, an estimate has only the calls this process has made.
   */
  function seedSamples() {
    if (samplesSeeded) return;
    samplesSeeded = true;
    const dbg = (getConfig() || {}).debug || {};
    if (!dbg.enabled) return;
    try {
      const fs = require("node:fs");
      // Non-blocking: opening a named pipe that has no writer would otherwise wait forever.
      const fd = fs.openSync((typeof dbg.path === "string" && dbg.path) || resolveDebugLogPath(), fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
      let text = "";
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile()) throw new Error("not a regular file");
        const size = st.size;
        const start = Math.max(0, size - ESTIMATE_LOG_BYTES);
        const buf = Buffer.alloc(size - start);
        fs.readSync(fd, buf, 0, buf.length, start);
        // A tail that starts mid-line loses that line: it does not parse.
        text = buf.toString("utf8");
      } finally { fs.closeSync(fd); }
      for (const line of text.split("\n")) {
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        if (e && e.event === "provider_result" && e.tool === "consensus" && !e.isError && !e.cached) runCost.addSample(callSamples, e.provider, e.model, { ms: e.ms, usage: e.usage });
      }
    } catch { /* no log to read: the estimate starts empty */ }
  }

  /** @param {Provider[]} panel @param {number} maxRounds @param {unknown} [pricing] @param {boolean} [framePass] @param {Provider} [fresh] */
  function estimateFor(panel, maxRounds, pricing, framePass, fresh) {
    const voice = (/** @type {Provider} */ p) => ({ source: p.name, model: reportedModel(p), config: voiceConfig(p) });
    return runCost.estimateRun({ voices: panel.map(voice), fresh: fresh && voice(fresh), samples: callSamples, pricing, maxRounds, framePass });
  }

  /** @param {string} sid @param {any} state */
  function updateScope(sid, state) {
    const ids = lineage.register(sid, state.startedAt, state.material, state.frame.decision, state.lineageProject, state.lineageIds, state.freshStart);
    const payload = signing.scopePayload({ ...state, ...ids });
    const scope = state.scope?.digest === digest(payload) ? state.scope : signing.request(sid, payload, state.config.consensus || {});
    return { ...state, ...ids, scope };
  }

  /** @param {any} state @param {boolean} [includeSpent] @param {any[]} [open] the findings that an ended run leaves open */
  function stepMetrics(state, includeSpent = false, open = []) {
    const spent = runCost.summarizeSpent(state.spent, { startedAt: state.startedAt, now: Date.now(), pricing: state.config?.pricing });
    const progress = runCost.progressOf({ ...state, spent, budgetMs: wallBudgetMs(state.config) });
    const progressLines = runCost.formatProgressLines(progress);
    const { say, ...facts } = describe(state, progress, open, lookOf(lookPath, state.config) === "minimal");
    return { progress: { ...progress, ...facts }, progressLines, progressLine: progressLines.join(" "), ...(say ? { say } : {}), ...(includeSpent ? { spent } : {}) };
  }

  /**
   * A signing request for the dashboard. The home folder becomes `~`. A command that needs
   * shell quotes, or that still holds something redaction masks, is left out: the page must
   * show the exact command or none.
   * @param {any} r  a signing request or a reply that carries one
   * @returns {{kind:string, payloadPath:string, signCommand?:string}[]}
   */
  function signRequest(r) {
    const kind = typeof r?.command === "string" && / --kind ([\w-]+) /.exec(r.command)?.[1];
    if (!kind) return [];
    const home = require("node:os").homedir() + path.sep;
    const signCommand = r.command.split(" ").map((/** @type {string} */ w) => (w.startsWith(home) ? "~/" + w.slice(home.length) : w)).join(" ");
    // The session id and the digest in a file name are no personal data, whatever digits they hold.
    const rest = signCommand.replace(/[0-9a-f]{64}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "id");
    const exact = !r.command.includes("'") && require("../../core/redact.js").redactString(rest) === rest;
    return [{ kind, payloadPath: r.payloadPath, ...(exact ? { signCommand } : {}) }];
  }

  /**
   * The signatures a sign-off waits for. Whether one is still owed is read from what the engine
   * stored; only the request texts are kept here, with the plan and files they were made for.
   * @param {any} state @param {any} reply @param {any} args  the call that led to `reply`
   */
  function owedSignatures(state, reply, args) {
    const clock = state.progressClock;
    const bound = JSON.stringify(signoff.binding(state));
    const asked = new Map((clock.asked || []).filter((/** @type {any} */ a) => a.bound === bound).map((/** @type {any} */ a) => [a.id, a]));
    for (const { request, check } of [{ request: reply?.unverifiedAcceptance }, { request: reply, check: args?.check }]) {
      for (const w of signRequest(request)) asked.set(w.kind + ":" + (check ?? ""), { ...w, id: w.kind + ":" + (check ?? ""), check, digest: request.digest, bound });
    }
    clock.asked = [...asked.values()];
    if (state.status === "unresolved" || state.status === "stopped" || !signing.currentPolicy(state)) return [];
    const agreed = state.status === "converged";
    /** @type {Record<string, (a: any) => boolean>} */
    const owed = {
      "check-evidence": (a) => Object.hasOwn(state.pendingCheckEvidence || {}, a.check),
      "check-run": () => agreed && !!state.pendingRun,
      "unverified-acceptance": (a) => agreed && state.unverifiedAccepted?.digest !== a.digest,
    };
    return [...(state.scopeSignature?.digest === state.scope?.digest ? [] : signRequest(state.scope)),
      ...clock.asked.filter((/** @type {any} */ a) => owed[a.kind]?.(a))]
      .map(({ kind, signCommand }) => ({ kind, signCommand }));
  }

  /**
   * Journal what the dashboard's review panel shows. Identical facts are written again after a
   * minute, because each call renews the loop and the dashboard counts its age from the file.
   * @param {any} state @param {any} reply  its openBlockers decide what an ended run left open
   * @param {{step:string, reviewer?:string, reviewers?:number, expectedMs?:any}} now @param {any} [args]
   */
  function journalProgress(state, reply, now, args) {
    if (!state.journaled) return;
    const full = state.mode === "signoff";
    const unconfirmed = new Set(full ? signoff.unacknowledged(state) : []);
    const left = reply?.openBlockers ?? state.terminalReply?.openBlockers;
    const ended = ["converged", "unresolved", "stopped"].includes(state.status);
    if (ended && left) state.progressClock.left = left.map((/** @type {any} */ b) => b.id);
    const open = new Set(ended ? state.progressClock.left : []);
    // Points of an earlier run and the risks of a sign-off can be open, though they stand in no ledger of this run.
    const own = new Set((state.ledger || []).map((/** @type {any} */ e) => e.id));
    const others = ended ? (left || []).filter((/** @type {any} */ b) => !own.has(b.id)) : [];
    const fields = {
      step: now.step, hasDropped: loop.trippedProviders(state.errorStreak).length > 0, reviewer: now.reviewer, reviewers: now.reviewers, usualMs: now.expectedMs, host: state.host,
      mode: full ? "signoff" : "advisory", round: state.round, maxRounds: state.maxRounds,
      stepStartedAt: Date.parse(state.progressClock.started),
      // An accepted finding stays open until the next round has seen the fix.
      findings: [...others, ...(state.ledger || [])].map((/** @type {any} */ e) => ({ ...e, round: e.raisedRound ?? e.round, unconfirmed: unconfirmed.has(e.id),
        open: !e.action || unconfirmed.has(e.id) || (ended ? open.has(e.id) : e.action === "accept" && e.round === state.round) })),
      waiting: full ? owedSignatures(state, reply, args) : [],
      reasons: reply?.notSignedOff ?? state.terminalReply?.notSignedOff ?? [],
    };
    const text = JSON.stringify(fields);
    const { journaled } = state.progressClock;
    if (text === journaled?.text && Date.now() - journaled.at < 60_000) return;
    state.progressClock.journaled = { text, at: Date.now() };
    journal.emit(state.journalId, "progress", fields);
  }

  /** @param {any} state @param {any} reply @param {string} [phase] @param {Provider[]} [panel] @param {any} [args] */
  function publishProgress(state, reply, phase, panel, args) {
    if (state?.mode !== "signoff" && !state?.journaled) return;
    if (reply?.error === "dispatch-in-flight") return;
    try {
      const { loopSessionId: sessionId, status, round, maxRounds, closing, progressClock } = state;
      if (state.dispatching && !phase) {
        phase = progressClock.step;
        panel = progressClock.panel;
      }
      progressClock.panel = panel;
      const step = phase || status;
      const updatedAt = new Date().toISOString();
      if (step !== progressClock.step || round !== progressClock.round) {
        Object.assign(progressClock, { step, round, started: updatedAt });
      }
      const metrics = stepMetrics(panel ? { ...state, results: [], pinnedProviders: panel } : state);
      const expectedMs = panel ? estimateFor(panel, maxRounds).roundMs : null;
      journalProgress(state, reply, { step, reviewer: metrics.progress.reviewer, reviewers: metrics.progress.panel.length, expectedMs }, args);
      if (state.mode !== "signoff") return;
      const dir = path.join(resolveSignoffDir(), sessionId);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      signing.writePrivate(path.join(dir, "progress.json"), JSON.stringify({
        sessionId, decision: state.frame.decision.slice(0, 200), status, step, round, maxRounds, closing: !!closing,
        reviewer: metrics.progress.reviewer, stepStartedAt: progressClock.started, ...(expectedMs ? { expectedMs } : {}),
        progressLines: reply?.progressLines ?? state.terminalReply?.progressLines ?? metrics.progressLines, updatedAt,
      }));
    } catch { /* Progress is best effort. */ }
  }

  /** @param {string} sid @param {any} state */
  async function checkpoint(sid, state) {
    busyLoops.add(sid);
    try { await lineage.checkpoint(sid, state); }
    finally { busyLoops.delete(sid); }
  }

  /** @param {string} sid @param {any} state */
  async function finishLineage(sid, state) {
    busyLoops.add(sid);
    try {
      let report;
      const next = await lineage.finish(sid, state, () => {
        const snap = reviewMaterial.snapshot(state.reviewRoot, state.reviewFiles, state.diff, true);
        if ("error" in snap) throw new SignoffError(snap.error || "material-changed", "Cannot verify final material");
        if (signoff.binding(state).materialHash === signoff.binding(snap).materialHash) return state;
        const changedPaths = reviewMaterial.changes(state.dispatchMaterial, snap.material).map(c => c.path);
        return { ...state, material: snap.material, changedPaths, status: "unresolved", stopReason: "material-changed",
          snapshots: [...state.snapshots, { action: "finalize", round: state.round, ...snap.material }] };
      }, result => {
        if (result.status === "await_adjudication") {
          if (state.terminalReply?.receipt) signing.invalidateReceipt(sid);
          report = qualify(result);
          return;
        }
        if (!state.terminalReply && result.status === "converged" && result.unverified?.length) {
          result.unverifiedAcceptance = signing.request(sid, signing.acceptancePayload(result), state.config.consensus || {});
        }
        report = finalizeStep(sid, result);
      }, !!state.terminalReply);
      return { next, report };
    }
    finally { busyLoops.delete(sid); }
  }

  /** @param {string} sid @param {any} state */
  function finalizeStep(sid, state) {
    const report = loop.finalize(state);
    if (state.mode !== "signoff") return report;
    return { ...report, carry: state.terminalCarry, receipt: signing.writeReceipt(state, report) };
  }

  /** @param {any} state @param {any} report */
  function terminalFields(state, report) {
    if (state.mode !== "signoff") return { notice: ADVISORY_NOTICE, mode: "advisory", ...(state.changedPaths?.length ? { changedPaths: state.changedPaths } : {}) };
    const { observation, record, finalReport, confidence, evidence, conditions, openBlockers, unmetNeeds, carry, ...details } = report;
    return {
      ...details, signersPolicy: state.signersPolicy, signersPolicyUrlHash: state.signersPolicyUrlHash, policy: state.policy, policyUrlHash: state.policyUrlHash, policyRemote: state.policyRemote, reviewRoot: state.reviewRoot, ...(conditions?.length ? { conditions } : {}), material: state.material, snapshots: state.snapshots, ledger: state.ledger,
      risks: state.risks || [], needs: state.needs, failures: state.failures || [], changedPaths: state.changedPaths,
    };
  }

  /** @param {string} sid @param {any} state @param {any} args */
  function recordSignature(sid, state, args) {
    const scope = args.action === "confirm_scope";
    if (!scope && (state.status !== "converged" || !state.unverified?.length)) {
      return { error: "unexpected-action-for-status", detail: "accept_unverified requires convergence with unverified claims" };
    }
    const payload = scope ? signing.scopePayload(state) : signing.acceptancePayload(state);
    const result = signing.verify(state, payload, args);
    if (result.error) return result;
    const recorded = "paths" in payload ? { scopeSignature: result.signature, signedPaths: payload.paths } : { unverifiedAccepted: result.signature };
    return updateEvidence(sid, { ...state, ...recorded }, scope ? { ...recorded, scopeSignature: signing.metadata(result.signature) } : { unverifiedAccepted: signing.metadata(result.signature) });
  }

  /** @param {string} sid @param {any} state @param {any} args */
  async function attestCheck(sid, state, args) {
    const { check, evidence, signaturePath } = args;
    if (typeof check !== "string" || !state.frame.requiredChecks.includes(check)) return { error: "unknown-check", detail: "Use an exact requiredChecks entry" };
    if (check.startsWith("check:")) return { error: "engine-check", detail: "Use run_checks for " + check };
    const { materialHash } = signoff.binding(state);
    if (checks.snapshotHash(state) !== materialHash) {
      if (state.status === "converged") await updateEvidence(sid, state);
      return { error: "material-changed", detail: "Review the changed material before signing" };
    }
    const pending = { ...state.pendingCheckEvidence };
    if (signaturePath === undefined) {
      if (typeof evidence !== "string" || !evidence.trim() || evidence.length > 16000 || [...evidence].length > 8000) {
        return { error: "evidence-invalid", detail: "Supply 1..8000 characters of completion evidence" };
      }
      const request = signing.request(sid, signing.checkPayload(state, check, evidence, materialHash, checks.evidenceTree(state)), state.config.consensus || {});
      loopStore.put(sid, { ...state, pendingCheckEvidence: { ...pending, [check]: evidence } });
      return request;
    }
    if (!Object.hasOwn(pending, check)) return { error: "evidence-missing", detail: "Request a payload for this check first" };
    const payload = signing.checkPayload(state, check, pending[check], materialHash, checks.evidenceTree(state));
    const result = signing.verify(state, payload, args);
    if (result.error) return result;
    const attestation = { tree: payload.tree, evidence: pending[check], signature: result.signature, materialHash, policyCommit: state.policy.commit, planVersion: payload.planVersion, planHash: payload.planHash };
    delete pending[check];
    return { ...await updateEvidence(sid, { ...state, pendingCheckEvidence: pending,
      checkAttestations: { ...state.checkAttestations, [check]: attestation } }), attestation };
  }

  /** @param {string} sid @param {any} state @param {any} args */
  async function runChecks(sid, state, args) {
    if (state.terminalReply?.receipt) signing.invalidateReceipt(sid);
    if (checks.snapshotHash(state) !== signoff.binding(state).materialHash) {
      return { ...await updateEvidence(sid, { ...state, pendingRun: undefined }), error: "checks-tree-mismatch" };
    }
    const definitions = checks.resolveChecks(state.reviewRoot, state.frame.requiredChecks, state.policy);
    const pending = state.pendingRun;
    if (args.signaturePath !== undefined && !pending) return { error: "signature-invalid", detail: "Request authorization first" };
    const results = pending?.results || [];
    busyLoops.add(sid);
    try {
      for (const definition of definitions.slice(results.length)) {
        const prepared = checks.prepareCheck(state);
        try {
          const payload = checks.runPayload(state, definition, prepared, state.pendingRun?.nonce);
          if (args.signaturePath === undefined || !state.pendingRun) {
            const request = signing.request(sid, payload, state.config.consensus || {});
            loopStore.put(sid, { ...state, pendingRun: { nonce: payload.nonce, results } });
            const previous = qualify(state);
            return { ...request, payload, results, ...previous, signedOff: false, missing: [...new Set([...previous.missing, "checks-evidence"])] };
          }
          const verified = signing.verify(state, payload, args);
          if (!verified.signature) return verified;
          state = { ...state, pendingRun: undefined };
          loopStore.put(sid, state);
          try {
            Object.assign(state.progressClock, { step: "checking", started: new Date().toISOString() });
            journalProgress(state, null, { step: "checking" });
          } catch { /* Progress is best effort. */ }
          const run = await checks.run(state, definition, prepared, payload, verified.signature);
          results.push(run);
          state = { ...state, checkRuns: [...(state.checkRuns || []), run] };
          if (results.length < definitions.length) {
            const reply = await updateEvidence(sid, state);
            if (reply.status !== "converged" || run.reason === "material-changed" || !signing.currentPolicy(state)) return { ...reply, results };
            state = loopStore.get(sid);
          }
        } finally { prepared.remove(); }
      }
      const reply = await updateEvidence(sid, state);
      /** @type {import("../../core/qualify.js").CheckStatus[]} */
      const statuses = reply.checks;
      const needsAttestation = statuses.filter(c => c.kind === "manual" && c.status !== "attested").map(c => c.check);
      return { ...reply, results, needsAttestation };
    } finally { busyLoops.delete(sid); }
  }

  /** @param {string} sid @param {any} next @param {object} [recorded] */
  async function updateEvidence(sid, next, recorded = {}) {
    if (!next.terminalReply) {
      loopStore.put(sid, next);
      return { sessionId: sid, status: next.status, round: next.round, ...recorded, ...qualify(next) };
    }
    const wasConverged = next.status === "converged";
    let report;
    if (wasConverged) ({ next, report } = await finishLineage(sid, next));
    else report = finalizeStep(sid, next);
    if (wasConverged && next.status === "unresolved" && next.stopReason === "material-changed") {
      next = { ...next, convergedOnEarlierMaterial: true };
    }
    const invalidated = next.convergedOnEarlierMaterial ? { status: next.status, stopReason: next.stopReason,
      converged: false, convergedOnEarlierMaterial: true, verdict: null, confidence: report.confidence } : {};
    const reply = { ...next.terminalReply, ...terminalFields(next, report), status: next.status,
      converged: next.status === "converged", ...invalidated,
      ...(next.convergedOnEarlierMaterial ? stepMetrics(next) : {}), finalReport: report.finalReport, carry: report.carry };
    if (reply.persisted && persistEnabled()) {
      try {
        const saved = sessions.readSession(reply.sessionId, { dir: sessionsDir });
        if (!saved || saved.id !== reply.sessionId) throw new Error("Missing session");
        sessions.writeSession({ ...saved, status: next.status, converged: reply.converged, ...invalidated, signoffRecord: report.record, signedOff: report.signedOff, missing: report.missing, checks: report.checks }, { dir: sessionsDir, ...sessionsCfg() });
      } catch {
        reply.persisted = false;
        reply.persistError = "write_failed";
        emitPersistFailed(sid, reply.persistError);
      }
    }
    if (next.status === "await_adjudication") {
      loopStore.put(sid, { ...next, terminalReply: undefined, savedId: reply.persisted ? reply.sessionId : undefined });
      return { sessionId: sid, status: next.status, round: next.round, maxRounds: next.maxRounds, closing: next.closing,
        attempts: next.attempts, ledger: next.ledger, risks: next.risks, needs: next.needs, ...report,
        note: "Adjudicate the new findings before sign-off. " + KEEP_FILES };
    }
    loopStore.put(sid, { ...next, terminalReply: reply });
    return reply;
  }

  /** What makes a free-text voice answer in JSON. @param {string} name */
  const jsonHint = (name) => name.split(":")[0] === "codex" ? `${name} (update the Codex CLI to a version with --output-schema)`
    : name === "gemini" ? "gemini (set providers.gemini.transport to \"api\", with GEMINI_API_KEY)"
      : `${name} (set structuredReplies: true in its config if the model supports JSON schemas)`;

  /**
   * End a live loop early as `unresolved` or `stopped` with a machine-readable reason. Mirrors the
   * converged/unresolved terminal paths exactly (atomic take, at-most-one persist) so a
   * budget or circuit stop is a real terminal transition, not a dangling session the
   * driver keeps polling.
   * @param {string} sid
   * @param {any} state
   * @param {string} stopReason
   * @param {string[]} [dropped]  every peer the breaker has removed (journal only)
   * @returns {Promise<any>}
   */
  async function terminateLoop(sid, state, stopReason, dropped = []) {
    // For stops before fan-out, report the last round that actually ran.
    //   - `state.results` was reset to [] by the previous round's submitRevision, so the
    //     persisted record would drop every round that actually ran.
    //   - `state.round` is the round about to START, so finalize would report one more
    //     round than completed - disagreeing with the other terminal path on the same data.
    const history = Array.isArray(state.history) ? state.history : [];
    const last = history.length ? history[history.length - 1] : null;
    const results = (Array.isArray(state.results) && state.results.length)
      ? state.results
      : (last && Array.isArray(last.results) ? last.results : []);
    const status = state.status === "stopped" ? "stopped" : "unresolved", before = state.status;
    state = loop.withHostFindings(state);
    let terminal = {
      ...state,
      status,
      results,
      round: state.results?.length ? state.round : Math.max(1, history.length || state.round),
      stopReason,
    };
    let report;
    if (state.mode === "signoff") ({ next: terminal, report } = await finishLineage(sid, terminal));
    else report = finalizeStep(sid, terminal);
    const { finalReport, confidence, evidence, unmetNeeds = [], carry } = report;
    const taken = loopStore.take(sid);
    const { id, persisted, errorCode } = taken
      ? persistConsensusStep(terminal, sid, report)
      : { id: null, persisted: false, errorCode: null };
    if (taken && state.journaled) endStepRun(sid, terminal, { status, stopReason, finalReport, droppedProviders: dropped, notSignedOff: /** @type {any} */ (report).notSignedOff, openBlockers: report.openBlockers });
    const reply = {
      ...terminalFields(terminal, report),
      sessionId: id || undefined, loopSessionId: sid, persisted,
      ...(errorCode ? { persistError: errorCode } : {}),
      status, converged: false, confidence, evidence, finalReport, stopReason,
      openBlockers: report.openBlockers,
      ...(dropped.length ? { droppedProviders: dropped } : {}),
      ...(unmetNeeds.length ? { unmetNeeds: unmetNeeds.map((/** @type {any} */ x) => ({ source: x.source, text: x.text })) } : {}),
      ...(carry ? { carry } : {}),
      ...stepMetrics({ ...terminal, openProblems: report.openBlockers.length, stopReason, isRevisedSince: ["await_blind", "await_peers"].includes(before) }, true, report.openBlockers),
    };
    if (taken && state.mode === "signoff") loopStore.put(sid, { ...terminal, terminalReply: reply });
    return reply;
  }

  /**
   * Journal a consensus-step terminal transition: the final `state`, then `run_end`. The run
   * id is the loop sessionId. Callers invoke it only after a successful loopStore.take, so a
   * loop ends at most once in the journal too, and only for a loop journaled since init.
   * @param {string} sid
   * @param {any} state  the terminal LoopState
   * @param {{status:string, stopReason?:string, finalReport?:string, droppedProviders?:string[], notSignedOff?:any[], openBlockers?:any[]}} f
   */
  function endStepRun(sid, state, f) {
    const trace = { journal, runId: sid };
    publishProgress({ ...state, status: f.status }, { notSignedOff: f.notSignedOff, openBlockers: f.openBlockers });
    journal.emit(sid, "state", { state: f.status, round: state.round, status: f.status });
    const dropped = (Array.isArray(state.announcedDropped) ? state.announcedDropped : []).concat(f.droppedProviders || []);
    endRun(trace, { status: f.status, stopReason: f.stopReason, rounds: state.round, droppedProviders: [...new Set(dropped)], finalReport: f.finalReport });
  }

  /**
   * Per voice: were the files under review delivered to it? Errored -> false. A voice that got only
   * their paths (walksFilesystem === true, no delivery rows) -> `hadAccess`: it could open them, which
   * does not prove that it did. Any other voice (file-blind or unknown) -> true iff its bridge reported every review id delivered (a missing row is undelivered;
   * orientation rows never count). With no review files, walkers true and blind voices false.
   * @param {Provider[]} selected
   * @param {import("../../core/types.js").DelegationResult[]} res  same order as selected
   * @param {import("../../core/review-files.js").ReviewBlock[]|undefined} blindFiles
   * @returns {{sawFiles:boolean, hadAccess?:boolean, fileNotes:any[]}[]}
   */
  function sawFilesOf(selected, res, blindFiles) {
    const expected = Array.isArray(blindFiles) ? blindFiles : [];
    return res.map((r, i) => {
      if (r.isError) return { sawFiles: false, fileNotes: [] };
      if (!selected[i]) return { sawFiles: false, fileNotes: [] };
      // A read-only run that changed the workspace is tainted: its review is no coverage evidence.
      if (/** @type {any} */ (r).workspaceMutated) return { sawFiles: false, fileNotes: [] };
      // Fail closed: only an explicit walker counts as having read the files itself.
      const walker = !!(selected[i].capabilities && selected[i].capabilities.walksFilesystem === true);
      if (!expected.length) return { sawFiles: walker, fileNotes: [] };
      const rows = Array.isArray(r.fileDelivery) ? r.fileDelivery.filter((d) => d && d.channel === "review") : [];
      if (walker && !rows.length) return { sawFiles: false, hadAccess: true, fileNotes: [] };
      const fileNotes = expected.flatMap((b) => {
        const hit = rows.find((d) => d.id === b.id);
        if (hit && hit.delivered) return [];
        return [hit || { id: b.id, path: b.path, channel: "review", delivered: false, reason: "no delivery row" }];
      });
      return { sawFiles: fileNotes.length === 0, fileNotes };
    });
  }

  /**
   * Client-driven, host-arbitrated consensus loop - one action per MCP call,
   * LoopState carried in the ephemeral loop store by sessionId. The host model
   * supplies the blind verdict / adjudication / revision (visible in its
   * transcript); the server only fans out to the peer providers. Never throws:
   * a wrong-order action or an expired session returns a structured error so the
   * driver can recover. A TERMINAL transition (converged/unresolved) persists ONE
   * session record via persistConsensusStep when sessions.persist is on (atomic
   * take guarantees at-most-one; best-effort, content-free failure telemetry).
   * @param {any} args
   * @param {string|undefined} expert
   * @returns {Promise<any>}
   */
  async function runConsensusStep(args, expert, toolStartedAt = Date.now()) {
    const action = String(args.action || "");
    try {
      if (action === "rate") return rateRun(args);
      const filesGiven = args.files !== undefined && !(Array.isArray(args.files) && args.files.length === 0);
      if (action !== "init" && action !== "submit_revision" && filesGiven) return { error: "files-init-only", note: "files are given at init and may be replaced on submit_revision" };
      if (action !== "init" && args.voices !== undefined) return { error: "voices-init-only", note: "the panel is fixed at init; voices cannot change mid-loop" };
      if (action !== "init" && (args.mode !== undefined || args.diff !== undefined || args.continue !== undefined || args.userRequest !== undefined)) return { error: "init-only" };
      if (action === "init") {
        const refused = configRefusal();
        if (refused) return refused;
        const mode = args.mode === undefined ? "advisory" : args.mode;
        if (!["advisory", "signoff"].includes(mode)) return { error: "mode-invalid" };
        if (args.continue !== undefined && (typeof args.continue !== "boolean" || mode !== "signoff" || args.carry !== undefined)) {
          return { error: "continue-invalid", detail: "Use a boolean continue only for sign-off init without carry. Leave it out of an advisory init." };
        }
        if (args.diff !== undefined && mode !== "signoff") return { error: "diff-signoff-only" };
        // Files under review: validated (and read once) here, snapshotted again at every dispatch.
        /** @type {{root:string, paths:string[]}|null} */
        let review = null;
        if (args.files !== undefined) {
          const parsed = reviewFiles.parseFilesArg(args.files);
          if ("error" in parsed) return parsed;
          if (parsed.paths.length) {
            if (typeof args.cwd !== "string" || !args.cwd) return { error: "cwd-required", note: "init needs cwd (the review root) when files are given" };
            const ok = reviewFiles.initReviewFiles(args.cwd, parsed.paths);
            if ("error" in ok) return mode === "signoff" ? reviewMaterial.inputError(ok) : ok;
            review = /** @type {{root:string, paths:string[]}} */ (ok);
          }
        }
        if (mode === "signoff" && !review) {
          const root = reviewFiles.initReviewFiles(args.cwd ?? process.cwd(), []);
          if ("error" in root) return root;
          review = root;
        }
        const cfg = dispatchConfig() || {};
        const cc = cfg.consensus || {};
        const maxRounds = Number.isInteger(cc.maxRounds) && cc.maxRounds > 0 ? cc.maxRounds : undefined;
        const originalPrompt = typeof args.prompt === "string" ? args.prompt : "";
        let followUp = {};
        let carried = mode === "signoff" && args.carry !== undefined ? readCarry(args.carry) : null;
        let state = loop.initConsensusLoop({ mode, plan: originalPrompt, expert: args.expert, arbiterMode: "host", maxRounds, frame: args, carry: mode === "advisory" ? args.carry : undefined, strictFrom: cc.strictFromRound });
        if (mode === "signoff" && review) {
          const resolved = signing.defaultBranch(review.root, cc.policyRemote);
          const required = state.frame?.requiredChecks || [];
          if (!resolved.policy) {
            if (resolved.error !== "policy-remote-missing" || cc.policyRemote != null || required.some((/** @type {string} */ c) => c.startsWith("check:"))) return resolved;
          } else {
            state = { ...state, policy: resolved.policy, policyUrlHash: resolved.policyUrlHash, policyRemote: cc.policyRemote ?? undefined };
            if (cc.signersFallback) {
              const pinned = signing.pinSigners(review.root, resolved.policy, cc.signersFallback);
              if (pinned.error) return pinned;
              state = { ...state, ...pinned };
            }
            checks.resolveChecks(review.root, required, resolved.policy);
          }
        }
        const unhealthy = await unhealthyMap(providers);
        const { providers: panel, unavailable: excludedAtInit } = registry.selectForConsensus({ config: cfg, expert: state.expert || "", unhealthy, signoff: mode === "signoff" });
        const skip = Array.isArray(args.exclude) ? args.exclude : [];
        if (args.exclude !== undefined && (!skip.length || skip.some((/** @type {unknown} */ v) => typeof v !== "string" || !v))) return { error: "exclude-invalid", note: "exclude is a non-empty list of voice names; a name also covers its `name:<id>` voices" };
        const known = new Set([...providers, ...panel, ...excludedAtInit].map((/** @type {any} */ p) => p.name.split(":")[0]).concat("codex", "gemini", "grok", "claude", "openrouter"));
        const strange = skip.filter((/** @type {string} */ v) => !known.has(v.split(":")[0]));
        if (strange.length) return { error: "exclude-invalid", unknown: strange, note: "no reviewer has this name; GPT is codex. Known: " + [...known].join(", ") };
        // "No GPT" means the model, whoever serves it, also a voice that joins the panel later.
        const noGpt = skip.includes("codex");
        const eligible = panel.filter((/** @type {Provider} */ p) => !skip.some((/** @type {string} */ v) => p.name === v || p.name.startsWith(v + ":")) && !(noGpt && maybeGpt(p)));
        if (skip.length && !eligible.length) return { error: "no-reviewer-left", note: "every available reviewer is excluded, so nothing was sent. Tell the user" };
        /** @type {string[]|null} */
        let voices = null;
        if (args.voices !== undefined) {
          const want = Array.isArray(args.voices) ? [...new Set(args.voices)] : [];
          if (!want.length || want.some((v) => typeof v !== "string" || !v)) return { error: "voices-invalid", note: "voices is a non-empty list of names from `panel` with for: \"consensus\"" };
          const available = eligible.map((/** @type {Provider} */ p) => p.name);
          const missing = want.filter((v) => !available.includes(v));
          if (missing.length) return { error: "voices-unavailable", missing, available, note: "these voices are not in the consensus panel right now; pick from `available` or omit voices" };
          voices = want;
        }
        const allCandidates = voices ? eligible.filter((/** @type {Provider} */ p) => /** @type {string[]} */ (voices).includes(p.name)) : eligible;
        const configuredQuorum = Number.isInteger(cc.quorumFloor) && cc.quorumFloor >= 1
          ? cc.quorumFloor
          : loop.DEFAULT_QUORUM_FLOOR;
        const quorumFloor = Math.max(1, Math.min(allCandidates.length, configuredQuorum));
        state = { ...state, quorumFloor };
        let blindFiles;
        if (mode === "signoff" && review) {
          const snap = reviewMaterial.snapshot(review.root, review.paths, args.diff);
          if ("error" in snap) return snap;
          blindFiles = snap.files;
          const lineageProject = args.diff ? undefined : reviewMaterial.projectIdentity(review.root);
          if (!carried) {
            const match = lineage.followUp(reviewMaterial.lineageId(snap.material, state.frame.decision, lineageProject));
            if (args.continue === true && match.followUpOf) carried = readCarry(match.followUpOf.carry);
            else if (args.continue === undefined || !match.followUpOf) followUp = match;
          }
          const initialPeerNames = allCandidates.map(p => p.name);
          const fresh = signoff.selectFresh(initialPeerNames, eligible.filter(p => p.structuredReplies).map(p => p.name), cc.freshVoice);
          const inlineVoices = fresh.freshVoice ? [...initialPeerNames, fresh.freshVoice] : initialPeerNames;
          if (!reviewMaterial.fitsInline(snap.files, inlineVoices)) return reviewMaterial.tooLarge;
          state = signoff.limitLedger({ ...state, ...fresh, inlineVoices, freshProvider: eligible.find(p => p.name === fresh.freshVoice),
            qualifyQuorum: Number.isInteger(cc.qualifyQuorum) ? Math.max(1, cc.qualifyQuorum) : 1,
            ...(carried ? { carriedLedger: carried.entries, carrySessionId: carried.sessionId, ...openCarried(carried), idBase: String(carried.lastRound),
              followUpOnChangedMaterial: carried.materialHash !== signoff.binding(snap).materialHash } : {}),
            diff: args.diff, material: snap.material, lineageProject, freshStart: !carried && args.continue === false,
            excludedAtInit: voices ? [] : excludedAtInit,
            initialMaterial: snap.material, originalPanel: initialPeerNames, snapshots: [{ action, round: 1, ...snap.material }], initialPeerNames });
        }
        const entered = state.stopReason ? { state, blindPrompt: "" } : enterBlind(state, review, blindFiles);
        const sid = sessions.newSessionId();
        // Stash the ORIGINAL prompt so a terminal record's `question` is the original
        // plan, not the final revision (currentPlan is overwritten each round). Rides
        // through every pure-machine transition via spread, like peerPrompt.
        // startedAt is the origin of the run's wall time in `spent`. The host-driven loop is a
        // series of stateless calls, so it rides the stored state like peerPrompt/originalPrompt.
        // A loop is journaled whole or not at all: decided here, carried on the state, and every
        // later step checks it, so flipping dashboard.enabled mid-loop cannot leave a run with
        // no run_start or no run_end.
        const journaled = journal.enabled();
        const startedAt = Date.now();
        if (mode === "signoff") {
          entered.state.loopSessionId = sid;
          entered.state.initialMaterialHash = signoff.binding(state).materialHash;
          entered.state = updateScope(sid, { ...entered.state, startedAt, config: cfg, progressClock: {} });
        }
        if (carried) await checkpoint(sid, entered.state);
        seedSamples();
        const estimate = { ...estimateFor(allCandidates, entered.state.maxRounds, cfg.pricing, mode === "signoff", entered.state.freshProvider), budgetMs: wallBudgetMs(cfg) };
        const host = runCost.hostLabel(args.host);
        const estimateLines = runCost.formatEstimateLines(estimate, host);
        loopStore.put(sid, { ...entered.state, host, ...(typeof args.cwd === "string" && args.cwd ? { projectDir: args.cwd } : {}), roundMs: estimate.roundMs, originalPrompt, ...(review ? { reviewFiles: review.paths, reviewRoot: review.root } : {}), startedAt, journaled, journalId: sid, progressClock: entered.state.progressClock ?? {}, config:cfg, pinnedProviders:allCandidates, ...(voices ? { voices } : {}), provenance:{...require('../../core/config-history.js').safeProvenance(runContext.getStore()),runId:sid} });
        if (journaled) {
          // The panel as config sees it (no health probe): dispatch_peers re-selects each round.
          /** @type {string[]} */ let names = [];
          try { names = voices || registry.selectForConsensus({ config: cfg, expert: state.expert || expert || "" }).providers.map((/** @type {Provider} */ p) => p.name); } catch { /* journaling never breaks init */ }
          beginRun("consensus-step", "consensus-step", state.expert || expert, names, originalPrompt, sid, args.cwd);
          journal.emit(sid, "state", { state: "init", round: entered.state.round, status: entered.state.status });
        }
        if (state.stopReason) return { ...await terminateLoop(sid, loopStore.get(sid), state.stopReason), scope: entered.state.scope };
        const textOnly = mode === "signoff" ? [] : allCandidates.filter((/** @type {Provider} */ p) => p.structuredReplies !== true).map((/** @type {Provider} */ p) => p.name);
        return { ...(mode === "signoff" ? { mode, ...followUp, policy: state.policy, signersPolicy: state.signersPolicy, scope: entered.state.scope, lineageId: entered.state.lineageId, material: state.material, ledger: state.ledger, needs: state.needs, risks: state.risks, carriedLedger: state.carriedLedger, followUpOnChangedMaterial: state.followUpOnChangedMaterial, frameConfirmation: state.frameConfirmation, persona: state.expert, personaHash: state.personaHash } : {}), sessionId: sid, status: entered.state.status, round: entered.state.round, maxRounds: entered.state.maxRounds, closing: !!entered.state.closing, frame: entered.state.frame, blindPrompt: entered.blindPrompt, ...(voices ? { voices } : {}), ...(textOnly.length ? { textOnly } : {}), estimate, estimateLines, estimateLine: estimateLines.join(" "), note: "write your blind verdict, then call record_blind" + (textOnly.length ? `. Free text only, so these can report findings but cannot approve: ${textOnly.map(jsonHint).join("; ")}. Tell the user` : "") };
      }

      const sid = String(args.sessionId == null ? "" : args.sessionId);
      if (!sid) return { error: "missing-sessionId", note: "sessionId is required for every action except init" };
      const cur = loopStore.get(sid);
      if (!cur) {
        const lapsed = loopStore.takeLapsed(sid);
        if (lapsed && lapsed.mode !== "signoff" && !lapsed.terminalReply && !lapsed.dispatching) {
          if (lapsed.provenance) runContext.enterWith({ ...lapsed.provenance, config: lapsed.config, signal: runContext.getStore()?.signal });
          loopStore.put(sid, lapsed);
          const ended = await terminateLoop(sid, lapsed, "idle-expired");
          return { ...ended, error: "session-expired",
            note: "the run sat idle too long and ended unresolved. Start a new init in the same mode with the latest plan and files" + (ended.carry ? ", and pass this carry unchanged as carry" : "") };
        }
      }
      const signingAction = action === "confirm_scope" || action === "accept_unverified";
      const checkAction = action === "run_checks" || action === "attest_check";
      if (!cur || (cur.terminalReply && !checkAction && !(signingAction && cur.status === "converged"))) return { error: "session-expired", note: "no live session for that id (server restart or TTL); restart with action:init in the same mode (init defaults to advisory). The open findings of an advisory run are only in this conversation: list them in the prompt" };
      if (busyLoops.has(sid)) return { error: "dispatch-in-flight" };
      if(cur.provenance)runContext.enterWith({...cur.provenance,config:cur.config,signal:runContext.getStore()?.signal});
      /** Journal a step event, only for a loop journaled since init. @param {import("../../core/journal.js").JournalKind} kind @param {Record<string, unknown>} fields */
      const jemit = (kind, fields) => { if (cur.journaled) journal.emit(sid, kind, fields); };

      const full = cur.mode === "signoff";
      if (full && (checkAction || signingAction)) {
        if (cur.dispatching) return { error: "dispatch-in-flight" };
        if (action === "run_checks" && cur.convergedOnEarlierMaterial) return { ...cur.terminalReply, error: "checks-tree-mismatch" };
        if (action === "run_checks" && cur.status !== "converged") return { error: "checks-before-agreement", status: cur.status, signedOff: false };
        if (cur.policy && !signing.currentPolicy(cur)) {
          return { ...await updateEvidence(sid, cur), error: "stale-policy", detail: "Policy changed at " + cur.policy.ref + (cur.signersPolicy ? " or " + cur.signersPolicy.ref : "") + ". Restart sign-off" };
        }
        if (!cur.policy && action !== "run_checks") return { error: "policy-remote-missing", detail: "Configure a policy remote and restart sign-off" };
        if (signingAction) return await recordSignature(sid, cur, args);
        if (!cur.material) return { error: "material-missing" };
        return action === "run_checks" ? await runChecks(sid, cur, args) : await attestCheck(sid, cur, args);
      }
      /** @param {any} next @param {object} [delivery] */
      async function afterReview(next, delivery = {}) {
        let report;
        if (full && (next.status === "converged" || next.status === "unresolved")) {
          ({ next, report } = await finishLineage(sid, next));
        } else if (full) await checkpoint(sid, next);
        if (next.status === "await_fresh" || next.status === "await_adjudication") {
          loopStore.put(sid, next);
          const waiting = next.status === "await_fresh";
          jemit("state", { state: waiting ? "fresh" : "adjudicate", round: next.round, status: next.status });
          return { ...delivery, sessionId: sid, status: next.status, round: next.round, maxRounds: next.maxRounds, closing: next.closing,
            attempts: next.attempts, freshVoice: next.freshVoice, freshSameVendor: next.freshSameVendor, freshPass: next.freshPass,
            ledger: next.ledger, risks: next.risks.filter((/** @type {any} */ r) => !r.action),
            needs: next.needs.filter((/** @type {any} */ n) => !n.how), ...signoff.binding(next), ...stepMetrics(next, !waiting),
            note: waiting ? "Print progressLine and call dispatch_fresh with sessionId and cwd. " + KEEP_FILES
              : "Adjudicate new blockers and risks without a ruling. Answer open needs on revision. " + KEEP_FILES };
        }
        if (next.status === "converged" || next.status === "unresolved" || next.status === "stopped") {
          const converged = next.status === "converged";
          const stopReason = next.stopReason || "closing-round";
          if (!full) report = finalizeStep(sid, next);
          const { finalReport, confidence, evidence, conditions = [], openBlockers = [], unmetNeeds = [], carry } = report;
          // Atomic take: remove-and-return in ONE synchronous step so a concurrent/
          // retried terminal call finds nothing (session-expired) and cannot
          // double-persist. take==null => already finalized; return non-durable.
          const taken = loopStore.take(sid);
          const { id, persisted, errorCode } = taken ? persistConsensusStep(next, sid, report) : { id: null, persisted: false, errorCode: null };
          if (taken && cur.journaled) endStepRun(sid, next, { status: next.status, ...(converged ? {} : { stopReason }), finalReport, notSignedOff: /** @type {any} */ (report).notSignedOff, openBlockers });
          const brief = (/** @type {any[]} */ list) => list.map((e) => ({ id: e.id, source: e.source, category: e.category,
            description: e.description, ...(full && e.impact ? { impact: e.impact } : {}) }));
          // persistError (content-free) lets the host tell "write failed" from "persistence off" (both persisted:false).
          const reply = { ...delivery, ...terminalFields(next, report), sessionId: id || undefined, loopSessionId: sid, persisted, ...(errorCode ? { persistError: errorCode } : {}), status: next.status, converged, verdict: next.hostVerdict ? next.hostVerdict.verdict : null, confidence, evidence,
            ...(conditions.length ? { conditions: brief(conditions) } : {}),
            ...(converged ? {} : { stopReason, openBlockers: brief(openBlockers) }),
            ...(unmetNeeds.length ? { unmetNeeds: unmetNeeds.map((/** @type {any} */ x) => ({ source: x.source, text: x.text })) } : {}),
            // What a follow-up run on the same material passes to init as `carry`.
            ...(carry ? { carry } : {}),
            ...stepMetrics({ ...next, openProblems: openBlockers.length, stopReason: converged ? null : stopReason }, true, openBlockers),
            finalReport };
          if (taken && full) loopStore.put(sid, { ...next, terminalReply: reply });
          return reply;
        }
        loopStore.put(sid, next);
        jemit("state", { state: "revise", round: cur.round, status: next.status });
        const { blockersPerRound, stalled } = loop.progress(next);
        return { ...(full ? { ledger: next.ledger, needs: next.needs, risks: next.risks, unacknowledged: signoff.unacknowledged(next) } : { rulings: next.ledger.filter((/** @type {any} */ e) => e.round === next.round).map((/** @type {any} */ e) => ({ id: e.id, source: e.source, action: e.action })) }), sessionId: sid, status: next.status, round: next.round, blockersPerRound, stalled, ...stepMetrics(next),
          note: stalled
            ? "not converged, and the loop has stalled: this round brought at least as many new blockers as the round two before it. Stop patching: name the premise the blockers share, tell the user, revise to a changed approach (cut the part that keeps failing, narrow the decision, or name the limits you accept), ask the reviewer for its simplest alternative, and call submit_revision with closing: true"
            : "not converged - revise the plan, then call submit_revision" };
      }

      if (action === "record_blind") {
        const next = loop.recordBlindVerdict(cur, full ? args.blindVerdict : String(args.blindVerdict == null ? "" : args.blindVerdict));
        // Defensive: pin the stashed peerPrompt across the transition (the pure
        // machine carries it via spread today; don't rely on that staying true).
        if (cur.peerPrompt && !next.peerPrompt) next.peerPrompt = cur.peerPrompt;
        loopStore.put(sid, next);
        const blindText = String(args.blindVerdict == null ? "" : args.blindVerdict);
        jemit("state", { state: "blind", round: cur.round, status: next.status });
        jemit("arbiter", { action: "record_blind", round: cur.round, verdict: parseReview(blindText).verdict, text: blindText });
        return { sessionId: sid, status: next.status, round: next.round, ...stepMetrics(next), note: "call dispatch_peers to fan out to the providers" };
      }

      const discovery = full && action === "dispatch_fresh";
      if (action === "dispatch_peers" || discovery) {
        const framing = full && !discovery && cur.round === 1;
        // Guard the status BEFORE the fan-out so a skipped record_blind cannot
        // burn provider calls (addOpinions would otherwise throw only AFTER askAll).
        const expected = discovery ? "await_fresh" : "await_peers";
        if (!full && cur.status === "await_adjudication" && cur.dispatchReply?.round === cur.round) {
          return { ...cur.dispatchReply, repeated: true };
        }
        if (cur.status !== expected) {
          return { error: "unexpected-action-for-status", detail: `${action} expects status '${expected}', got '${cur.status}'` };
        }
        // Reserve the dispatch before any await to prevent duplicate provider calls.
        if (cur.dispatching) return { error: "dispatch-in-flight", note: "a " + action + " for this round is still running; wait for its result" + (full ? "" : ", or call dispatch_peers again in a minute: once the round has landed it returns the same reply") };
        const refused = configRefusal();
        if (refused) return refused;
        loopStore.put(sid, { ...cur, dispatching: true });
        let settled = false;
        try {
        let peerPrompt = cur.peerPrompt || cur.currentPlan || "";
        // Review files: one snapshot per dispatch, BEFORE the fan-out. Any failure sends nothing.
        let dispatch = cur;
        const hasReview = !!cur.diff || (Array.isArray(cur.reviewFiles) && cur.reviewFiles.length > 0);
        /** @type {import("../../core/review-files.js").ReviewBlock[]|undefined} */
        let blindFiles;
        /** @type {Record<string, string>|undefined} */ let newHashes;
        if (hasReview || full) {
          if (typeof args.cwd === "string") {
            let real = "";
            try { real = require("node:fs").realpathSync.native(args.cwd); } catch { /* mismatch below */ }
            if (real !== cur.reviewRoot) return { error: "cwd-mismatch", note: "dispatch_peers cwd must be the init cwd when review files were given; omit it to use that root" };
          }
          if (full) {
            const snap = reviewMaterial.snapshot(cur.reviewRoot, cur.reviewFiles, cur.diff, discovery);
            if ("error" in snap) return snap;
            blindFiles = snap.files;
            const previous = cur.history.at(-1);
            if (!discovery && previous) signoff.checkRevision(previous, cur.currentPlan, reviewMaterial.changes(cur.dispatchMaterial, snap.material).length > 0);
            if (discovery && signoff.binding(cur).materialHash !== signoff.binding(snap).materialHash) {
              const changedPaths = reviewMaterial.changes(cur.dispatchMaterial, snap.material).map(c => c.path);
              return await terminateLoop(sid, { ...cur, changedPaths, material: snap.material,
                snapshots: [...cur.snapshots, { action, round: cur.round, ...snap.material }] }, "material-changed");
            }
            if (!discovery && cur.round === 1 && cur.carriedLedger && !cur.followUpOnChangedMaterial && signoff.binding(cur).materialHash !== signoff.binding(snap).materialHash) {
              dispatch = { ...cur, followUpOnChangedMaterial: true };
            }
            if (!reviewMaterial.fitsInline(blindFiles, cur.inlineVoices)) return reviewMaterial.tooLarge;
            const delta = !discovery && cur.dispatchMaterial ? reviewMaterial.materialDiff(cur.dispatchMaterial, snap.material) : "";
            const dataToken = loop.roundBoundary(dispatch, blindFiles, delta, cur.dataToken);
            dispatch = { ...dispatch, dataToken, material: snap.material,
              materialSince: signoff.binding(cur).materialHash === signoff.binding(snap).materialHash ? cur.materialSince : cur.round,
              snapshots: [...cur.snapshots, { action, round: cur.round, ...snap.material }] };
            if (!discovery && cur.diff && signoff.binding(cur).materialHash !== signoff.binding(dispatch).materialHash) {
              dispatch = updateScope(sid, dispatch);
            }
            peerPrompt = discovery ? loop.prepareFresh(dispatch) : framing ? loop.prepareFramePass(dispatch, dataToken)
              : loop.prepareRound({ ...dispatch, status: "await_blind" }).peerPrompt;
            if (delta) peerPrompt += "\n\n" + dataBlock(dataToken, "material-diff", delta).block;
          } else {
            const snap = reviewFiles.snapshotReviewFiles(cur.reviewRoot, cur.reviewFiles);
            if ("error" in snap) return snap;
            blindFiles = snap.files;
            const hashes = hashesOf(snap.files);
            const changed = changedFiles(cur.blindHashes, hashes);
            if (changed.length) {
              const again = enterBlind({ ...cur, status: "await_blind", blindVerdict: null }, { root: cur.reviewRoot, paths: cur.reviewFiles });
              loopStore.put(sid, again.state);
              settled = true;
              return { error: "blind-outdated", sessionId: sid, status: "await_blind", round: cur.round, changedPaths: changed, blindPrompt: again.blindPrompt,
                note: "these files changed after you wrote your blind verdict, so you and the reviewer would judge different text. Read them again, then call record_blind" };
            }
            newHashes = hashes;
          }
        }
        const before = full ? undefined : cur.history.at(-1);
        if (before && loop.samePlan(before.plan, cur.currentPlan) && !rewritten(cur.reviewRoot, cur.sentHashes)
          && cur.ledger.some((/** @type {any} */ e) => e.round === before.round && e.action === "accept")) {
          return { error: "revision-unchanged", note: "the plan and the reviewed files are the same as in the last round, although you accepted a blocker. Restore the fix and call dispatch_peers again" };
        }
        // One resolved expert for selection, persona, and the request - consistent.
        const ex = cur.expert || expert || undefined;
        const fresh = registry.selectForConsensus({ config: dispatchConfig() || {}, expert: ex || "", unhealthy: await unhealthyMap(providers) });
        /** @param {{name:string}} p */
        const inLoop = (p) => !Array.isArray(cur.voices) || cur.voices.includes(p.name) || (cur.freshJoined && cur.freshVoice === p.name);
        const allCandidates = fresh.providers.filter(inLoop);
        const unavailable = fresh.unavailable.filter(inLoop);
        // The reviewers of init stay the reviewers. One that cannot answer now is asked all the same: its failure is no approval.
        const initialPeerNames = Array.isArray(cur.initialPeerNames) ? cur.initialPeerNames
          : cur.pinnedProviders ? cur.pinnedProviders.map((/** @type {Provider} */ p) => p.name)
          : allCandidates.map((/** @type {Provider} */ p) => p.name);
        const candidates = discovery ? [cur.freshProvider] : (cur.pinnedProviders || allCandidates).filter((/** @type {Provider} */ p) => initialPeerNames.includes(p.name));
        // Circuit breaker. selectForConsensus re-reads config every round and has no
        // memory, so without this a peer that has failed every round is re-dispatched
        // every round - paying its full ceiling to contribute nothing. The streak is
        // folded in by loop.addOpinions, the same state the provider-arbiter driver
        // reads, so both paths break the circuit on the same rule.
        // Intersect with THIS round's candidates: a peer that tripped earlier and has
        // since left the config is not "dropped by the breaker", and letting a stale
        // name keep `dropped` non-empty made every later empty panel look circuit-broken.
        const trippedSet = new Set(loop.trippedProviders(cur.errorStreak, loop.CIRCUIT_BREAK_AFTER));
        const dropped = candidates.filter((/** @type {Provider} */ p) => trippedSet.has(p.name)).map((/** @type {Provider} */ p) => p.name);
        const selected = candidates.filter((/** @type {Provider} */ p) => !trippedSet.has(p.name));
        // A dropped peer's streak never decays (it is no longer dispatched), so `dropped`
        // is identical on every later round. Announce only what is newly dropped - the
        // server holds this state, so the docs' "report it once" must not be the model's job.
        const announced = Array.isArray(cur.announcedDropped) ? cur.announcedDropped : [];
        const newlyDropped = dropped.filter((/** @type {string} */ name) => !announced.includes(name));
        if (full && !discovery) {
          const excluded = new Map([...dispatch.excludedAtInit, ...unavailable].filter(u => !initialPeerNames.includes(u.name)).map(u => [u.name, u.reason]));
          dispatch.failures = [...(cur.failures || []),
            ...Array.from(excluded, ([source, reason]) => ({ round: cur.round, source, reason: "excluded: " + reason })),
            ...dropped.map((/** @type {string} */ source) => ({ round: cur.round, source, reason: "voice-dropped" }))];
          dispatch.excludedAtInit = [];
          if (dropped.length) return await terminateLoop(sid, dispatch, "voice-dropped", dropped);
        }
        const silent = full ? [] : dropped.filter((/** @type {string} */ name) => (cur.objecting || []).includes(name));
        if (silent.length && selected.length >= cur.quorumFloor) return await terminateLoop(sid, dispatch, "objector-dropped", dropped);
        const budgetMs = wallBudgetMs(dispatchConfig());
        const reviewerMs = (cur.spent && cur.spent.reviewerMs) || 0;
        if (budgetMs !== null && reviewerMs >= budgetMs) {
          return await terminateLoop(sid, dispatch, "budget-exhausted", dropped);
        }
        // Only claim the breaker when it is actually why the panel is empty; a config
        // with no eligible providers is a different problem and must say so.
        // An empty panel names the voices that cannot answer, so the stop is not read as "none configured".
        if (!selected.length) return { ...await terminateLoop(sid, dispatch, dropped.length ? "all-providers-circuit-broken" : "no-providers", dropped), ...(unavailable.length ? { unavailableProviders: unavailable } : {}) };
        if (!discovery && selected.length < cur.quorumFloor) return await terminateLoop(sid, dispatch, "quorum-lost", dropped);
        if (!full) dispatch = { ...dispatch, sentHashes: newHashes };
        const firstLook = loop.firstLookVoices(cur, selected.map((/** @type {Provider} */ p) => p.name));
        const dispatchedAt = Date.now();
        const deadlineAt = budgetMs === null ? undefined : dispatchedAt + budgetMs - reviewerMs;
        /** @type {DelegationRequest} */
        const peerReq = { prompt: peerPrompt, structuredPrompt: full ? peerPrompt : cur.structuredPrompt, ...(full ? {}: { noRetry: true }), ...(full ? { reviewMode: cur.mode, dataToken: dispatch.dataToken, snapshotHead: dispatch.material.diff?.head ?? dispatch.material.gitHead } : {}), expert: ex,signal:runContext.getStore()?.signal,provenance:cur.provenance,timeoutPolicy:cur.config?.timeoutPolicy,deadlineAt, cwd: hasReview || full ? cur.reviewRoot : typeof args.cwd === "string" ? args.cwd : undefined,
          // Peers keep no conversation: review text must not linger in a provider's thread store.
          retain: false, ...(cur.frame ? { fileBlindNote: full ? loop.STRUCTURED_FILE_BLIND_NOTE : loop.FILE_BLIND_NOTE } : {}) };
        const lg = currentLogger();
        try { lg.logEvent({ event: "dispatch_start", at: Date.now(), tool: "consensus", round: cur.round, voices: selected.length }); } catch { /* never break */ }
        jemit("state", { state: "peers", round: cur.round, status: cur.status });
        const options = { logger: lg, tool: "consensus", orientationFiles: full ? undefined : orient(peerReq), startedAt: toolStartedAt, blindFiles,
          trace: { journal: cur.journaled ? journal : NULL_JOURNAL, runId: sid, role: /** @type {const} */ ("peer"), round: cur.round, provenance: cur.provenance } };
        /** @type {import("../../core/types.js").DelegationResult[]} */
        let frameResults = [];
        /** @param {DelegationRequest} request @param {string[]} [prompts] */
        async function review(request, prompts) {
          const req = withPersona(request, ex);
          const opts = { ...options, peerPrompts: prompts };
          const phase = request.framePass ? "framing" : discovery ? "fresh" : "reviewing";
          const pending = new Set(/** @type {Provider[]} */ (selected));
          publishProgress(dispatch, null, phase, selected);
          return askAll(selected, req, { ...opts, onSettled(provider) {
            pending.delete(provider);
            if (pending.size) publishProgress(dispatch, null, phase, [...pending]);
            else publishProgress(dispatch, null, "processing");
          } });
        }
        let peerPrompts;
        if (framing) {
          frameResults = await review({ ...peerReq, framePass: true });
          const passes = frameResults.map((r, i) => loop.framePassResult(r, selected[i]));
          dispatch.independentFrames = passes;
          dispatch.frameFacts = passes.map((pass, i) => {
            const r = frameResults[i];
            return { ...pass, kind: "frame", round: dispatch.round, model: r.model, reportedIdentity: r.isError ? null : r.identity ?? null,
              history: !!(peerReq.voiceNotes || peerReq.retain || peerReq.threadId), material: dispatch.material, ...signing.planBinding(dispatch),
              files: deliveryOf(r, dispatch.material).fileDelivery };
          });
          dispatch.dataToken = loop.roundBoundary(dispatch, blindFiles || [], "", dispatch.dataToken);
          peerReq.dataToken = dispatch.dataToken;
          peerPrompts = passes.map(pass => loop.prepareRound({ ...dispatch, status: "await_blind" }, pass).peerPrompt);
        }
        const voiceNotes = Object.fromEntries(selected.map((/** @type {Provider} */ p) => [p.name, [
          firstLook.voices.includes(p.name) && firstLook.note,
          full && !discovery && signoff.reviewNote(dispatch, p.name),
        ].filter(Boolean).join("\n")]));
        if (!discovery && (full || firstLook.voices.length)) peerReq.voiceNotes = voiceNotes;
        if (full) dispatch.sentHistory = !!(peerReq.voiceNotes || peerReq.retain || peerReq.threadId || peerPrompts);
        const reviews = await review(peerReq, peerPrompts);
        const peerResults = reviews.map((r, i) => frameResults[i]?.workspaceMutated ? { ...r, workspaceMutated: true } : r);
        const calls = [...frameResults, ...peerResults];
        if (full && calls.some(r => r.workspaceScanCapped)) dispatch.workspaceScanCapped = true;
        // A timer can fire a millisecond or two before its deadline: a fan-out cut by the deadline
        // has spent the rest of the budget, so the next dispatch does not start on a remainder of 1 ms.
        const endedAt = Date.now();
        const cut = deadlineAt !== undefined && endedAt >= deadlineAt - 2 && calls.some((/** @type {any} */ r) => r.isError && r.errorKind === "timeout");
        const fanMs = (cut ? Math.max(endedAt, /** @type {number} */ (deadlineAt)) : endedAt) - dispatchedAt;
        const spent = runCost.addRound(cur.spent, fanMs, calls.map((/** @type {any} */ r) => ({ source: r.provider, model: r.model, ms: r.ms, isError: r.isError, cached: r.cached, usage: r.usage, costUsd: r.costUsd, retried: r.retried })));
        runCost.addSamples(callSamples, calls, new Map(selected.map((/** @type {Provider} */ p) => [p.name, voiceConfig(p)])));
        const delivery = full ? peerResults.map(r => deliveryOf(r, dispatch.material)) : undefined;
        /** @type {{sawFiles:boolean, hadAccess?:boolean, fileNotes:any[]}[]} */
        const seen = delivery ?? sawFilesOf(selected, peerResults, blindFiles);
        // A workspace changed during the fan-out may have changed the files under every reader.
        const dirty = peerResults.some(r => r.workspaceMutated);
        const results = peerResults.map((r, i) => {
          const opinion = peerOpinion(r, selected[i], cur.mode);
          if (delivery) {
            opinion.fileDelivery = delivery[i].fileDelivery;
            opinion.walkerRoot = r.walkerRoot;
          }
          if (r.isError) return discovery && "text" in r && typeof r.text === "string" ? { ...opinion, text: r.text } : opinion;
          return { ...opinion, text: r.text, sawMaterial: hasReview ? (dirty ? false : seen[i].hadAccess ? undefined : seen[i].sawFiles) : !r.workspaceMutated };
        });
        // Keep the run's estimate stable. On a cold start the first complete sample supplies it.
        const roundMs = cur.roundMs ?? estimateFor(selected, cur.maxRounds).roundMs;
        if (discovery) {
          spent.rounds = cur.spent.rounds;
          const next = { ...loop.addFresh(dispatch, results[0], blindFiles), spent, roundMs };
          if (next.freshJoined && !cur.initialPeerNames.includes(cur.freshVoice)) {
            next.pinnedProviders = [...cur.pinnedProviders, cur.freshProvider];
          }
          jemit("state", { state: "fresh", round: cur.round, status: next.status, verdicts: results.map(journalVerdict) });
          const reply = await afterReview(next, { reviewFiles: next.material.files.map((/** @type {any} */ f) => f.path),
            fileBlind: !results[0].isError && !seen[0].sawFiles ? [cur.freshVoice] : [],
            workspaceMutated: next.workspaceMutated, workspaceScanCapped: next.workspaceScanCapped });
          settled = true;
          return reply;
        }
        const next = { ...loop.addOpinions(dispatch, results, blindFiles), spent, roundMs };
        const stopped = next.status === "stopped";
        if (next.stopReason && !stopped) return await terminateLoop(sid, next, next.stopReason);
        if (full && !stopped) await checkpoint(sid, next);
        if (!stopped) loopStore.put(sid, { ...next, initialPeerNames, announcedDropped: announced.concat(newlyDropped) });
        settled = !stopped;
        jemit("state", {
          state: "adjudicate", round: cur.round, status: next.status,
          verdicts: (next.results || []).map(journalVerdict),
        });
        const reply = {
          sessionId: sid,
          status: next.status,
          round: next.round,
          // An errored voice keeps its bounded message: that is where a codex login link and
          // code reach the host.
          // A dissent with no `[category]` bullets would otherwise reach the adjudicator as
          // "REQUEST_CHANGES (0 critical)" - nothing to accept or dismiss, so the same dissent
          // returns every round. Such a voice carries a bounded excerpt of its text instead.
          // sawFiles is a flag for the arbiter only; quorum and convergence ignore it.
          closing: !!next.closing,
          ...(full ? {} : { hostFindings: next.ledger.filter((/** @type {any} */ e) => e.source === "host" && e.round === next.round).map((/** @type {any} */ e) => ({ id: e.id, category: e.category, description: e.description, ...(e.condition ? { condition: true } : {}) })) }),
          ...(full && !stopped ? { ...(cur.scope !== next.scope ? { scope: next.scope } : {}), ledger: next.ledger, risks: next.risks.filter((/** @type {any} */ r) => r.round === next.round),
            needs: next.needs.filter((/** @type {any} */ n) => !n.how), material: next.material,
            unverified: next.unverified, droppedPaths: next.droppedPaths, followUpOnChangedMaterial: next.followUpOnChangedMaterial,
            voiceStates: next.voiceStates, independentFrames: next.independentFrames, ...signoff.binding(next), unacknowledged: signoff.unacknowledged(next) } : {}),
          // next.results carries the ledger id of every blocker. An APPROVE with a blocker counts as REQUEST_CHANGES.
          opinions: (next.results || []).map((/** @type {any} */ r, /** @type {number} */ i) => ({ source: r.source, structured: r.structured === true, ...(r.invalidReply ? { invalidReply: true } : {}), isError: r.isError, ...((full ? r.firstLook : firstLook.first.includes(r.source)) && !r.isError && r.verdict ? { firstLook: true } : {}), errorKind: r.errorKind, ...(r.message ? { message: r.message } : {}), verdict: r.verdict, ...(!r.isError && loop.effectiveVerdict(r) !== r.verdict ? { countsAs: loop.effectiveVerdict(r) } : {}), ...(!full && !r.isError && (r.structured !== true || (r.invalidReply && r.text)) ? { answer: r.text } : {}), criticalIssues: r.criticalIssues, ...(Array.isArray(r.notes) && r.notes.length ? { notes: r.notes } : {}), ...(Array.isArray(r.needs) && r.needs.length ? { needs: r.needs } : {}), ...(dissentExcerpt(r) ? { excerpt: dissentExcerpt(r) } : {}), model: r.model, servedModel: r.servedModel, reasoningEffort: r.reasoningEffort, ms: r.ms,
            ...(full ? { identity: r.identity, walkerRoot: r.walkerRoot, fileDelivery: r.fileDelivery, assumptions: r.assumptions, challenge: r.challenge, coverage: r.coverage, frame: r.frame, settled: r.settled, missingSettlements: r.missingSettlements } : {}),
            sawFiles: seen[i].sawFiles, ...(seen[i].hadAccess ? { hadAccess: true } : {}), ...(seen[i].fileNotes.length ? { fileNotes: seen[i].fileNotes } : {}),
            ...(/** @type {any} */ (r).workspaceMutated ? { workspaceMutated: true, warning: "this voice changed the workspace during a read-only run; treat its review as tainted (check git status)" } : {}) })),
          // Non-errored voices that did not see the files under review (all blind voices when there are none).
          fileBlind: results.filter((r, i) => !r.isError && !seen[i].sawFiles && !seen[i].hadAccess).map((r) => r.source),
          // What this round reviewed, and every voice (errored or not) whose read-only run changed the workspace.
          reviewFiles: full ? next.material.files.map((/** @type {any} */ f) => f.path) : hasReview ? cur.reviewFiles : [],
          workspaceMutated: full ? next.workspaceMutated : results.filter(r => r.workspaceMutated).map(r => r.source),
          workspaceScanCapped: next.workspaceScanCapped,
          // Peers the breaker has removed. Reported so the panel can say so ONCE
          // instead of relisting them as ERRORED every round.
          ...(newlyDropped.length ? { droppedProviders: newlyDropped } : {}),
          // Peers skipped BEFORE dispatch because they cannot answer (no CLI / no credential).
          ...(unavailable.length ? { unavailableProviders: unavailable } : {}),
          // Running totals of the reviewer calls: time, tokens, and price where `pricing` has the model.
          ...(stopped ? await terminateLoop(sid, next, next.stopReason) : stepMetrics(next, true)),
          note: stopped ? "Stop rule reached. No adjudication follows." : next.closing
            ? full ? "Closing round. Adjudicate every current blocker and risk. " + KEEP_FILES + " Check signedOff on the terminal reply."
              : "closing round: adjudicate, then call submit_adjudication; it ends the run (converged or unresolved), no revision follows. Give every CONDITION blocker of a reviewer the action 'condition' with its id, or the run does not converge. A condition of your own may also be dismissed"
            : "adjudicate the opinions, then call submit_adjudication with your verdict + per-blocker decisions (pass each blocker's id)"
              + (full ? ". " + KEEP_FILES : ""),
        };
        // An interrupted call loses this reply on the host's side; a repeated dispatch_peers returns it.
        const held = !full && !stopped && loopStore.get(sid);
        if (held) loopStore.put(sid, { ...held, dispatchReply: reply });
        return reply;
        } finally {
          // Any exit without a recorded round (an error return, a throw) releases the reservation,
          // so the session stays retryable. terminateLoop already took the session out.
          if (!settled) { const now = loopStore.get(sid); if (now && now.dispatching) loopStore.put(sid, cur); }
        }
      }

      if (action === "submit_adjudication") {
        const submitted = Array.isArray(args.decisions) ? args.decisions : [];
        let reviewed = cur;
        if (full && cur.status === "await_adjudication") {
          const snap = reviewMaterial.snapshot(cur.reviewRoot, cur.reviewFiles, cur.diff, true);
          if ("error" in snap) return snap;
          reviewed = { ...cur, material: snap.material, snapshots: [...cur.snapshots, { action, round: cur.round, ...snap.material }] };
          const changedPaths = reviewMaterial.changes(cur.dispatchMaterial, snap.material).map(c => c.path);
          if (changedPaths.length || signoff.binding(cur).materialHash !== signoff.binding(reviewed).materialHash) return await terminateLoop(sid, { ...reviewed, changedPaths }, "material-changed");
        }
        let next = loop.submitAdjudication(reviewed, { verdict: args.verdict, decisions: submitted, riskDecisions: args.riskDecisions });
        if (!full && cur.sentHashes && next.status === "converged") {
          const changedPaths = changedFiles(cur.sentHashes, fileHashes(cur.reviewRoot, cur.reviewFiles));
          if (changedPaths.length) next = { ...next, status: "unresolved", stopReason: "material-changed", changedPaths };
        }
        const decisions = full ? next.decisions : submitted;
        try {
          currentLogger().logEvent({
            event: "round", at: Date.now(), tool: "consensus", round: cur.round,
            verdict: typeof args.verdict === "string" ? args.verdict : null,
            converged: next.status === "converged",
            acceptedCritical: decisions.filter((/** @type {any} */ d) => d && d.action === "accept").length,
            voices: Array.isArray(cur.results) ? cur.results.length : undefined,
          });
        } catch { /* logging must never break the step */ }
        // submitAdjudication above already rejects a verdict outside the enum; check again here so
        // the journal never depends on that ordering.
        jemit("arbiter", { action: "submit_adjudication", round: cur.round, verdict: loop.VERDICTS.includes(args.verdict) ? args.verdict : null, decisions, text: JSON.stringify(decisions) });
        return await afterReview(next);
      }

      if (action === "submit_revision") {
        for (const field of ["end", "closing"]) {
          if (args[field] != null && typeof args[field] !== "boolean") {
            return { error: "argument-invalid", field, note: `${field} must be the JSON boolean true or false, not ${JSON.stringify(args[field])}. Nothing changed: call submit_revision again` };
          }
        }
        // A revision may replace the files under review: a file-blind voice sees nothing else.
        /** @type {{root:string, paths:string[]}|null} */
        let review = full || Array.isArray(cur.reviewFiles) && cur.reviewFiles.length ? { root: cur.reviewRoot, paths: cur.reviewFiles } : null;
        if (!full && Array.isArray(args.files) && !args.files.length) review = null;
        else if (filesGiven || (full && args.files !== undefined)) {
          const parsed = reviewFiles.parseFilesArg(args.files);
          if ("error" in parsed) return parsed;
          const hasCwd = typeof args.cwd === "string" && !!args.cwd;
          if (!review && !hasCwd) return { error: "cwd-required", note: "submit_revision needs cwd (the review root) when the loop has no files yet" };
          if (review && hasCwd) {
            let real = "";
            try { real = require("node:fs").realpathSync.native(args.cwd); } catch { /* mismatch below */ }
            if (real !== review.root) return { error: "cwd-mismatch", note: "submit_revision cwd must be the review root the loop already has; omit it to use that root" };
          }
          const ok = reviewFiles.initReviewFiles(review ? review.root : args.cwd, parsed.paths);
          if ("error" in ok) return full ? reviewMaterial.inputError(ok) : ok;
          review = /** @type {{root:string, paths:string[]}} */ (ok);
        }
        if (args.end === true) {
          if (full) return { error: "end-advisory-only", note: "a sign-off ends through its own rounds" };
          if (cur.dispatching) return { error: "dispatch-in-flight" };
          return await terminateLoop(sid, cur, "ended-by-host");
        }
        let revision = cur;
        let materialChanged = false;
        if (!full && review) {
          const now = reviewFiles.snapshotReviewFiles(review.root, review.paths);
          if ("error" in now) return { ...now, note: "a file under review cannot be read. If you removed it on purpose, send files without it, or files: [] when none is left" };
        }
        if (!full) materialChanged = rewritten(cur.reviewRoot, cur.sentHashes);
        let blindFiles;
        if (full && review && cur.status === "await_revision") {
          const snap = reviewMaterial.snapshot(review.root, review.paths, cur.diff);
          if ("error" in snap) return snap;
          if (!reviewMaterial.fitsInline(snap.files, cur.inlineVoices)) return reviewMaterial.tooLarge;
          blindFiles = snap.files;
          materialChanged = reviewMaterial.changes(cur.dispatchMaterial, snap.material).length > 0;
          revision = { ...cur, material: snap.material,
            reviewFiles: review.paths, reviewRoot: review.root };
        }
        let advanced = loop.submitRevision(revision, typeof args.revisedPlan === "string" ? args.revisedPlan : cur.currentPlan, args.diffSummary, { materialChanged, needsAnswered: args.needsAnswered, closing: args.closing === true, answers: Array.isArray(args.answers) ? args.answers : undefined });
        if (full) advanced = updateScope(sid, advanced);
        jemit("arbiter", { action: "submit_revision", round: cur.round, text: typeof args.revisedPlan === "string" ? args.revisedPlan : undefined });
        if (advanced.stopReason) return await terminateLoop(sid, advanced, advanced.stopReason);
        if (advanced.status === "unresolved") {
          if (full) return await afterReview(advanced);
          const report = finalizeStep(sid, advanced);
          const { finalReport, confidence } = report;
          const taken = loopStore.take(sid);
          const { id, persisted, errorCode } = taken ? persistConsensusStep(advanced, sid, report) : { id: null, persisted: false, errorCode: null };
          if (taken && cur.journaled) endStepRun(sid, advanced, { status: "unresolved", finalReport });
          return { ...terminalFields(advanced, report), ...(full ? { carry: report.carry } : {}), sessionId: id || undefined, loopSessionId: sid, persisted, ...(errorCode ? { persistError: errorCode } : {}), status: "unresolved", converged: false, confidence, finalReport };
        }
        if (full) await checkpoint(sid, advanced);
        const entered = enterBlind(advanced, review, blindFiles);
        // Re-stash originalPrompt EXPLICITLY across the revision loop-back (defensive,
        // mirrors the peerPrompt pin in record_blind) so a future pure-machine refactor
        // can't silently drop it and persist a revised plan as `question`.
        loopStore.put(sid, { ...entered.state, originalPrompt: cur.originalPrompt, reviewFiles: review ? review.paths : full ? cur.reviewFiles : undefined, reviewRoot: review ? review.root : cur.reviewRoot, startedAt: cur.startedAt, journaled: cur.journaled });
        return { ...(full ? { lineageId: advanced.lineageId, ...(cur.scope !== advanced.scope ? { scope: advanced.scope } : {}), voiceStates: advanced.voiceStates, droppedPaths: advanced.droppedPaths } : {}), sessionId: sid, status: entered.state.status, round: entered.state.round, closing: !!entered.state.closing, ...(filesGiven && review ? { reviewFiles: review.paths } : {}), blindPrompt: entered.blindPrompt, note: entered.state.closing ? "closing round - write your blind verdict, then call record_blind" : "next round - write your blind verdict, then call record_blind" };
      }

      return { error: `unknown action: ${action}` };
    } catch (e) {
      if (e instanceof SignoffError) return { error: e.code, detail: e.message, ids: e.ids };
      // A wrong-order action throws from the state-machine guard (assertStatus).
      const msg = String((e && /** @type {any} */ (e).message) || e);
      return { error: /expected status/.test(msg) ? "unexpected-action-for-status" : "step-failed", detail: msg };
    }
  }

  /**
   * Read-only run analytics for the `analyze` tool: tail the opt-in debug log,
   * read recent persisted sessions, and return aggregated stats + advisory
   * recommendations (core/analyze.js). Writes nothing. Tail-bounds the log read so
   * a large file cannot bloat memory, and drops the partial first line.
   * @param {any} args  // untrusted JSON-RPC tool arguments
   * @returns {import("../../core/analyze.js").Analysis}
   */
  /**
   * @param {any} args
   * @returns {import("../../core/analyze.js").Analysis|{error:string, detail:string}}
   */
  function runAnalyze(args) {
    const fs = require("node:fs");
    const cfg = getConfig() || {};
    const dbg = cfg.debug || {};
    const debugEnabled = !!dbg.enabled;
    const logPath = (typeof dbg.path === "string" && dbg.path) || resolveDebugLogPath();

    // A bad `since` is an ERROR, not a silent fallback. `limitBytes`/`sessions` degrade
    // quietly because a wrong value there costs completeness; a wrong window costs truth -
    // you would get an all-time report labelled "24h".
    const nowMs = Date.now();
    const filters=require('../../core/config-analysis.js').validateFilters(args);
    if(filters.error)return {...filters,detail:filters.error};
    /** @type {number|null} */
    let windowMs = null;
    if (args.since !== undefined && args.since !== null) {
      const parsed = analyzeCore.parseWindowMs(args.since);
      if (!parsed.ok) return { error: "invalid-since", detail: parsed.error };
      windowMs = parsed.ms;
    }

    // With a window and no explicit limitBytes, widen the read: the byte tail is applied
    // BEFORE the time filter, so a narrow tail would silently return a shorter period than
    // the caller asked for. Either way the cap is hard - a ceiling a caller can raise is
    // not a ceiling.
    const explicitLimit = Number.isInteger(args.limitBytes) && args.limitBytes > 0 ? Math.min(args.limitBytes, MAX_LOG_BYTES) : null;
    const limitBytes = explicitLimit != null ? explicitLimit : windowMs != null ? MAX_LOG_BYTES : DEFAULT_LOG_BYTES;
    let text = "";
    let logTruncated = false;
    try {
      const fd = fs.openSync(logPath, "r");
      try {
        const size = fs.fstatSync(fd).size;
        const start = size > limitBytes ? size - limitBytes : 0;
        logTruncated = start > 0;
        const len = size - start;
        if (len > 0) {
          const buf = Buffer.alloc(len);
          fs.readSync(fd, buf, 0, len, start);
          text = buf.toString("utf8");
          if (start > 0) {
            const nl = text.indexOf("\n");
            if (nl >= 0) text = text.slice(nl + 1);
          }
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // Missing/unreadable log -> no timing data; buildAnalysis flags insufficientData.
    }
    const events = analyzeCore.parseDebugLog(text);

    // Agreement lens: only when persistence is on (otherwise there are no records).
    /** @type {any[]} */
    const records = [];
    const persist = persistEnabled();
    let sessionsTruncated = false;
    if (persist) {
      // -1 (or omitted) means "no caller cap", still bounded by MAX_SESSION_RECORDS.
      const raw = args.sessions;
      const cap = Number.isInteger(raw) && raw > 0 ? Math.min(raw, MAX_SESSION_RECORDS) : MAX_SESSION_RECORDS;
      // One shared evaluation time selects all evidence in the aggregator.
      // listSessions is newest-mtime-first, but it only sorts AFTER stat-ing every entry,
      // so there is no sound way to bound the enumeration without losing recency. Bound the
      // PARSE instead: take the newest `cap` records, then apply the window to those.
      const entries = sessions.listSessions({ dir: sessionsDir });
      let read = 0;
      for (const e of entries) {
        if (read >= cap) {
          sessionsTruncated = true;
          break;
        }
        // Count the ATTEMPT, not the success: a corrupt record still costs a read and a
        // parse, so charging only parsed records would let a directory of broken files
        // blow straight through the budget.
        read += 1;
        const rec = sessions.readSession(e.id, { dir: sessionsDir });
        if (!rec) continue;
        // Select by pinned run start in the shared aggregator. Older records
        // without that provenance fall back to their record timestamp.
        records.push(rec);
      }
    }
    const journals=require('../dashboard/runs.js').createRunIndex({runsDir:require('../../core/paths.js').resolveRunsDir(),sessionsDir,maxRecords:1000,maxFileBytes:2*1024*1024});
    const allRuns=journals.list();
    return require('../../core/config-analysis.js').analyzeConfigs(events, records, allRuns.slice(0,1000), cfg, {
      logPath,
      debugEnabled,
      sessionsPersist: persist,
      sessionsDir,
      windowMs,
      nowMs,
      since: typeof args.since === "string" ? args.since : null,
      configuredOnly: args.configuredOnly !== false, configId:args.configId,activationId:args.activationId,groupBy:args.groupBy,
      history: historyDir ? require("../../core/config-history.js").readHistory(historyDir) : [],
      configError: typeof getConfigError === "function" ? getConfigError() : null,
      truncated: { log: logTruncated, sessions: sessionsTruncated, runs:journals.truncated()||allRuns.length>1000 },
    });
  }

  /**
   * @param {string} name
   * @param {any} args  // untrusted JSON-RPC tool arguments
   */
  async function call(name, args) {
    if (!isToolVisible(name, surface())) throw new Error(hiddenToolMessage(name));
    // The clock the host's per-tool-call cap (MCP_TOOL_TIMEOUT) runs on. Taken at entry,
    // BEFORE the health probes and selection, so sequential legs are fitted against the
    // host's own view of elapsed time, not an optimistic later one.
    const toolStartedAt = Date.now();
    // The named expert tools (architect, etc.) carry the expert in the TOOL
    // NAME, not in args.expert. For a named expert tool the tool name MUST win
    // (otherwise args.expert could pick a contradictory persona vs. the selected
    // providers). args.expert is only honored on non-named tools (ask-*), and is
    // type-guarded since it is untrusted JSON-RPC input.
    const namedExpert = EXPERTS.includes(name) ? name : undefined;
    const argExpert = typeof args.expert === "string" ? args.expert : undefined;
    const expert = namedExpert || argExpert;
    /** @type {DelegationRequest} */
    const req = {
      prompt: args.prompt,
      signal:runContext.getStore()?.signal,timeoutPolicy:dispatchConfig().timeoutPolicy,provenance:require("../../core/config-history.js").safeProvenance(runContext.getStore()),
      expert: args.expert,
      developerInstructions: args.developerInstructions,
      cwd: args.cwd,
      reasoningEffort: args.reasoningEffort,
      preset: typeof args.preset === "string" ? args.preset : undefined,
      files: args.files,
    };
    if (name === "codex-login") {
      const codex = /** @type {any} */ (registry.get("codex"));
      if (!codex || typeof codex.login !== "function") return jsonResult({ status: "unavailable", message: "GPT (Codex) is not part of this server." });
      if (((getConfig().providers || {}).codex || {}).enabled === false) {
        return jsonResult({ status: "unavailable", message: "GPT (Codex) is disabled in config (providers.codex.enabled: false)." });
      }
      // No CLI (or a shim-only install) is not something a login can fix. "No credential" is:
      // health reports it ok while login on first use is on.
      const health = await Promise.resolve().then(() => codex.health()).catch((/** @type {any} */ e) => ({ ok: false, reason: String((e && e.message) || e) }));
      if (!(health && health.ok)) return jsonResult({ status: "unavailable", message: (health && health.reason) || "codex health check failed" });
      return jsonResult(await codex.login(fitToHostBudget({}, toolStartedAt)));
    }
    if (name === "panel") {
      // Echo the EXACT set ask-all would dispatch (same selection function, same
      // fanout cap), WITHOUT calling any provider. The command issues one ask-one
      // per name in parallel for visible per-provider progress.
      // `for: "consensus"` echoes the consensus panel instead (uncapped, consensus delegates).
      const { unhealthy, needsLogin } = await probeHealth(providers);
      const sel = { config: dispatchConfig(), expert: expert || "", unhealthy };
      const forConsensus = args.for === "consensus" || surface() === "consensus";
      const picked = forConsensus ? { ...registry.selectForConsensus(sel), omitted: [] } : registry.selectForAskAll(sel);
      // What each voice runs, read from the same settings snapshot the pin uses (null: the CLI's own default).
      /** @type {Record<string, string|null>} */ const models = {};
      const pinned=picked.providers.map(p=>{
        const base=p.resolveSettings?.({prompt:''})||{},fixedModelEffort=p.capabilities?.fixedModelEffort===true;
        models[p.name] = voiceModel(p);
        return {...p,resolveSettings:(/** @type {any} */ req)=>({...base,
          model:fixedModelEffort?base.model:req.model??base.model,
          preset:req.preset??base.preset,
          reasoningEffort:fixedModelEffort?base.reasoningEffort:req.reasoningEffort??((req.context==='consensus'?base.consensusEffort:base.askEffort)==='inherited / unknown'?undefined:(req.context==='consensus'?base.consensusEffort:base.askEffort)),
          temperature:req.temperature??base.temperature,timeoutMs:req.timeoutMs??base.timeoutMs})};
      });
      const names = pinned.map((/** @type {Provider} */ p) => p.name);
      // Open the /ask-all fan-out run here: the parallel ask-one calls that follow join it by
      // this runId. A local journal write only - no provider call, no login. The consensus
      // panel opens nothing (consensus-step init opens that run).
      const run = forConsensus ? undefined : beginRun("ask-all", "fanout", expert, names, args.prompt, undefined, args.cwd);
      if (run) rememberPanelRun(run.runId);
      const fanoutId=forConsensus?undefined:groups.create(pinned,{...runContext.getStore(),runId:run?.runId});
      if(fanoutId&&run)groupByRun.set(run.runId,fanoutId);
      return jsonResult({
        ...(run && journal.enabled() ? { runId: run.runId } : {}),
        ...(fanoutId?{fanoutId}:{}),
        providers: names,
        models,
        omitted: (Array.isArray(picked.omitted) ? picked.omitted : []).map((/** @type {any} */ o) => (o && o.alias) || String(o)),
        // Built-ins that cannot answer right now (no CLI, no credential), with the reason.
        unavailable: picked.unavailable,
        // Panel members with no login yet: run `codex-login` BEFORE dispatching so they answer
        // from the first call. Stat-only - panel itself never starts a login.
        needsLogin: names.filter((n) => needsLogin.has(n) || needsLogin.has(n.split(":")[0])),
      });
    }
    if (name === "ask-one") {
      // Resolve ONE provider by name from the SAME selection set (so a pinned
      // openrouter:<alias> resolves and a disabled/over-cap one is rejected).
      const want = typeof args.provider === "string" ? args.provider : "";
      const { providers: selected, unavailable } = registry.selectForAskAll({ config: dispatchConfig(), expert: expert || "", unhealthy: await unhealthyMap(providers) });
      const fanoutId=typeof args.fanoutId==='string'?args.fanoutId:groupByRun.get(args.runId);
      const joined=fanoutId?groups.join(fanoutId,want,req):null;
      if(joined?.error)return jsonResult({error:joined.error});
      const p = joined?.provider || selected.find((x) => x.name === want);
      let disposeSignals=()=>{};
      if(joined){
        const configuredTimeoutMs=p.resolveSettings?.({...req,timeoutMs:undefined})?.timeoutMs;
        const shared=joined.group.context.config?.timeoutPolicy!=='per-provider';
        runContext.enterWith(joined.group.context);
        req.provenance={...require("../../core/config-history.js").safeProvenance(joined.group.context),configuredTimeoutMs,limitingReason:shared?'longest-peer / outer budget':'per-provider'};
        req.deadlineAt=joined.deadlineAt;
        if(shared){req.deadlineOrigin=joined.deadlineOrigin;req.sharedBy=joined.sharedBy;req.sharedLimitMs=joined.sharedLimitMs;}
        req.timeoutMs=shared?Math.max(1,joined.deadlineAt-Date.now()):req.timeoutMs??configuredTimeoutMs;
        const combined=require('../../core/signals.js').combineSignals([joined.signal,...(req.signal?[req.signal]:[])]);
        req.signal=combined.signal;disposeSignals=combined.dispose;
      }
      if (!p) {
        // A disabled provider is simply absent from the panel; say so, and how to turn it back on.
        const base = want.split(":")[0];
        if (base && !providerEnabled(dispatchConfig(), base)) return jsonResult({ result: disabledResult(base) });
        const dead = (unavailable || []).find((u) => u.name === want);
        return jsonResult({
          error: dead ? `provider "${want}" is unavailable: ${dead.reason}` : `provider "${want}" is not in the active panel`,
          panel: selected.map((x) => x.name),
          unavailable,
        });
      }
      const { trace, own } = joined?{trace:{journal,runId:joined.group.context.runId,role:/** @type {const} */ ('peer'),provenance:require("../../core/config-history.js").safeProvenance(joined.group.context)},own:false}:singleTrace("ask-one", args, expert, p.name);
      try {
        const result = await askOne(p, withPersona(req, expert), { logger: currentLogger(), tool: "ask-one", cache: resultCache, orientationFiles: orient(req), startedAt: toolStartedAt, trace });
        if (own) endRun(trace, { status: result.isError ? "error" : "done" });
        return jsonResult({ result });
      } finally {disposeSignals();if(fanoutId)groups.settle(fanoutId,want);}
    }
    if (name === "analyze") {
      return jsonResult(runAnalyze(args));
    }
    if (name === "ping-models") {
      return jsonResult(await require("./ping.js").runPing({ registry, providers, config: dispatchConfig(), probeHealth, askOne, logger: currentLogger(), startedAt: toolStartedAt, signal: req.signal }));
    }
    if (name === "doctor") {
      const paths = require("../../core/paths.js");
      // Session verdict counts come from analyze; with persistence off there are no records to count.
      // A failing analyze only loses that one info finding, never the health check.
      let meta = null;
      try { meta = persistEnabled() ? /** @type {any} */ (runAnalyze({ sessions: 20, configuredOnly: false })).meta || null : null; } catch { /* no verdict info */ }
      return jsonResult(await require("./doctor.js").runDoctor({
        providers, cwd: typeof args.cwd === "string" ? args.cwd : process.cwd(), liveConfig: dispatchConfig(), configPath: configPath || paths.resolveConfigPath(), sessionsDir: sessionsDir || paths.resolveSessionsDir(),
        shellSessionsDir: typeof args.shellSessionsDir === "string" ? args.shellSessionsDir : undefined, analyzeMeta: meta,
      }));
    }
    if (name === "ask-all") {
      // selectForAskAll returns a FLAT provider list: enabled built-ins + per-alias OR wrappers.
      const { payload, parts } = await runAskAll(req, expert, { startedAt: toolStartedAt });
      const { id: sid } = persistRun("ask-all", req, expert, parts);
      if (sid) payload.sessionId = sid;
      return jsonResult(payload);
    }
    if (name === "consensus") {
      // The unified consensus tool: the full convergence loop (provider arbiter) by
      // default, or a single arbiter synthesis pass with synthesizeAlways:true. One
      // engine, one return shape (split verdict/synthesis). Persisted as tool:"consensus"
      // with the mode flag so session-revisit replays the same mode. parts is null on a
      // loop error path (no-arbiter/insufficient-peers) - skip the write.
      const { payload, parts } = await runConsensusTool(req, expert, {
        startedAt: toolStartedAt,
        synthesizeAlways: args.synthesizeAlways === true,
        // Clamp the per-call override to the same hard cap the config path uses (50),
        // so a caller cannot drive an unbounded paid loop.
        maxRounds: Number.isInteger(args.maxRounds) && args.maxRounds > 0 ? Math.min(args.maxRounds, 50) : undefined,
      });
      if (parts) {
        const { id: sid } = persistRun("consensus", req, expert, parts);
        if (sid) payload.sessionId = sid;
      }
      return jsonResult(payload);
    }
    if (name === "consensus-step") {
      // Client-driven, host-arbitrated loop. State lives in the ephemeral loop
      // store by sessionId; the host model drives one action per call.
      const reply = await runConsensusStep(args, expert, toolStartedAt);
      const sid = args.action === "init" ? reply.loopSessionId ?? reply.sessionId : args.sessionId;
      const recorded = reply.finalReport && recordedRuns.get(sid);
      const askRating = !!recorded?.answered && !recorded.asked && getConfig()?.stats?.askRating === true;
      if (askRating) Object.assign(recorded, { asked: true, named: require("../../core/run-record.js").collector(path.dirname(/** @type {string} */ (statsFile))) });
      // A copy: a sign-off keeps its reply and sends it again.
      // What the user sees stands first, so that a reader of a cut reply still finds it.
      const answer = (/** @type {any} */ r) => ({ ...(askRating ? { askRating: askRatingText(recorded.run, r.progress?.sentence ?? "", recorded.named) } : {}),
        ...(args.action === "init" && state && state.mode !== "signoff" ? { reviewers: runCost.progressOf({ ...state, spent: { rounds: 0, reviewerMs: 0, hostMs: 0 }, budgetMs: null, roundMs: null }).panel, ...(state.config?.look === "minimal" ? { look: "minimal" } : {}) } : {}),
        ...(r.say ? { status: r.status, say: r.say, progress: r.progress } : {}), ...r });
      const state = sid && loopStore.get(sid);
      if (state) publishProgress(state, reply, undefined, undefined, args);
      if (state?.mode === "signoff" && reply.finalReport) {
        try { reply.summaryPath = require("../../core/signoff-summary.js").writeSummary(state, reply, sessionsDir); }
        catch { delete reply.summaryPath; }
      }
      if (state?.mode !== "signoff") return jsonResult(answer(reply));
      const dir = path.join(resolveSignoffDir(), state.loopSessionId);
      return jsonResult(require("../../core/signoff-summary.js").fileLargeFields(answer(reply), dir, `${String(args.action)}-r${state.round}`));
    }
    if (name === "session-get") {
      if (!persistEnabled()) return disabledMsg();
      const rec = sessions.readSession(String(args.sessionId == null ? "" : args.sessionId), { dir: sessionsDir });
      if (!rec) return notFoundMsg(args.sessionId);
      return jsonResult({ session: rec });
    }
    if (name === "session-annotate") {
      if (!persistEnabled()) return disabledMsg();
      const cfg = sessionsCfg();
      const updated = sessions.annotateSession(
        String(args.sessionId == null ? "" : args.sessionId),
        String(args.note == null ? "" : args.note),
        { dir: sessionsDir, maxRecords: cfg.maxRecords, maxAgeDays: cfg.maxAgeDays }
      );
      if (!updated) return notFoundMsg(args.sessionId);
      return jsonResult({ session: updated });
    }
    if (name === "session-revisit") {
      if (!persistEnabled()) return disabledMsg();
      const rec = sessions.readSession(String(args.sessionId == null ? "" : args.sessionId), { dir: sessionsDir });
      if (!rec) return notFoundMsg(args.sessionId);
      // Re-run the ORIGINAL question with the CURRENT providers/config via the same
      // path, then write a CHILD record linked by parentId. Re-run (not replay):
      // revisit's purpose is to re-evaluate against the current context.
      const childExpert = rec.expert || undefined;
      // Carry the original attachment REFS so the re-run sees the same file
      // context the parent did (paths were scrubbed on write).
      const childFiles = Array.isArray(rec.files) && rec.files.length ? rec.files : undefined;
      // Build childReq EXPLICITLY from the persisted record (+ cwd) - do NOT spread
      // `req`, or a raw caller could smuggle developerInstructions/reasoningEffort
      // into the rerun even though session-revisit only advertises sessionId + cwd.
      /** @type {DelegationRequest} */
      const childReq = {
        prompt: rec.question,
        expert: childExpert,
        files: childFiles,
        cwd: typeof args.cwd === "string" ? args.cwd : undefined,
      };
      // Route by the ORIGINAL tool. A "consensus" record re-runs the consensus tool,
      // REPLAYING its mode (the loop, or a synthesize pass) from the stored flag - a
      // missing flag means loop. The consensus path can return parts:null on a loop
      // error; ask-all always carries parts. (Records written before this PR are
      // unsupported - pre-1.0, no users; wipe the local session store if any exist.)
      const tool = rec.tool === "ask-all" ? "ask-all" : "consensus";
      const { payload, parts } = tool === "ask-all"
        ? await runAskAll(childReq, childExpert, { noCache: true })
        : await runConsensusTool(childReq, childExpert, { synthesizeAlways: rec.synthesizeAlways === true });
      if (parts) {
        const { id: sid } = persistRun(tool, childReq, childExpert, { ...parts, parentId: rec.id });
        if (sid) payload.sessionId = sid;
      }
      payload.parentId = rec.id;
      return jsonResult(payload);
    }
    if (Object.prototype.hasOwnProperty.call(ASK_PROVIDER, name)) {
      let p = registry.get(ASK_PROVIDER[name]);
      if (!p) return { content: [{ type: "text", text: JSON.stringify({ error: `provider ${ASK_PROVIDER[name]} not registered` }) }] };
      if (name === "ask-gpt") p = (await gptOnBedrock(p)) || p;
      if (!providerEnabled(dispatchConfig(), p.name.split(":")[0])) return { content: [{ type: "text", text: JSON.stringify({ result: disabledResult(p.name) }) }] };
      if (name === "ask-openrouter") {
        const or = dispatchConfig().openrouter || {};
        const dm = or.defaultModel;
        const matched = (or.models || []).find((/** @type {any} */ m) => m.alias === dm && (m.provider || "openrouter") === "openrouter");
        if (matched) {
          if (!req.model) req.model = matched.model;
          if (!req.preset && matched.preset) req.preset = matched.preset;
          if (!req.reasoningEffort && matched.reasoning_effort) req.reasoningEffort = matched.reasoning_effort;
          req.stream ??= matched.stream;
          if (req.maxTokens === undefined && matched.maxTokens !== undefined) req.maxTokens = matched.maxTokens;
        }
        if (!req.preset) {
          req.preset = or.preset || (or.defaults && or.defaults.preset);
        }
      }
      const { trace, own } = singleTrace(name, args, expert, p.name);
      const result = await askOne(p, withPersona(req, expert), { logger: currentLogger(), tool: "ask-one", cache: resultCache, orientationFiles: orient(req), startedAt: toolStartedAt, trace });
      if (own) endRun(trace, { status: result.isError ? "error" : "done" });
      return { content: [{ type: "text", text: JSON.stringify({ result }) }] };
    }
    if (EXPERTS.includes(name)) {
      const { providers: selected, unavailable } = registry.selectForAskAll({ config: dispatchConfig(), expert: name, unhealthy: await unhealthyMap(providers) });
      const trace = beginRun(name, "fanout", name, selected.map((/** @type {Provider} */ p) => p.name), req.prompt, undefined, req.cwd);
      const results = await askAll(selected, withPersona({ ...req, expert: name }, expert), { logger: currentLogger(), tool: name, cache: resultCache, orientationFiles: orient(req), startedAt: toolStartedAt, trace: trace && { ...trace, role: "peer" } });
      endRun(trace, { status: fanoutStatus(results) });
      // An empty `results` with no reason is indistinguishable from "nobody had anything to
      // say"; the skipped peers and why ride along.
      return { content: [{ type: "text", text: JSON.stringify({ results, unavailable }) }] };
    }
    throw new Error(`unknown tool: ${name}`);
  }

  /** @type {Map<string,AbortController>} */const activeRequests=new Map();
  /** @param {any} msg */
  async function handle(msg) {
    // A reply to a request WE sent (elicitation): route it, never answer it.
    if (msg && msg.method === undefined && msg.id !== undefined) {
      const settle = pendingRequests.get(String(msg.id));
      if (settle) { pendingRequests.delete(String(msg.id)); settle(msg); }
      return undefined;
    }
    if(msg?.method==='notifications/cancelled'){activeRequests.get(String(msg.params?.requestId))?.abort();return undefined;}
    try {
      if (msg.method === "initialize") {
        clientCapabilities = (msg.params && msg.params.capabilities) || {};
        // The client's version when we speak it, else our latest; a client that names none
        // keeps the version this server always answered. Elicitation needs 2025-06-18+.
        const requested = msg.params && msg.params.protocolVersion;
        const protocolVersion = typeof requested !== "string" ? "2024-11-05" : PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0];
        negotiatedVersion = protocolVersion;
        // Capture the client name (hint for the arbiter default; see isClaudeHost).
        const ci = msg.params && msg.params.clientInfo;
        if (ci && typeof ci.name === "string") clientName = ci.name;
        // `logging: {}` advertises that we emit `notifications/message` (Phase 4 spike).
        // serverInfo.version is SYNCED FROM version.json by .github/release/pre-commit.js,
        // and checked by the validate workflow plus test M9 in test/mcp-server.test.js. Both
        // find it by matching the shape of the return statement below, so do not reformat
        // that line (quotes, spacing, key order) - the sync would silently stop finding it.
        // Deliberately not restated here: a comment carrying that shape would shadow the
        // real line and the sync would rewrite the comment instead.
        return { jsonrpc: "2.0", id: msg.id, result: { protocolVersion, capabilities: { tools: {}, logging: {} }, serverInfo: { name: "deliberation-mcp", version: "4.21.0" } } };
      }
      if (msg.method === "logging/setLevel") {
        const level = msg.params && msg.params.level;
        if (!setLogLevel(level)) return { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `invalid log level: ${String(level)}` } };
        return { jsonrpc: "2.0", id: msg.id, result: {} };
      }
      if (msg.method === "tools/list") return { jsonrpc: "2.0", id: msg.id, result: { tools: toolList(surface()) } };
      if (msg.method === "tools/call") {
        const controller=new AbortController();activeRequests.set(String(msg.id),controller);
        try {
          const result = await runContext.run({...history.observe(),config:structuredClone(activeConfig()),signal:controller.signal,runId:journal.newRunId(),startedAt:Date.now()},()=>call(msg.params.name, msg.params.arguments || {}));
          return { jsonrpc: "2.0", id: msg.id, result };
        }finally{activeRequests.delete(String(msg.id));}
      }
      return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } };
    } catch (e) {
      const err = /** @type {any} */ (e);
      return { jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String((err && err.message) || err) } };
    }
  }

  return { handle, toolList: () => toolList(surface()), confirmLogin, close:()=>{for(const c of activeRequests.values())c.abort();activeRequests.clear();groups.close();history.close();}, history, activeConfig };
}

/**
 * The stdio read loop, one call per data chunk. A partial trailing line is kept for the next
 * chunk. Replies to our own requests (elicitation) are routed FIRST: a tool call earlier in
 * this batch may be the one waiting on them, and requests below are awaited in turn. Each
 * chunk is its own async call, so a reply in a LATER chunk is routed while an earlier call
 * still waits.
 * @param {{handle: (msg: any) => Promise<any>}} srv
 * @param {(msg: any) => void} out
 * @returns {(chunk: string|Buffer) => Promise<void>}
 */
function makeLineReader(srv, out) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  return async (chunk) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    /** @type {any[]} */ const msgs = [];
    for (const line of lines) {
      const l = line.trim();
      if (!l) continue;
      try { msgs.push(JSON.parse(l)); } catch { /* not JSON-RPC */ }
    }
    for (const msg of msgs) if (msg && msg.method === undefined) await srv.handle(msg);
    const pending=[];
    for (const msg of msgs) {
      if (!msg || msg.method === undefined) continue;
      const respond=async()=>{const res=await srv.handle(msg);if(msg.id!==undefined&&res!==undefined)out(res);};
      if(msg.method==='tools/call')pending.push(respond());
      else await respond();
    }
    await Promise.all(pending);
  };
}

/**
 * The OpenRouter bridge, adjusted for Bedrock's request shape: the output limit goes out as
 * `max_completion_tokens`, and effort "none" omits `reasoning_effort` (as on the Grok
 * provider), because models such as Amazon Ergo-1.0 answer 400 to "none".
 * @param {any} bridge
 */
function bedrockBridge(bridge) {
  return { ...bridge, callOpenRouter: (/** @type {any} */ a) => bridge.callOpenRouter({
    ...a, maxTokensParam: "max_completion_tokens", reasoningEffort: a.reasoningEffort === "none" ? undefined : a.reasoningEffort,
  }) };
}

/**
 * Bedrock's OpenAI-compatible endpoint: providers.bedrock.apiBase, else the bedrock-runtime
 * host in providers.bedrock.region, then AWS_REGION, then AWS_DEFAULT_REGION, then us-east-1.
 * A source that is not an AWS region code is skipped.
 * @param {{apiBase?: string, region?: string}|undefined} block  resolved providers.bedrock
 * @param {Record<string, string|undefined>} env
 */
function bedrockApiBase(block, env) {
  if (block && block.apiBase) return block.apiBase;
  // The region becomes part of the host that receives the key or the signature, so endpoint and
  // signer share one resolver, which skips any source that is not a region code.
  return `https://bedrock-runtime.${require("../../core/aws-auth.js").awsRegion(block && block.region, env)}.amazonaws.com/openai/v1`;
}

/**
 * The composition root: config reader, the four providers wired to their bridges, and the
 * session store dir. Shared by the stdio server and the dashboard's health endpoint.
 * @param {{getServer?: () => any}} [opts]  getServer returns the built MCP server (for codex login dialogs), or null
 * @returns {{providers: Provider[], getConfig: () => any, getConfigError: () => (string|null), sessionsDir: string, historyDir: string}}
 */
function makeRuntime({ getServer = () => null } = {}) {
  const { makeOpenAICompatibleProvider } = require("../../core/providers/openai-compatible.js");
  const { makeGrokProvider } = require("../../core/providers/grok.js");
  const { makeAntigravityProvider } = require("../../core/providers/antigravity.js");
  const { makeGeminiProvider, makeGeminiApiProvider } = require("../../core/providers/gemini.js");
  const { makeCodexProvider } = require("../../core/providers/codex.js");
  const { makeClaudeProvider } = require("../../core/providers/claude.js");
  const configMod = /** @type {any} */ (require("../openrouter/config.js"));
  const { makeConfigReader, DEFAULT_API_BASE, DEFAULT_API_KEY_ENV, isCustomApiBase } = configMod;
  const reader = makeConfigReader(require("../../core/paths.js").resolveConfigPath());
  /** @returns {any} */
  const getConfig = () => (reader.get().resolved || { providers: {}, openrouter: {} });
  // Expose the last config load error (e.g. JSON parse failure) so the consensus
  // handler can surface a broken config.json as a warning rather than swallow it.
  /** @returns {(string|null)} */
  const getConfigError = () => {
    const r = reader.get();
    return r && r.ok === false ? (r.error || "config load failed") : null;
  };

  const initialOr = (getConfig().openrouter) || {};
  const initialProviders = getConfig().providers || {};
  const geminiCfg = initialProviders.gemini || {};
  const grokCfg = initialProviders.grok || {};
  const codexCfg = initialProviders.codex || {};
  // Per-call wall-time ceiling. The precedence ladder (providers.<name>.timeout >
  // providers.defaults.timeout > adapter built-in) is resolved in the config layer, so
  // this just reads the resolved value; undefined leaves the adapter on its own default.
  // Read ONCE here like model/reasoningEffort - a change needs an MCP restart.
  const providerTimeout = (/** @type {string} */ name) => (initialProviders[name] || {}).timeout;
  const awsAuth = require("../../core/aws-auth.js");
  const bedrockCfg = initialProviders.bedrock || {};
  const bedrockRegion = awsAuth.awsRegion(bedrockCfg.region);
  const bedrockBase = bedrockApiBase(bedrockCfg, process.env);
  /** @type {Provider[]} */
  // Composition root: core is transport-agnostic, so wire each adapter to its
  // bridge here. Codex spawns the `codex` CLI directly and needs no bridge.
  // The server is built after the providers (it holds the client's capabilities); codex asks
  // it, through getServer, to show a device-login code in the host's UI.
  const providers = [
    // deviceLogin: with no working ChatGPT login, the first GPT call starts
    // `codex login --device-auth` and shows its link + code (a host dialog when the client
    // supports MCP elicitation, else in the result) instead of failing.
    makeCodexProvider({
      model: codexCfg.model,
      reasoningEffort: codexCfg.reasoningEffort,
      consensusReasoningEffort: codexCfg.consensusReasoningEffort,
      timeoutMs: providerTimeout("codex"),
      deviceLogin: true,
      // Every argument forwarded: the third is the AbortSignal that cancels an abandoned dialog.
      confirmLogin: (prompt, waitMs, signal) => {
        const srv = getServer();
        return srv ? srv.confirmLogin(prompt, waitMs, signal) : Promise.resolve(/** @type {const} */ ("none"));
      },
    }),
    makeClaudeProvider({ ...initialProviders.claude, inlineFiles: require("../openrouter/files.js").inlineFiles }),
    // providers.<name>.{model,reasoningEffort,timeout} are read ONCE here (constructor
    // args), so unlike the hot-reloading models map a change needs an MCP restart. Absent
    // -> undefined, letting each adapter fall through to its env var then its built-in
    // (for codex: its own ~/.codex/config.toml).
    // Advisory Gemini calls use the AI Studio key when GEMINI_API_KEY is set (or transport "api");
    // agy stays for installs without a key, for providers.gemini.transport "agy", and for
    // implementation outside transport "api". The key is never handed to agy.
    makeGeminiProvider({
      agy: makeAntigravityProvider({
        bridge: require("../gemini/index.js"),
        model: geminiCfg.model,
        timeoutMs: providerTimeout("gemini"),
      }),
      api: makeGeminiApiProvider({
        bridge: require("../openrouter/index.js"),
        model: geminiCfg.apiModel,
        stream: geminiCfg.stream,
        timeoutMs: providerTimeout("gemini"),
      }),
      transport: geminiCfg.transport,
    }),
    makeGrokProvider({
      bridge: require("../grok/index.js"),
      model: grokCfg.model,
      reasoningEffort: grokCfg.reasoningEffort,
      consensusReasoningEffort: grokCfg.consensusReasoningEffort,
      timeoutMs: providerTimeout("grok"),
    }),
    makeOpenAICompatibleProvider({
      name: "openrouter",
      apiBase: initialOr.apiBase || DEFAULT_API_BASE,
      apiKeyEnv: DEFAULT_API_KEY_ENV,
      // A keyless proxy (vLLM, ...) behind providers.openrouter.apiBase stays healthy without
      // OPENROUTER_API_KEY; OpenRouter itself still needs it.
      keyOptional: isCustomApiBase(initialOr.apiBase || DEFAULT_API_BASE),
      resolveModel: (req) => {
        if (req.model !== undefined) return req.model;
        const or = getConfig().openrouter;
        if (!or) return "";
        const dm = or.defaultModel;
        if (!dm) return "";
        const matched = (or.models || []).find((/** @type {any} */ m) => m.alias === dm);
        return matched ? (matched.model || "") : dm;
      },
      resolvePreset: (req) => {
        if (req.preset) return req.preset;
        const or = getConfig().openrouter;
        if (!or) return undefined;
        const dm = or.defaultModel;
        const matched = (or.models || []).find((/** @type {any} */ m) => m.alias === dm);
        return (matched && matched.preset) || or.preset || (or.defaults && or.defaults.preset);
      },
      bridge: require("../openrouter/index.js"),
      stream: initialProviders.openrouter?.stream,
      timeoutMs: providerTimeout("openrouter"),
    }),
    makeOpenAICompatibleProvider({
      name: "ollama",
      apiBase: (initialProviders.ollama && initialProviders.ollama.apiBase) || "http://localhost:11434/v1",
      apiKeyEnv: (initialProviders.ollama && initialProviders.ollama.apiKeyEnv) || "",
      resolveModel: (req) => req.model || "",
      bridge: require("../openrouter/index.js"),
      stream: initialProviders.ollama?.stream,
      timeoutMs: providerTimeout("ollama"),
    }),
    makeOpenAICompatibleProvider({
      name: "lmstudio",
      apiBase: (initialProviders.lmstudio && initialProviders.lmstudio.apiBase) || "http://localhost:1234/v1",
      apiKeyEnv: (initialProviders.lmstudio && initialProviders.lmstudio.apiKeyEnv) || "",
      resolveModel: (req) => req.model || "",
      bridge: require("../openrouter/index.js"),
      stream: initialProviders.lmstudio?.stream,
      timeoutMs: providerTimeout("lmstudio"),
    }),
    // Bedrock's OpenAI-compatible endpoint rejects OpenRouter's `reasoning` object.
    makeOpenAICompatibleProvider({
      name: "bedrock",
      apiBase: bedrockBase,
      apiKeyEnv: bedrockCfg.apiKeyEnv || "AWS_BEARER_TOKEN_BEDROCK",
      // auth "aws": each request is signed with the machine's AWS credentials, no Bedrock API key.
      ...(bedrockCfg.auth === "aws" ? { auth: awsAuth.makeAwsSigner({
        region: awsAuth.regionOfUrl(bedrockBase) || bedrockRegion,
        credentials: awsAuth.makeAwsCredentials({ profile: bedrockCfg.profile }),
      }) } : {}),
      reasoningParam: "reasoning_effort",
      resolveModel: (req) => req.model || "",
      bridge: bedrockBridge(require("../openrouter/index.js")),
      stream: initialProviders.bedrock?.stream,
      timeoutMs: providerTimeout("bedrock"),
    }),
  ];
  const frozen=structuredClone(getConfig());
  const frozenEnv={...process.env};
  for(const p of providers)if(!p.resolveSettings)p.resolveSettings=req=>require('../../core/settings.js').resolveSettings(p.name,require('../../core/settings.js').effectiveConfig(getConfig(),frozen),req,frozenEnv);
  const { resolveSessionsDir, resolveRunsDir } = require("../../core/paths.js");
  const historyDir = require("node:path").join(resolveRunsDir(), "..", "history");
  return { providers, getConfig, getConfigError, sessionsDir: resolveSessionsDir(), historyDir };
}

function startStdio() {
  /** @type {any} */ let srv = null;
  const { providers, getConfig, getConfigError, sessionsDir, historyDir } = makeRuntime({ getServer: () => srv });
  const journal = createJournal({ dir: require("../../core/paths.js").resolveRunsDir(), getSettings: () => getConfig().dashboard || { enabled: false } });
  journal.prune();
  // Server->client notification writer (Phase 4): an unsolicited JSON-RPC message
  // (no `id`) on stdout. Used to stream per-provider progress during a blocking call.
  const notify = (/** @type {string} */ method, /** @type {any} */ params) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  const write = (/** @type {any} */ m) => process.stdout.write(JSON.stringify(m) + "\n");
  const statsFile = require("../../core/paths.js").resolveStatsPath();
  try {
    require("../../core/review-file.js").pruneReviews(path.join(path.dirname(statsFile), "reviews"), Date.now());
    require("../../core/outbox.js").pruneOutbox(path.join(path.dirname(statsFile), "outbox"), Date.now());
  } catch { /* tried again at the next start */ }
  srv = buildServer({ providers, getConfig, getConfigError, sessionsDir, statsFile, historyDir, notify, write, journal, lookPath: lookFile() });

  if (typeof globalThis.fetch !== "function") {
    console.error("deliberation-mcp requires Node 18+ (global fetch unavailable).");
    process.exit(1);
  }

  process.stdin.on("data", makeLineReader(srv, write));
  // A device login waiting for approval must not outlive the session that asked for it: the
  // host closing stdin is MCP's stdio shutdown, and the default SIGTERM/SIGINT exit skips
  // "exit" hooks.
  const { shutdownDeviceLogins } = require("../../core/providers/codex.js");
  process.stdin.on("end", ()=>{srv.close();shutdownDeviceLogins();});
  for (const [sig, code] of /** @type {const} */ ([["SIGTERM", 143], ["SIGINT", 130]])) {
    process.once(sig, () => { srv.close();shutdownDeviceLogins(); process.exit(code); });
  }
}

module.exports = { buildServer, toolList, makeLineReader, makeRuntime, probeHealth, bedrockBridge, bedrockApiBase };

// After module.exports: the dashboard requires this module back, and must see its exports.
// That circular require makes esbuild wrap this entry in the npm bundle, where `module` is the
// wrapper's object and never `require.main`; the file name is the same in both layouts.
if (require.main && require.main.filename === __filename) {
  if (process.argv[2] === "dashboard") {
    require("../dashboard/index.js").main(process.argv.slice(3)).then(
      (/** @type {number} */ code) => { if (code !== 0) process.exit(code); },
      (/** @type {any} */ e) => { console.error(String((e && e.stack) || e)); process.exit(1); },
    );
  } else if (process.argv[2] === "stats") {
    process.exitCode = require("./stats.js").main(process.argv.slice(3));
  } else if (process.argv[2] === "look") {
    process.exitCode = require("./look.js").main(process.argv.slice(3));
  } else if (process.argv[2] === "init") {
    require("./init.js").runInit(process.argv.slice(3), { makeRuntime, buildServer, probeHealth }).then(
      (/** @type {number} */ code) => process.exit(code),
      (/** @type {any} */ e) => { console.error(String((e && e.stack) || e)); process.exit(1); },
    );
  } else startStdio();
}
