"use strict";
/** @typedef {import("./types.js").DelegationError} DelegationError */

// ESC-introduced sequences (CSI, OSC, and single-char escapes) and C0/DEL control bytes
// other than newline and tab (so CRLF collapses to LF and a progress-bar CR vanishes).
// Used to keep a forwarded error message plain text.
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x08\x0b-\x1f\x7f]/g;

const MAX_MESSAGE_CHARS = 500;

/**
 * A provider's diagnostic as bounded plain text: ANSI and control bytes stripped, capped at
 * 500 chars. undefined when there is nothing to say.
 * @param {unknown} raw
 * @returns {string|undefined}
 */
function plainMessage(raw) {
  const text = (typeof raw === "string" ? raw : "").replace(ANSI_ESCAPE_RE, "").replace(CONTROL_CHAR_RE, "").trim();
  if (!text) return undefined;
  return text.length > MAX_MESSAGE_CHARS ? text.slice(0, MAX_MESSAGE_CHARS) + "..." : text;
}

/**
 * Normalize a thrown bridge error into a DelegationError using that bridge's
 * own classifier, so behavior matches the standalone bridge exactly.
 * @param {string} name
 * @param {string} model
 * @param {number} started   // Date.now() at call start
 * @param {{status?:number, code?:string, message?:string, retryAfterMs?:number, transportCode?:string}} err
 * @param {(status?:number, code?:string) => {errorKind:string, retryable:boolean}} classify
 * @param {Partial<DelegationError>} [extra]  merged onto the result (e.g. reasoningEffort)
 * @returns {DelegationError}
 */
