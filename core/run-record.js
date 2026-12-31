"use strict";

/**
 * core/run-record.js - one line of numbers per finished consensus run, on this machine only.
 *
 * Privacy contract: a record is built field by field from counts and from words in the fixed
 * lists below. Nothing is copied from a prompt, a reply, a path, a config name or an error text,
 * and a word that is not in its list becomes "other". Nothing here opens a network connection.
 */

const fs = require("node:fs");
const path = require("node:path");
const { REVIEW_SCHEMA } = require("./review-schema.js");

const SCHEMA = 1;
const FILE_MAX = 512 * 1024;
const COUNT_MAX = 1e9;

const MODES = ["advisory", "signoff"];
const RESULTS = ["converged", "unresolved", "stopped"];
const CONFIDENCE = ["high", "medium", "low", "none"];
const EXPERTS = ["architect", "plan-reviewer", "scope-analyst", "code-reviewer", "security-analyst", "researcher", "debugger", "writing-editor", "signoff-reviewer"];
const STOP_REASONS = ["stopped-by-stop-rule", "text-only-review", "ended-by-host", "idle-expired", "material-changed", "ledger-too-large", "objector-dropped",
  "budget-exhausted", "quorum-lost", "all-providers-circuit-broken", "no-providers", "closing-round", "unacknowledged", "voice-failed", "voice-dropped",
  "fresh-invalid", "fresh-reopened-twice"];
const CATEGORIES = REVIEW_SCHEMA.properties.blockers.items.properties.category.enum;
const RULINGS = ["accept", "dismiss", "defer", "condition"];
const RATINGS = ["good", "fine", "bad"];
const REASONS = ["wrong-findings", "missed-something", "too-slow", "hard-to-follow", "other"];
const PROVIDERS = ["codex", "claude", "gemini", "grok", "openrouter", "bedrock", "ollama", "lmstudio"];
// Elsewhere the user picks the name, so it is left out. Here a config can still name a custom
// deployment, so every part of the id must be a short number or one of the vendors' own words.
const OWN_MODELS = ["codex", "claude", "gemini", "grok"];
const MODEL_WORDS = ["astra", "sol", "luna", "terra", "neon", "carbon", "helium", "argon", "opus", "sonnet", "haiku", "fable", "mythos", "codex", "code",
  "nano", "mini", "flash", "flashx", "lite", "pro", "max", "fast", "turbo", "preview", "latest", "low", "medium", "high"];
const MODEL_RE = new RegExp(`^(?:auto-)?(?:gpt|claude|gemini|grok)(?:-(?:\\d{1,2}(?:\\.\\d{1,2})?o?|${MODEL_WORDS.join("|")})(?![a-z0-9.])){1,5}$`);
/** Four digits hold a version. More could hold a date or a number of the user's. @param {string} id */
const vendorModel = (id) => {
  const name = id.replace(/^(claude-.*)-20[2-9]\d[01]\d[0-3]\d$/, "$1");
  return MODEL_RE.test(name) && name.replace(/\D/g, "").length <= 4 ? id : "other";
};

/** @param {readonly string[]} list @param {unknown} v @returns {string|null} */
const word = (list, v) => (v === undefined || v === null ? null : list.includes(/** @type {string} */ (v)) ? String(v) : "other");
/** @param {unknown} v @returns {number|null} */
const number = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(COUNT_MAX, Math.round(v)) : null);
/** @param {unknown} v */
const count = (v) => number(v) ?? 0;
/** @param {unknown} ms */
const seconds = (ms) => (number(ms) === null ? null : Math.round(count(ms) / 1000));
/** @param {any[]} list @param {(x:any) => boolean} test */
const tally = (list, test) => list.filter(test).length;

/** @param {any} v one voice of `spent` */
function reviewer(v) {
  const base = String(v.source || "").split(":")[0];
  const provider = word(PROVIDERS, base);
  const model = OWN_MODELS.includes(base) && typeof v.model === "string" ? vendorModel(v.model) : null;
  return { provider, model, calls: count(v.calls), errors: count(v.errors), seconds: seconds(v.ms), tokens: number(v.tokens?.total) };
}

/** ISO week, for example 2026-W53. @param {number} at */
function week(at) {
  const d = new Date(at);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  return `${d.getUTCFullYear()}-W${String(Math.ceil(((d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000 + 1) / 7)).padStart(2, "0")}`;
}

/** Did a reviewer review in one of the rounds? Framing the question alone is no review. @param {any} state */
const hasAnswer = (state) => [...(state.history || []), state].some((/** @type {any} */ r) => (r.results || []).some((/** @type {any} */ o) => o && !o.isError));

/**
 * @param {any} state  the finished loop state
 * @param {any} report  what loop.finalize returned for it
 * @param {any} spent  what run-cost.summarizeSpent returned for it
 * @param {{version:string, now:number, run:string}} at  `run` is a random number made for this record
 */
function runRecord(state, report, spent, at) {
  const ledger = (state.ledger || []).filter((/** @type {any} */ e) => e && e.fromPeer);
  const ev = report?.evidence || {};
  const blind = Array.isArray(ev.blind) ? ev.blind : [];
  const checks = ev.rulingChecks;
  const ruled = (/** @type {any[]} */ list) => ({
    ...Object.fromEntries(RULINGS.map((r) => [r, tally(list, (e) => e.action === r)])),
    open: tally(list, (e) => !RULINGS.includes(e.action)),
  });
  const verdicts = (/** @type {string} */ v) => tally(blind, (b) => b?.verdict === v);
  return {
    schema: SCHEMA,
    run: /^[0-9a-f-]{36}$/.test(at.run) ? at.run : null,
    answered: hasAnswer(state),
    plugin: /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(at.version) ? at.version : "other",
    day: new Date(at.now).toISOString().slice(0, 10),
    mode: word(MODES, state.mode || "advisory"),
    expert: word(EXPERTS, state.expert || null),
    result: word(RESULTS, state.status),
    stopReason: state.status === "converged" ? null : word(STOP_REASONS, state.stopReason || "closing-round"),
    confidence: word(CONFIDENCE, report?.confidence),
    rounds: count(state.reviewedRound ?? ev.rounds),
    maxRounds: count(state.maxRounds),
    followUp: !!(state.carry || state.carriedLedger?.length),
    files: Array.isArray(state.reviewFiles) ? count(state.reviewFiles.length) : 0,
    findings: {
      perRound: (Array.isArray(ev.blockersPerRound) ? ev.blockersPerRound : []).slice(0, 60).map(count),
      byCategory: Object.fromEntries(CATEGORIES.map((/** @type {string} */ c) => [c, ruled(ledger.filter((/** @type {any} */ e) => e.category === c))])),
    },
    checks: checks ? { ran: count(checks.ran), read: count(checks.checked), unchecked: count(checks.unchecked), none: count(checks.none) } : null,
    blind: { approve: verdicts("APPROVE"), requestChanges: verdicts("REQUEST_CHANGES"), reject: verdicts("REJECT"), unread: tally(blind, (b) => !b?.verdict),
      approvedThenAccepted: tally(blind, (b) => b?.verdict === "APPROVE" && count(b.accepted) > 0) },
    reviewers: (Array.isArray(spent?.voices) ? spent.voices : []).slice(0, 20).map(reviewer),
    seconds: { reviewers: seconds(spent?.reviewerMs), host: seconds(spent?.hostMs) },
  };
}

/**
 * Append one record. The file keeps to two parts of FILE_MAX bytes, so the oldest runs go.
 * @param {string} file @param {object} record
 */