function toErrorResult(name, model, started, err, classify, extra) {
  const { errorKind, retryable } = classify(err && err.status, err && err.code);
  // A 429 carries the upstream's own Retry-After hint (bridges parse the header onto
  // the thrown error). Forward it so callProvider can honor it instead of guessing.
  const retryAfterMs = err && typeof err.retryAfterMs === "number" && err.retryAfterMs >= 0 ? err.retryAfterMs : undefined;
  // The coarse `errorKind` vocabulary is deliberately small, which makes a `network`
  // indistinguishable between DNS failure, a socket reset, undici's own header timeout
  // and a local throw - four different fixes behind one label. Bridges stamp the cause
  // code onto the thrown error; forward it so the debug log can name it. Content-free
  // by construction (an errno/undici symbol), never a message.
  const transportCode = err && typeof err.transportCode === "string" && err.transportCode ? err.transportCode : undefined;
  // The bridge's own reason, e.g. "agy returned a stub, not an answer (2 chars, below the
  // 80-char answer floor): ok". Without it the unified envelope carried only the coarse
  // errorKind, so an operator saw an opaque `empty` and instrumented the sandbox instead of
  // reading the reason (issue #180). Bounded. It never reaches the debug log (ALLOWED_KEYS
  // whitelist) or the session store (opinionsFrom copies only text/verdict fields).
  // Plain text only: a CLI's stderr can carry ANSI colour/cursor sequences and other
  // control bytes, which have no place in a JSON envelope a host renders.
  const message = plainMessage(err && err.message);
  // Spread `extra` FIRST so the canonical envelope fields always win - a caller's
  // stray `extra` key (or a non-object) can never clobber provider/isError/ms/etc.
  return {
    ...(extra && typeof extra === "object" ? extra : {}),
    provider: name, model, isError: true, errorKind, retryable, ms: Date.now() - started,
    ...(message === undefined ? {} : { message }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(transportCode === undefined ? {} : { transportCode }),
  };
}

/**
 * undici's OWN ceilings, which are NOT the bridge's AbortController: a Node
 * `fetch` gives up after `headersTimeout` (300s) waiting for response headers and
 * after `bodyTimeout` (300s) between body chunks, and there is no public API to
 * raise them. Both surface as a bare `TypeError: fetch failed` whose `cause.code`
 * is the only distinguishing signal - without this they were classified `network`
 * (retryable), so a provider that simply thinks for more than five minutes was
 * retried into a second five-minute wait. They are timeouts; name them as such.
 * @type {ReadonlySet<string>}
 */
const UNDICI_TIMEOUT_CODES = new Set(["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

/**
 * Extract the low-level transport cause from a failed `fetch`. Node wraps the real
 * error as `cause`, so the useful symbol (ENOTFOUND / ECONNRESET /
 * UND_ERR_HEADERS_TIMEOUT) is one level down; fall back to the error's own code,
 * then its name, so a non-fetch throw is still labelled rather than silently blank.
 * Returns a bare symbol only - never a message, so it is safe for the debug log.
 * @param {any} err
 * @returns {(string|undefined)}
 */
function transportCodeOf(err) {
  if (!err || typeof err !== "object") return undefined;
  const cause = /** @type {any} */ (err).cause;
  const candidates = [cause && cause.code, cause && cause.name, err.code, err.name];
  for (const c of candidates) if (typeof c === "string" && c && c !== "Error" && c !== "TypeError") return c;
  return undefined;
}

/**
 * Shared classification for a rejected `fetch` in the HTTP bridges. Both Grok and
 * OpenRouter had byte-identical catch blocks; the divergence risk is the point of
 * hoisting it. Returns the `code` the bridge should throw with plus the transport
 * symbol to stamp on the error.
 *
 * `abort` stays a timeout because the bridge's own AbortController is the only
 * thing that aborts these requests.
 * @param {any} err
 * @returns {{code: ("timeout"|"network"), transportCode: (string|undefined)}}
 */
function classifyFetchFailure(err) {
  const transportCode = transportCodeOf(err);
  const msg = String((err && err.message) || err);
  // An abort reaches us in TWO shapes. Directly, as an AbortError; and WRAPPED, when the
  // controller fires during the body/stream read - undici then rejects with
  // `TypeError: terminated` whose `cause` is a DOMException named AbortError, where
  // neither the name nor the message mentions aborting. Missing the wrapped shape put
  // our own ceiling back in the retryable `network` bucket, so the call paid a second
  // full ceiling: precisely the double-billing this classification prevents.
  const isAbort = (err && err.name === "AbortError") || /abort/i.test(msg) || transportCode === "AbortError";
  if (isAbort || (transportCode && UNDICI_TIMEOUT_CODES.has(transportCode))) {
    return { code: "timeout", transportCode };
  }
  return { code: "network", transportCode };
}

/**
 * Build the Error a rejected `fetch` should throw, shared by the HTTP bridges.
 * `timeout` covers BOTH the bridge's own AbortController and undici's un-raisable
 * header/body ceilings; the latter used to read as `network`, which is retryable, so
 * a slow-but-alive provider was billed for a second full wait before failing anyway.
 * @param {string} label  provider name for the message ("Grok", "OpenRouter")
 * @param {any} err  the rejection from fetch()
 * @param {number} timeoutMs  the bridge's own ceiling, for the abort message
 * @returns {Error & {code: string, transportCode?: string}}
 */
function fetchFailureError(label, err, timeoutMs) {
  const { code, transportCode } = classifyFetchFailure(err);
  const msg = String((err && err.message) || err);
  const e = /** @type {Error & {code: string, transportCode?: string}} */ (new Error(
    code !== "timeout" ? `Network error: ${msg}`
      : transportCode && transportCode !== "AbortError"
        ? `${label} transport timeout (${transportCode}); no response within the transport ceiling`
        : `${label} timed out after ${Math.round(timeoutMs / 1000)}s`,
  ));
  e.code = code;
  if (transportCode) e.transportCode = transportCode;
  return e;
}

/**
 * Parse an HTTP `Retry-After` header into ms. Accepts both RFC 9110 forms:
 * delta-seconds ("30") and an HTTP-date ("Wed, 21 Oct 2015 07:28:00 GMT"). Returns
 * undefined for a missing/unparseable value, and clamps a past date to 0. Callers
 * clamp the upper bound - a hostile hint must not stall a fan-out.
 * @param {(string|null|undefined)} raw
 * @returns {(number|undefined)}
 */
function parseRetryAfterMs(raw) {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim();
  if (!s) return undefined;
  // Number.isFinite guard: a 400-digit header overflows to Infinity, which would
  // serialize to null in the JSON result and break the finite-ms contract. The retry
  // delay is clamped anyway, so dropping the hint just falls back to the default.
  if (/^\d+$/.test(s)) { const ms = Number(s) * 1000; return Number.isFinite(ms) ? ms : undefined; }
  // Require a letter before trying the date form. Date.parse("-5") and Date.parse("1.5")
  // succeed as YEARS, which would clamp to 0 and turn a garbage header into "retry now".
  if (!/[a-z]/i.test(s)) return undefined;
  const at = Date.parse(s);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - Date.now());
}

/** Recursively freeze a plain object/array literal so an exported constant is truly immutable. */
function deepFreeze(/** @type {any} */ o) {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

/** Coerce any input to a string without ever throwing (null-proto / throwing toString safe). */
function safeString(/** @type {unknown} */ text) {
  if (typeof text === "string") return text;
  try {
    return String(text == null ? "" : text);
  } catch {
    return "";
  }
}

/** The closed 6-category taxonomy a consensus review tags critical issues with. */
const REVIEW_CATEGORIES = deepFreeze(["security", "correctness", "scope", "ambiguity", "performance", "ops"]);
const REVIEW_FALLBACK_CATEGORY = "ambiguity";

/**
 * @typedef {Object} ReviewCriticalIssue
 * @property {("security"|"correctness"|"scope"|"ambiguity"|"performance"|"ops")} category
 * @property {string} description
 */

/**
 * @typedef {Object} ParsedReview
 * @property {(("APPROVE"|"REQUEST_CHANGES"|"REJECT")|null)} verdict
 * @property {ReviewCriticalIssue[]} criticalIssues
 * @property {string[]} [notes]  non-blocking points; only with `opts.notes`
 * @property {string[]} [needs]  material the reviewer asked for; only with `opts.notes`
 */

// Anchored verdict matcher: the token must sit adjacent to the word "verdict"
// (only non-alphanumerics between), and is matched on WORD BOUNDARIES. This
// rejects substring traps ("DISAPPROVE"/"APPROVED" never match "APPROVE";
// "verdict: do not REJECT" finds no adjacent token -> null) and loose prose
// ("verdict as APPROVE" has the alpha word "as" between -> no match), so an
// echoed instruction line cannot hijack the verdict.
const VERDICT_RE = /\bverdict\b[^A-Za-z0-9]*\b(APPROVE|REJECT|REQUEST[_\s]CHANGES)\b/i;
const BULLET_RE = /^([-*+•]|\d+[.)]\s|`?\[)/;
const NUMBERED_RE = /^\d+[.)]\s/;
const BRACKET_CAT_RE = /\[\s*([A-Za-z_]+)\s*\]/g; // /g: consumed ONLY via matchAll (does not touch lastIndex); do NOT .exec()/.test() this

// Verdict-line shapes (all anchored / bounded - no backtracking):
const SENTINEL_RE = /^[#>*_`\s]*verdict\s*[:=]\s*[*_`\s]*(APPROVE|REJECT|REQUEST[_\s]CHANGES)\b/i;
const VERDICT_WORD_RE = /^[#>*_`\s]*verdict[*_`:\s]*$/i;   // a "Verdict" heading line, nothing else
const VERDICT_LEAD_RE = /^[#*_\s]*(?:(?:my|final)\s+[*_\s]*)?verdict\b/i;
const VERDICT_TOKEN_RE = /\b(?:APPROVE|REJECT|REQUEST[_\s]CHANGES)\b/gi;
const ALTERNATIVE_SEPARATOR_RE = /^[\s*`~]*(?:[|/]|,(?:\s*or)?|\bor\b)[\s*`~]*$/i;
const TOKEN_LINE_RE = /^(APPROVE|REJECT|REQUEST[_\s]CHANGES)$/i; // a whole line that IS just the token
const MD_EMPHASIS = /[*`~]|(?<![a-z])_|_(?![a-z])/gi;     // preserve the underscore in REQUEST_CHANGES
const FENCE_RE = /^\s*(```|~~~)/;                          // fenced code-block delimiter
const ARTIFACT_RE = /^[*_`~\s:.\-]*$/;                     // empty or only markdown/punct
const STRIP_LEAD = /^[*_`~\s:.\-]+/;                       // leading noise to trim off a description
const STRIP_TRAIL = /[*_`~\s]+$/;                          // trailing emphasis to trim
const HEADING_RE = /^#{1,6}\s/;
const BOLD_CONDITION_RE = /^\*\*(CONDITION:)\*\*/i;
/**
 * Normalize a verdict token: "REQUEST CHANGES" -> "REQUEST_CHANGES", upper-cased.
 * @param {string} tok
 * @returns {Exclude<ParsedReview["verdict"], null>}
 */
function normVerdict(tok) { return /** @type {any} */ (tok.replace(/\s+/g, "_").toUpperCase()); }

/** @param {string} ln */
function verdictLine(ln) {
  // Mask quoted verdict statements, but keep backticks used to style a token.
  let line = "", end = 0;
  let open = null;
  for (const ticks of ln.matchAll(/`+/g)) {
    if (!open) { open = ticks; continue; }
    if (ticks[0] !== open[0]) continue;
    if (VERDICT_RE.test(ln.slice(open.index + open[0].length, ticks.index))) {
      line += ln.slice(end, open.index) + " code ";
      end = ticks.index + ticks[0].length;
    }
    open = null;
  }
  line += ln.slice(end);
  // Ignore templates listing alternatives. Later prose can mention another token.
  if (/\bverdict\b.*\bverdict\b/i.test(line)) return "...";
  let previousEnd = -1;
  for (const token of line.matchAll(VERDICT_TOKEN_RE)) {
    if (previousEnd >= 0 && ALTERNATIVE_SEPARATOR_RE.test(line.slice(previousEnd, token.index))) return "...";
    previousEnd = token.index + token[0].length;
  }
  return line;
}

/**
 * Parse a consensus REVIEW reply into a verdict + categorized critical issues.
 * Best-effort and NEVER throws. Line-based (no regex backtracking on large input).
 *
 * - verdict: from the `VERDICT:` lines, the strictest unquoted one (see sentinelVerdict);
 *   without one, the FIRST line whose `verdict` keyword is immediately followed by a
 *   bounded APPROVE/REJECT/REQUEST_CHANGES token. No adjacent token -> null.
 * - criticalIssues: taken only from bullet/bracket lines; among multiple `[tag]`
 *   brackets the FIRST that is a known category wins (so `- [P0] [security] ...`
 *   categorizes as security), else the first bracket degrades to `ambiguity`. A
 *   bullet with a category but NO description is dropped (not actionable for
 *   convergence).
 *
 * With `opts.notes`, the lines under a `NOTES:` line are returned as `notes` and the lines
 * under a `NEEDS:` line as `needs`; neither supplies a verdict or critical issue. Critical issues
 * are then the list after the last `VERDICT:` line (see blockersOf).
 *
 * This drives the consensus loop's convergence rule.
 * @param {string} text
 * @param {{notes?:boolean}} [opts]
 * @returns {ParsedReview}
 */
function parseReview(text, opts) {
  const raw = safeString(text);
  // Drop fenced code blocks so a reviewer's quoted/fenced example cannot hijack
  // the verdict.
  const lines = [];
  let inFence = false;
  for (const ln of raw.split(/\r?\n/)) {
    if (FENCE_RE.test(ln)) { inFence = !inFence; continue; }
    if (!inFence) lines.push(ln);
  }
  const { body, verdictLines, last, notes, needs } = splitSections(lines);
  const verdict = resolveVerdict(verdictLines);
  if (!opts?.notes) return { verdict, criticalIssues: resolveIssues(lines) };
  const { issues, asides } = blockersOf(body, verdict, last);
  return { verdict, criticalIssues: issues, notes: notes.concat(asides).slice(0, MAX_NOTES), needs };
}

const NOTES_RE = /^[#>*_`\s]*notes\s*:?[*_`\s]*$/i;       // a line that is only the NOTES heading
const NEEDS_RE = /^[#>*_`\s]*needs\s*:?[*_`\s]*$/i;       // a line that is only the NEEDS heading
const BLOCKERS_HEAD_RE = /^[#>*_`\s]*(?:blockers?|blocking(?:\s+issues)?|critical\s+issues|must[-\s]fix)\s*:?[*_`\s]*$/i;
const NOTE_BULLET_RE = /^(?:[-*+•]|\d+[.)])\s+/;
const MAX_NOTES = 20;
const MAX_NOTE_CHARS = 500;
const MAX_NEEDS = 10;
const MAX_NEED_CHARS = 300;
// A bullet whose first bracket run ends in a known category: `- [ops] ...`, `- [P0] [security] ...`.
const LEAD_CAT_RE = /^(?:(?:[-*+•]|\d+[.)])\s*)?[*_`\s]*(?:\[[^\][]{0,40}\][*_`\s]*){0,3}?\[\s*(?:security|correctness|scope|ambiguity|performance|ops)\s*\]/i;
// What follows the bracket of a markdown link, whatever its label: `[text](url)`, `[text][ref]`, `[text]: target`.
const NOT_LINK = "(?![(\\[]|:\\s*(?:(?:<[^>]*>|\\S+)\\s*(?:[\"'(].*)?)?$)";
const SEVERITY = "(?:p\\d|s\\d|sev[- ]?\\d|blocker|critical|high|medium|low|major|minor)";
// A bullet that leads with a tag of its own and not with a link (`- [bug] ...`, `1. [P0] [bug] ...`). Two brackets
// with no space between them are a reference link, unless the first is a severity label (`1. [P0][security] ...`).
const LEAD_TAG_RE = new RegExp("^(?:(?:[-*+•]|\\d+[.)])\\s*)?[*_`\\s]*(?:\\[[^\\][]{0,40}\\][*_`\\s]+|\\[\\s*" + SEVERITY + "\\s*\\][*_`\\s]*){0,3}?\\[\\s*[A-Za-z_]+\\s*\\]" + NOT_LINK, "i");
// The marker the consensus loop reads a closing-round condition from (CONDITION_RE in consensus-loop.js).
const CONDITION_TEXT_RE = /^CONDITION\s*[:\-]/i;
// After the VERDICT line a dashed bullet opens the blocker list, and a numbered line does when it leads with a tag
// or states a condition. A bullet whose text was taken from a numbered line below it counts, and never replaces
// the earlier ones.
/** @param {string} trimmed @param {boolean} borrowed @param {string} description */
const replacesEarlier = (trimmed, borrowed, description) =>
  !borrowed && (!NUMBERED_RE.test(trimmed) || LEAD_TAG_RE.test(trimmed) || CONDITION_TEXT_RE.test(description));
/** @param {string} trimmed  the raw line, so a verdict that is only quoted counts too */
const isVerdictLine = (trimmed) => SENTINEL_RE.test(trimmed) || VERDICT_WORD_RE.test(trimmed) || VERDICT_RE.test(trimmed);

/**
 * The tag a bullet is filed under and the text after it: the first bracket that is a known
 * category, else the first bracket (filed as `ambiguity`). No bracket tag -> null.
 * @param {string} trimmed
 * @returns {({category:ReviewCriticalIssue["category"], description:string, known:boolean}|null)}
 */
function tagOf(trimmed) {
  let chosen = null;
  for (const mm of trimmed.matchAll(BRACKET_CAT_RE)) {
    if (REVIEW_CATEGORIES.includes(mm[1].toLowerCase())) { chosen = mm; break; }
    if (chosen === null) chosen = mm;
  }
  if (!chosen) return null;
  const cat = chosen[1].toLowerCase();
  const known = REVIEW_CATEGORIES.includes(cat);
  const category = /** @type {ReviewCriticalIssue["category"]} */ (known ? cat : REVIEW_FALLBACK_CATEGORY);
  const text = trimmed.slice(chosen.index + chosen[0].length).replace(STRIP_LEAD, "").replace(STRIP_TRAIL, "").trim();
  return { category, description: text && !ARTIFACT_RE.test(text) ? text : "", known };
}

/**
 * Split a reply into the lines that may carry blockers, its NOTES block and its NEEDS block.
 * A block runs from its heading line to the next verdict line, heading or blockers label, so a bullet under
 * it is never read as a blocker, whatever brackets it holds.
 * @param {string[]} lines
 * @returns {{body:string[], verdictLines:string[], last:number, notes:string[], needs:string[]}}
 */
function splitSections(lines) {
  /** @type {string[]} */ const body = [];
  /** @type {string[]} */ const verdictLines = [];
  /** @type {string[]} */ const notes = [];
  /** @type {string[]} */ const needs = [];
  /** @type {("notes"|"needs"|null)} */ let section = null;
  let last = -1;
  for (const ln of lines) {
    const t = ln.trim();
    if (NOTES_RE.test(t) || NEEDS_RE.test(t)) {
      section = NOTES_RE.test(t) ? "notes" : "needs";
      verdictLines.push(t); // keep a mid-reply token from becoming the last line
      continue;
    }
    const v = verdictLine(t);
    const sentinel = SENTINEL_RE.test(v);
    if (section) {
      const verdict = !NOTE_BULLET_RE.test(t) && VERDICT_LEAD_RE.test(v) && (sentinel || VERDICT_WORD_RE.test(v) || VERDICT_RE.test(v));
      if (verdict || HEADING_RE.test(t) || BLOCKERS_HEAD_RE.test(t)) section = null;
    }
    if (!section) {
      if (sentinel) last = body.length;
      body.push(ln);
      verdictLines.push(v);
      continue;
    }
    const into = section === "notes" ? notes : needs;
    const [max, maxChars] = section === "notes" ? [MAX_NOTES, MAX_NOTE_CHARS] : [MAX_NEEDS, MAX_NEED_CHARS];
    if (!t || into.length >= max) continue;
    const item = t.replace(NOTE_BULLET_RE, "").replace(STRIP_LEAD, "").replace(STRIP_TRAIL, "").trim();
    if (!item || ARTIFACT_RE.test(item)) continue;
    into.push(item.length <= maxChars ? item : `${item.slice(0, maxChars)}...`);
  }
  return { body, verdictLines, last, notes, needs };
}

/**
 * The blockers of a reply in the decision format, which asks for them after the VERDICT line.
 * Reviewers also write bracketed bullets while they reason, so:
 * - when a dashed bullet follows the last VERDICT line, or a numbered one that leads with a tag or
 *   states a condition (replacesEarlier), the bullets after that line are the blockers, and the ones
 *   before it are dropped;
 * - otherwise, with a verdict other than APPROVE, every bullet counts;
 * - otherwise, with APPROVE, every bullet after the VERDICT line counts, and before it only a
 *   bullet that leads with a known category (so the approval is still read as
 *   REQUEST_CHANGES); the rest come back as `asides`.
 * A reply with no VERDICT line keeps every bullet.
 * @param {string[]} body  the reply without its NOTES and NEEDS blocks
 * @param {ParsedReview["verdict"]} verdict
 * @param {number} last  index of the last verdict sentinel in body, or -1
 * @returns {{issues:ReviewCriticalIssue[], asides:string[]}}
 */
function blockersOf(body, verdict, last) {
  if (last < 0) return { issues: resolveIssues(body), asides: [] };
  let replaces = false;
  const after = resolveIssues(body.slice(last + 1), undefined, undefined, (...bullet) => { replaces = replaces || replacesEarlier(...bullet); });
  if (replaces) return { issues: after, asides: [] };
  if (verdict !== "APPROVE") return { issues: resolveIssues(body), asides: [] };
  /** @type {string[]} */ const asides = [];
  return { issues: resolveIssues(body, asides, last + 1), asides };
}

const STRICTNESS = { APPROVE: 0, REQUEST_CHANGES: 1, REJECT: 2 };
const QUOTED_RE = /^\s*>/;

/**
 * The verdict of the `VERDICT:` lines. A quoted line (`> VERDICT: ...`) counts only when no
 * unquoted one exists, and lines that disagree read as the strictest, so a prose line such as
 * "Verdict: approve only after X" can never turn a later REJECT into an approval.
 * @param {string[]} lines
 * @returns {ParsedReview["verdict"]}
 */
function sentinelVerdict(lines) {
  /** @type {{v: Exclude<ParsedReview["verdict"], null>, quoted: boolean}[]} */
  const found = [];
  for (const ln of lines) {
    const m = ln.match(SENTINEL_RE);
    if (m) found.push({ v: normVerdict(m[1]), quoted: QUOTED_RE.test(ln) });
  }
  const own = found.some((f) => !f.quoted) ? found.filter((f) => !f.quoted) : found;
  if (!own.length) return null;
  return own.reduce((a, f) => (STRICTNESS[f.v] > STRICTNESS[a.v] ? f : a)).v;
}

/**
 * Verdict ladder, first match wins (priority a > b > c > d). All passes scan a
 * small fence-filtered line array - no backtracking.
 * @param {string[]} lines
 * @returns {ParsedReview["verdict"]}
 */
function resolveVerdict(lines) {
  // a) explicit machine-readable sentinel: `VERDICT: APPROVE`
  const sentinel = sentinelVerdict(lines);
  if (sentinel) return sentinel;
  // b) keyword + token on the same line (legacy shape; the reviewer's own verdict)
  for (const ln of lines) { const m = ln.match(VERDICT_RE); if (m) return normVerdict(m[1]); }
  // c) heading-split: a "Verdict" heading line, then a bare token within the next 3 non-empty lines
  for (let i = 0; i < lines.length; i++) {
    if (!VERDICT_WORD_RE.test(lines[i].trim())) continue;
    for (let j = i + 1; j < lines.length && j <= i + 3; j++) {
      const t = lines[j].replace(MD_EMPHASIS, "").trim();
      if (!t) continue;
      if (TOKEN_LINE_RE.test(t)) return normVerdict(t);
      break; // first non-empty line under the heading was not a token -> stop
    }
  }
  // d) bare standalone token, restricted to the FIRST or LAST non-empty line so a
  //    stray mid-body token (e.g. an "APPROVE" heading in an example) cannot hijack.
  const nonEmpty = lines.map((l) => l.replace(MD_EMPHASIS, "").trim()).filter((t) => t !== "");
  for (const t of [nonEmpty[0], nonEmpty[nonEmpty.length - 1]]) {
    if (t && TOKEN_LINE_RE.test(t)) return normVerdict(t);
  }
  return null;
}

/**
 * Extract categorized critical issues. Only bullet/bracket lines are considered;
 * the first bracket that is a known category wins (else the first bracket degrades
 * to `ambiguity`). The description is the text after the chosen `]`; when that is
 * empty or only markdown artifacts (e.g. a bold `**[security]**` heading with the
 * text on the following line), pull the next usable line as the description. A
 * still-empty/artifact-only description is dropped (not actionable for convergence).
 * A repeat of an earlier issue (same category, description equal ignoring case and
 * whitespace) is dropped; the first wording and order are kept.
 * @param {string[]} lines
 * @param {string[]} [asides]  when given, a bullet that does not lead with a known category
 *   is appended here as `[category] description` and left out of the result
 * @param {number} [asideEnd]  only lines before this index can become asides
 * @param {(trimmed:string, borrowed:boolean, description:string)=>void} [onIssue]  called for every bullet
 *   that yields an issue, a repeat included; `borrowed` says that the bullet took its text from a numbered
 *   line below it
 * @returns {ReviewCriticalIssue[]}
 */
function resolveIssues(lines, asides, asideEnd = lines.length, onIssue) {
  /** @type {ReviewCriticalIssue[]} */
  const out = [];
  const seen = new Set();
  const seenAsides = new Set();
  for (let i = 0; i < lines.length; i++) {
    const at = i;
    const trimmed = lines[i].trim();
    if (!BULLET_RE.test(trimmed)) continue;
    const tag = tagOf(trimmed);
    if (!tag) continue;
    const category = tag.category;
    let description = tag.description;
    let borrowed = false;
    if (!description) {
      for (let j = i + 1; j < lines.length; j++) {
        if (asides && at < asideEnd && j >= asideEnd) break; // a line that can be a note takes no text from past its range
        const nt = lines[j].trim().replace(BOLD_CONDITION_RE, "$1");
        if (!nt) break;                                  // blank -> stop
        // A numbered line is the description of the category-only line above it, unless it leads with its own
        // category and has text. One with a tag and no text after it ("1. [ops]", "1. CONDITION: [ops]") is both:
        // the description, and still a bullet, so that it can take its own text from the line below it.
        const numbered = NUMBERED_RE.test(nt);
        const own = numbered ? tagOf(nt) : null;
        const tagsOnly = !!own && !own.description;
        // A numbered line stays a bullet of its own when it has a tag and text, and either a known category, the
        // tag in the lead, a condition as its text, or a verdict line above it. Where it would only be a note on
        // its own, the line above keeps it as its description, so the reply still blocks.
        const noteOnly = !!asides && j < asideEnd && !LEAD_CAT_RE.test(nt);
        const ownIssue = !!own && !tagsOnly && !noteOnly
          && (own.known || LEAD_TAG_RE.test(nt) || CONDITION_TEXT_RE.test(own.description) || isVerdictLine(trimmed));
        if ((BULLET_RE.test(nt) && !(numbered && !ownIssue)) || HEADING_RE.test(nt)) break;  // next bullet/heading -> stop
        if (isVerdictLine(nt)) break;                    // verdict line -> stop
        description = nt.replace(STRIP_LEAD, "").replace(STRIP_TRAIL, "").trim();
        borrowed = numbered;
        // A numbered line taken as the text is used up. Any other line is no bullet, except a bold CONDITION line
        // with a tag, which is still read as a bullet of its own.
        if (numbered && !tagsOnly) i = j;
        break;                                           // take the first usable continuation line
      }
    }
    if (!description || ARTIFACT_RE.test(description)) continue;
    // Models often list their issues in the body and again after the VERDICT line; the
    // repeat must not double the issue count. Same category + normalized text = one issue.
    const key = `${category}\0${description.replace(/\s+/g, " ").toLowerCase()}`;
    if (asides && at < asideEnd && !LEAD_CAT_RE.test(trimmed)) {
      // Kept apart from `seen`: an aside must not make a later blocker with the same text a repeat.
      if (seen.has(key) || seenAsides.has(key)) continue;
      seenAsides.add(key);
      asides.push(`[${category}] ${description.length <= MAX_NOTE_CHARS ? description : `${description.slice(0, MAX_NOTE_CHARS)}...`}`);
      continue;
    }
    if (onIssue) onIssue(trimmed, borrowed, description);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ category, description });
  }
  return out;
}

/**
 * Whether a provider is enabled in config: a missing block or flag means enabled, only an
 * explicit `providers.<name>.enabled: false` disables it. The one rule every tool uses
 * (fan-out selection, ask-*, the standalone bridges). For OpenRouter this is the explicit
 * opt-out only; "no block and no key" is a missing credential, not a disabled provider.
 * @param {any} config  resolved config (anything with a `providers` map)
 * @param {string} name provider name (codex, gemini, grok, openrouter, ollama, lmstudio, bedrock)
 * @returns {boolean}
 */
function providerEnabled(config, name) {
  const p = config && config.providers && config.providers[name];
  return !p || p.enabled !== false;
}

const PROVIDER_LABELS = /** @type {Record<string,string>} */ ({ codex: "GPT (Codex)", gemini: "Gemini", grok: "Grok", openrouter: "OpenRouter", ollama: "Ollama", lmstudio: "LM Studio", bedrock: "Bedrock" });

/**
 * The message a tool returns, instead of calling the provider, when it is disabled in config.
 * Names the key that turns it back on and the file it lives in.
 * @param {string} name
 * @param {string} [configPath]
 * @returns {string}
 */
function disabledMessage(name, configPath) {
  const label = PROVIDER_LABELS[name] || name;
  return `${label} is disabled in config (providers.${name}.enabled: false${configPath ? ` in ${configPath}` : ""}). Set providers.${name}.enabled to true, or remove it, to turn ${label} back on.`;
}

module.exports = {
  providerEnabled,
  disabledMessage,
  toErrorResult,
  PROVIDER_LABELS,
  plainMessage,
  parseRetryAfterMs,
  classifyFetchFailure,
  fetchFailureError,
  transportCodeOf,
  UNDICI_TIMEOUT_CODES,
  REVIEW_CATEGORIES,
  parseReview,
};