function appendRecord(file, record) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > FILE_MAX) fs.renameSync(file, file + ".old");
  // A line that broke off in a crash must not swallow this one.
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  fs.appendFileSync(file, `${text && !text.endsWith("\n") ? "\n" : ""}${JSON.stringify(record)}\n`, { mode: 0o600 });
}

/** The saved records, oldest first. A line that is no record is skipped. `strict` takes only a missing file for an empty one. @param {string} file @param {boolean} [strict] @returns {any[]} */
function readRecords(file, strict = false) {
  // The newer part first: when it moves to ".old" in between, it is read twice and not missed.
  const read = (/** @type {string} */ f) => { try { return fs.readFileSync(f, "utf8"); } catch (/** @type {any} */ e) { if (strict && e.code !== "ENOENT") throw e; return ""; } };
  const newer = read(file);
  return [read(file + ".old"), newer].flatMap((text) => {
    return text.split("\n").flatMap((line) => { try { const r = JSON.parse(line); return r && typeof r === "object" && !Array.isArray(r) ? [r] : []; } catch { return []; } });
  });
}

const WORDS_MAX = 1000;

/**
 * The user's rating of a run, in words of the lists above. `extra` holds what else belongs to it:
 * `summary` (Claude's description, core/plain-words.js), the user's own `words` with `share` and `asked`,
 * and the review as a hash of its file, `review`, with `shareReview` and `askedReview`.
 * `to` is the collector that the answer was given for; an answer without it is for nobody but the user.
 * This log is for the user. What may be passed on lies in core/outbox.js.
 * @param {string} run @param {unknown} rating @param {unknown} reason
 * @param {{summary?:string, words?:string, share?:boolean, asked?:string, review?:string, shareReview?:boolean, askedReview?:string, to?:string}} [extra]
 */
function ratingRecord(run, rating, reason, { summary, words, share = false, asked, review, shareReview = false, askedReview, to } = {}) {
  return { schema: SCHEMA, run, rating: word(RATINGS, rating), reason: rating === "good" ? null : word(REASONS, reason), ...(summary ? { summary } : {}),
    ...(words ? { words, share, ...(asked ? { asked } : {}) } : {}), ...(review ? { review, shareReview, ...(askedReview ? { askedReview } : {}) } : {}), ...(to ? { to } : {}) };
}

/**
 * The rule for passing something on. Only a question that was shown names the collector; a yes counts for that
 * name and exactly that content, a later no takes it back, and each name is asked about once.
 * @param {{asked?:string, share?:boolean}} known  what was asked and answered about exactly this content
 * @param {string} who @param {boolean|undefined} answer
 * @returns {{ask:boolean, share:boolean, asked:string}|null} null when a yes answers no question
 */
function consent(known, who, answer) {
  const named = who !== "" && known.asked === who;
  if (answer === true && !named) return null;
  const ask = answer === undefined && who !== "" && !named;
  return { ask, share: answer ?? (known.share === true && !ask), asked: ask || named ? who : known.asked || "" };
}

/**
 * Who collects ratings here, as a company's own plugin says in this file, or "" when nobody does or the user
 * switched passing on off with DELIBERATION_STATS_SEND. @param {string} dir @param {NodeJS.ProcessEnv} [env]
 */
function collector(dir, env = process.env) {
  if (!["", "on", "true", "yes", "1"].includes(String(env.DELIBERATION_STATS_SEND || "").trim().toLowerCase())) return "";
  try {
    const { who } = JSON.parse(fs.readFileSync(path.join(dir, "collector.json"), "utf8"));
    return typeof who === "string" && /^(?=.*\p{L})[\p{L}\p{N} .,'’&-]{1,60}$/u.test(who) ? who : "";
  } catch { return ""; }
}

module.exports = { PROVIDERS, SCHEMA, FILE_MAX, STOP_REASONS, EXPERTS, RATINGS, REASONS, WORDS_MAX, ratingRecord, consent, week, collector, runRecord, appendRecord, readRecords };
