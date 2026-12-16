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
 * @param {{status?:number, code?:string, kind?:string, message?:string, retryAfterMs?:number, transportCode?:string, partial?:boolean, usage?:import('./types.js').Usage}} err
 * @param {(status?:number, code?:string) => {errorKind:string, retryable:boolean}} classify
 * @param {Partial<DelegationError>} [extra]  merged onto the result (e.g. reasoningEffort)
 * @returns {DelegationError}
 */
function toErrorResult(name, model, started, err, classify, extra) {
  const { errorKind, retryable } = classify(err?.status, err?.kind ?? err?.code);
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
    ...(err && err.partial === true ? { partial: true } : {}),
    // Token counts the upstream reported even though the call failed (e.g. an output limit spent on reasoning).
    ...(err && err.usage && typeof err.usage === "object" ? { usage: err.usage } : {}),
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
 * @property {import("./review-schema.js").Impact} [impact]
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
const NEGATION_RE = /\b(?:not|cannot|can['’]t|won['’]t|unable\s+to)\b/i;
const NEGATION_END_RE = new RegExp(NEGATION_RE.source + "[*_`]*$", "i");
const QUALIFIER_RE = /\b(?:only|unless|until|if|once|provided|pending|after|not|cannot|can't)\b/i;
const STRONG_QUALIFIER_RE = /\b(?:only|unless|until|if|once|provided|pending|not|cannot|can't)\b/i;
const NOTHING_RE = /^(?:none|nothing|n\/a|nil|no(?:ne)?\s+(?:blockers?|issues?|critical\s+issues?|blocking\s+issues?)(?:\s+found)?)[.!]?$/i;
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
  // Keep offsets into the original line so a qualification retains its exact text.
  ln = ln.replace(/~~.*?~~/g, (span) => " ".repeat(span.length));
  // Mask quoted verdict statements, but keep backticks used to style a token.
  let line = "", end = 0;
  let open = null;
  for (const ticks of ln.matchAll(/`+/g)) {
    if (!open) { open = ticks; continue; }
    if (ticks[0] !== open[0]) continue;
    if (VERDICT_RE.test(ln.slice(open.index + open[0].length, ticks.index))) {
      line += ln.slice(end, open.index) + " code ".padEnd(ticks.index + ticks[0].length - open.index);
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

/** @param {string} tail */
function qualifiedApproval(tail) {
  return QUALIFIER_RE.test(tail.replace(/\([^()]*\)/g, (m) => (STRONG_QUALIFIER_RE.test(m) ? m : "")));
}

// A withdrawn vote still separates lists, and withdrawing APPROVE does not withdraw its condition.
const VOTE_BOUNDARY_RE = /^[#*_`\s]*(?:(?:my|final)\s+[*_\s]*)?verdict\b[^a-z0-9_]*(?:(?:not|cannot)\s+[*`~]*)?(_*)(APPROVE|REJECT|REQUEST[_\s]CHANGES)\1\b/i;

/** @param {string} plain */
function conflictsWithApproval(plain) {
  return NEGATION_END_RE.test(plain)
    || /\b(?:not|cannot)\s+approve\b/i.test(plain)
    || /^(?:(?:not|cannot)\s+)?(?:reject|request[_\s]changes)\b/i.test(plain)
    || (/\bverdict\b/i.test(plain) && /\b(?:reject|request[_\s]changes)\b/i.test(plain));
}

// The reply format itself, repeated back: it lists every verdict and casts none.
/** @param {string} ln */
function formatEcho(ln) {
  return verdictLine(ln) === "..." && /\bAPPROVE\b/i.test(ln) && /\bREJECT\b/i.test(ln) && /\bREQUEST[_\s]CHANGES\b/i.test(ln);
}

/** @param {string} text @param {boolean} decision */
function reviewLines(text, decision) {
  const lines = [];
  let fence = "";
  let ambiguous = false;
  let hiddenContext = false;
  let votePresent = false;
  /** @type {Set<string>} */ const quotedIssues = new Set();
  for (const ln of safeString(text).split(/\r?\n/)) {
    const mark = ln.match(FENCE_RE)?.[1];
    if (mark) {
      if (!fence) fence = mark;
      else if (mark === fence) fence = "";
      continue;
    }
    if (decision) {
      // A quotation cannot supply a vote or an issue. Evidence of hidden dissent can veto agreement.
      const t = ln.replace(/^\s*(?:>\s*)+/, "").trim();
      const hidden = fence || QUOTED_RE.test(ln);
      const tag = hidden && BULLET_RE.test(t) && tagOf(t);
      if (tag) quotedIssues.add(tag.description);
      if (hidden && !fence && NOTE_BULLET_RE.test(t)) continue;
      const plain = t.replace(MD_EMPHASIS, "").trim();
      if (/\b(?:approve|reject|request[_ ]changes)\b/i.test(plain)) votePresent = true;
      if (!formatEcho(t) && conflictsWithApproval(plain)) ambiguous = true;
      if (hidden && t) {
        hiddenContext = true;
        // Hiding a blockers heading must not move the following visible list into NOTES.
        if (BLOCKERS_HEAD_RE.test(t)) lines.push(t);
        const vote = t.match(VOTE_BOUNDARY_RE);
        if (tag || NOTE_BULLET_RE.test(t) || CONDITION_TEXT_RE.test(plain)
          || (vote && qualifiedApproval(t.slice(vote[0].length)))) ambiguous = true;
      }
    }
    if (fence || (decision && QUOTED_RE.test(ln))) continue;
    if (decision && /^\s+\S/.test(ln)) {
      while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    }
    lines.push(ln);
  }
  return { lines, ambiguous, hiddenContext, quotedIssues, votePresent };
}

/**
 * Parse a consensus REVIEW reply into a verdict + categorized critical issues.
 * Best-effort and NEVER throws. Line-based (no regex backtracking on large input).
 * @param {string} text
 * @param {{notes?:boolean}} [opts]
 * @returns {ParsedReview}
 */
function parseReview(text, opts) {
  const decision = !!opts?.notes;
  const { lines, ambiguous, hiddenContext, quotedIssues, votePresent } = reviewLines(text, decision);
  const { body, verdictLines, first, notes, needs } = splitSections(lines, decision);
  const { verdict, index, end, heading } = resolveVerdict(verdictLines);
  const { issues, asides } = decision
    ? resolveIssues(body, { verdict, quotedIssues, votePresent, first: first < 0 ? index : first })
    : resolveIssues(lines);
  const suffix = verdict === "APPROVE" && end !== undefined ? body[index].trim().slice(end) : "";
  const tail = (decision ? suffix.replace(/^[*_`]+/, "") : suffix).trim();
  /** @type {Set<string>} */ const qualifications = new Set();
  if (qualifiedApproval(tail)) qualifications.add(tail);
  // Preserve other qualifications on dissent and before accepting an otherwise clean approval.
  if (decision && (verdict !== "APPROVE" || !issues.length)) {
    for (const line of body) {
      const match = line.match(VOTE_BOUNDARY_RE);
      if (match?.[2].toUpperCase() !== "APPROVE") continue;
      const rest = line.slice(match[0].length).replace(/^[*_`~]+/, "").trim();
      if (qualifiedApproval(rest)) qualifications.add(rest);
    }
  }
  /** @type {ReviewCriticalIssue[]} */
  const qualifiers = [...qualifications].map((description) => ({ category: REVIEW_FALLBACK_CATEGORY, description }));
  let result = verdict;
  if (verdict === "APPROVE" && qualifications.size) result = "REQUEST_CHANGES";
  if (decision && result === "APPROVE" && !issues.length) {
    if (ambiguous || (hiddenContext && body.some((line) => tagOf(line)?.description === ""))) result = null;
    if (end === undefined) {
      const standalone = lines.filter((line) => line.trim()).length === 1;
      const headed = heading !== undefined && heading === verdictLines.findIndex((line) => line.trim());
      if (hiddenContext || (!standalone && !headed)) result = null;
    }
  }
  return {
    verdict: result,
    criticalIssues: [...qualifiers, ...issues],
    ...(decision && { notes: notes.concat(asides).slice(0, MAX_NOTES), needs }),
  };
}

const NOTES_RE = /^[#*_`\s]*notes[*_`\s]*:?[*_`\s]*$/i;
const NEEDS_RE = /^[#*_`\s]*needs[*_`\s]*:?[*_`\s]*$/i;
const BLOCKERS_HEAD_RE = /^[#*_`\s]*(?:conditions|blockers?|blocking(?:\s+issues)?|critical\s+issues|must[-\s]fix)[*_`\s]*(?::[*_`\s]*)?$/i;
const NOTE_BULLET_RE = /^(?:[-*+•]|\d+[.)])\s+/;
const MAX_NOTES = 20;
const MAX_NOTE_CHARS = 500;
const MAX_NEEDS = 10;
const MAX_NEED_CHARS = 300;
const CONDITIONAL_BULLET_RE = /^(?:only\s+(?:if|after)|unless|until|pending|missing|must\s+fix)\b/i;
const BLOCKER_PREFIX_RE = /^(?:[-*+•]|\d+[.)])\s*blocker:/i;
// A bullet whose first bracket run ends in a known category: `- [ops] ...`, `- [P0] [security] ...`.
const LEAD_CAT_RE = /^(?:(?:[-*+•]|\d+[.)])\s*)?[*_`\s]*(?:\[[^\][]{0,40}\][*_`\s]*){0,3}?\[\s*(?:security|correctness|scope|ambiguity|performance|ops)\s*\]/i;
// What follows the bracket of a markdown link, whatever its label: `[text](url)`, `[text][ref]`, `[text]: target`.
const NOT_LINK = "(?![(\\[]|:\\s*(?:(?:<[^>]*>|\\S+)\\s*(?:[\"'(].*)?)?$)";
const SEVERITY = "(?:p\\d|s\\d|sev[- ]?\\d|blocker|critical|high|medium|low|major|minor)";
// A bullet that leads with a tag of its own and not with a link (`- [bug] ...`, `1. [P0] [bug] ...`). Two brackets
// with no space between them are a reference link, unless the first is a severity label (`1. [P0][security] ...`).
const LEAD_TAG_RE = new RegExp("^(?:(?:[-*+•]|\\d+[.)])\\s*)?[*_`\\s]*(?:\\[[^\\][]{0,40}\\][*_`\\s]+|\\[\\s*" + SEVERITY + "\\s*\\][*_`\\s]*){0,3}?\\[\\s*(?:[A-Za-z_]+|" + SEVERITY + ")\\s*\\]" + NOT_LINK, "i");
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
 * @param {string} text
 */
function descriptionText(text) {
  text = text.trim().replace(BOLD_CONDITION_RE, "$1");
  for (const mark of ["**", "__", "*", "_", "`"]) {
    if (!text.startsWith(mark) || !text.endsWith(mark) || text.length <= mark.length * 2) continue;
    const inner = text.slice(mark.length, -mark.length);
    if (inner.includes(mark) || inner !== inner.trim() || (mark === "`" && CONDITION_TEXT_RE.test(inner))) continue;
    return inner;
  }
  return text;
}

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
  chosen ??= trimmed.match(/\[\s*([ps]\d|sev[- ]?\d)\s*\]/i);
  if (chosen?.index === undefined) return null;
  const cat = chosen[1].toLowerCase();
  const known = REVIEW_CATEGORIES.includes(cat);
  const category = /** @type {ReviewCriticalIssue["category"]} */ (known ? cat : REVIEW_FALLBACK_CATEGORY);
  const prefix = trimmed.slice(0, chosen.index);
  let rest = trimmed.slice(chosen.index + chosen[0].length);
  const mark = prefix.match(/(?:\*\*|__|[*_`])$/)?.[0];
  if (mark && rest.startsWith(mark)) rest = rest.slice(mark.length);
  else if (mark && rest.endsWith(mark)) rest = rest.slice(0, -mark.length);
  const text = descriptionText(rest.replace(/^:(?=\s|$)/, ""));
  return { category, description: text && !ARTIFACT_RE.test(text) ? text : "", known };
}

/**
 * Split a reply into the lines that may carry blockers, its NOTES block and its NEEDS block.
 * Explicit blocking language can also end a section.
 * @param {string[]} lines
 * @param {boolean} decision
 * @returns {{body:string[], verdictLines:string[], first:number, notes:string[], needs:string[]}}
 */
function splitSections(lines, decision) {
  /** @type {string[]} */ const body = [];
  /** @type {string[]} */ const verdictLines = [];
  /** @type {string[]} */ const notes = [];
  /** @type {string[]} */ const needs = [];
  /** @type {("notes"|"needs"|null)} */ let section = null;
  let first = -1;
  let previousNegation = false;
  let pendingTag = false;
  for (const ln of lines) {
    const t = ln.trim();
    if (NOTES_RE.test(t) || NEEDS_RE.test(t)) {
      section = NOTES_RE.test(t) ? "notes" : "needs";
      previousNegation = false;
      body.push("");
      verdictLines.push(t); // keep a mid-reply token from becoming the last line
      continue;
    }
    let v = verdictLine(t);
    const keyword = v.match(VERDICT_RE);
    if (previousNegation || (keyword && NEGATION_RE.test(v.slice(0, keyword.index)))) v = "...";
    const sentinel = SENTINEL_RE.test(v);
    if (section) {
      const verdict = !NOTE_BULLET_RE.test(t) && VERDICT_LEAD_RE.test(v) && (sentinel || VERDICT_WORD_RE.test(v) || VERDICT_RE.test(v));
      const item = t.replace(NOTE_BULLET_RE, "").replace(BOLD_CONDITION_RE, "$1");
      const tag = tagOf(t);
      const description = tag?.description ?? item;
      const detached = pendingTag && t && !NOTE_BULLET_RE.test(t);
      const blocker = BLOCKER_PREFIX_RE.test(t) || CONDITION_TEXT_RE.test(description) || CONDITIONAL_BULLET_RE.test(item) || detached;
      if (verdict || HEADING_RE.test(t) || BLOCKERS_HEAD_RE.test(t) || (decision && blocker)) section = null;
      if (t) pendingTag = false;
    }
    if (!section) {
      if (t) {
        previousNegation = NEGATION_END_RE.test(t);
        pendingTag = decision && LEAD_TAG_RE.test(t) && tagOf(t)?.description === "";
      }
      const boundary = decision && t.match(VOTE_BOUNDARY_RE);
      if (first < 0 && (sentinel || boundary || (VERDICT_LEAD_RE.test(v) && keyword))) first = body.length;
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
  return { body, verdictLines, first, notes, needs };
}

const STRICTNESS = { APPROVE: 0, REQUEST_CHANGES: 1, REJECT: 2 };
const QUOTED_RE = /^\s*>/;

/**
 * The verdict of the `VERDICT:` lines. A quoted line (`> VERDICT: ...`) counts only when no
 * unquoted one exists, and lines that disagree read as the strictest, so a prose line such as
 * "Verdict: approve only after X" can never turn a later REJECT into an approval.
 * @param {string[]} lines
 */
function sentinelVerdict(lines) {
  let best = null;
  for (const [index, ln] of lines.entries()) {
    const m = ln.match(SENTINEL_RE);
    if (!m) continue;
    const verdict = normVerdict(m[1]);
    const quoted = QUOTED_RE.test(ln);
    if (!best || (best.quoted !== quoted ? !quoted : STRICTNESS[verdict] >= STRICTNESS[best.verdict])) {
      best = { verdict, quoted, index, end: m[0].length };
    }
  }
  return best;
}

/**
 * @param {string[]} lines
 * @returns {{verdict:ParsedReview["verdict"], index:number, end?:number, heading?:number}}
 */
function resolveVerdict(lines) {
  const sentinel = sentinelVerdict(lines);
  if (sentinel) return sentinel;
  for (const [index, ln] of lines.entries()) {
    const m = ln.match(VERDICT_RE);
    if (m) return { verdict: normVerdict(m[1]), index, end: (m.index ?? 0) + m[0].length };
  }
  // Heading-split: a "Verdict" heading line, then a bare token within the next 3 non-empty lines
  for (let i = 0; i < lines.length; i++) {
    if (!VERDICT_WORD_RE.test(lines[i].trim())) continue;
    for (let j = i + 1; j < lines.length && j <= i + 3; j++) {
      const t = lines[j].replace(MD_EMPHASIS, "").trim();
      if (!t) continue;
      if (TOKEN_LINE_RE.test(t)) return { verdict: normVerdict(t), index: j, heading: i };
      break; // first non-empty line under the heading was not a token -> stop
    }
  }
  // Bare standalone token, restricted to the FIRST or LAST non-empty line so a
  //    stray mid-body token (e.g. an "APPROVE" heading in an example) cannot hijack.
  const nonEmpty = lines.map((line, index) => ({ token: line.replace(MD_EMPHASIS, "").trim(), index })).filter((l) => l.token);
  for (const line of [nonEmpty[0], nonEmpty[nonEmpty.length - 1]]) {
    if (line && TOKEN_LINE_RE.test(line.token)) return { verdict: normVerdict(line.token), index: line.index };
  }
  return { verdict: null, index: -1 };
}

/**
 * @param {string[]} lines
 * @param {{ first:number, verdict:ParsedReview["verdict"], quotedIssues:Set<string>, votePresent:boolean }} [decision]
 */
function resolveIssues(lines, decision) {
  const first = decision?.first ?? -1;
  const approval = first >= 0 && decision?.verdict === "APPROVE";
  const finalTags = approval && lines.some((line, i) => i > first && LEAD_TAG_RE.test(line.trim()));
  const emptyTag = decision && (decision.quotedIssues.has("") ||
    lines.some((line) => /\][*_`]*$/.test(line.trim()) && LEAD_TAG_RE.test(line.trim()) && tagOf(line)?.description === ""));
  /** @type {Map<string, ReviewCriticalIssue>} */ const before = new Map();
  /** @type {Map<string, ReviewCriticalIssue>} */ const after = new Map();
  /** @type {string[]} */ const asides = [];
  const seenAsides = new Set();
  let replaces = false;
  let directList = false;
  for (let i = 0; i < lines.length; i++) {
    const at = i;
    const trimmed = lines[i].trim();
    const item = descriptionText(trimmed.replace(NOTE_BULLET_RE, ""));
    const orphan = emptyTag && trimmed && !BULLET_RE.test(trimmed)
      && !TOKEN_LINE_RE.test(trimmed.replace(MD_EMPHASIS, "")) && !isVerdictLine(trimmed)
      && !HEADING_RE.test(trimmed) && !BLOCKERS_HEAD_RE.test(trimmed);
    const explicit = decision && !isVerdictLine(trimmed) && (CONDITION_TEXT_RE.test(item)
      || ((first >= 0 || decision.votePresent) && NOTE_BULLET_RE.test(trimmed)));
    const tag = BULLET_RE.test(trimmed) ? tagOf(trimmed) : null;
    if (!orphan && !explicit && !tag) continue;
    const inList = first >= 0 && at > first;
    let category = tag?.category ?? REVIEW_FALLBACK_CATEGORY;
    let description = tag?.description ?? item;
    let borrowed = false;
    let shared = false;
    if (!description && i + 1 < lines.length) {
      const j = i + 1;
      if (approval && at === first) continue;
      const nt = lines[j].trim().replace(BOLD_CONDITION_RE, "$1");
      if (!nt || HEADING_RE.test(nt) || isVerdictLine(nt) || BLOCKERS_HEAD_RE.test(nt)) continue;
      // A numbered line is the description of the category-only line above it, unless it leads with its own
      // category and has text. One with a tag and no text after it ("1. [ops]", "1. CONDITION: [ops]") is both:
      // the description, and still a bullet, so that it can take its own text from the line below it.
      const numbered = NUMBERED_RE.test(nt);
      const own = numbered ? tagOf(nt) : null;
      const tagsOnly = !!own && !own.description;
      // A numbered line stays a bullet of its own when it has a tag and text, and either a known category, the
      // tag in the lead, a condition as its text, or a verdict line above it. Where it would only be a note on
      // its own, the line above keeps it as its description, so the reply still blocks.
      const noteOnly = approval && j <= first && !LEAD_CAT_RE.test(nt);
      const ownIssue = !!own && !tagsOnly && !noteOnly
        && (own.known || LEAD_TAG_RE.test(nt) || CONDITION_TEXT_RE.test(own.description) || isVerdictLine(trimmed));
      if (BULLET_RE.test(nt) && (!numbered || ownIssue)) continue;
      description = descriptionText(tagsOnly ? nt.replace(/\s+~+$/, "") : nt);
      borrowed = numbered;
      // A numbered line taken as the text is used up. Any other line is no bullet, except a bold CONDITION line
      // with a tag, which is still read as a bullet of its own.
      shared = tagsOnly || (BOLD_CONDITION_RE.test(lines[j].trim()) && !!tagOf(nt));
      if (!shared) i = j;
    }
    if (!tag && NUMBERED_RE.test(trimmed) && /^(?:looks (?:fine|good)|nothing to add)[.!]?$/i.test(description)) continue;
    if (!description || ARTIFACT_RE.test(description) || (!tag && NOTHING_RE.test(description.trim()))) continue;
    const indent = lines[at].length - lines[at].trimStart().length;
    while (!shared && i + 1 < lines.length) {
      const next = lines[i + 1];
      const t = next.trim();
      if (!t || next.length - next.trimStart().length <= indent || NOTE_BULLET_RE.test(t)
        || HEADING_RE.test(t) || BLOCKERS_HEAD_RE.test(t) || isVerdictLine(t) || LEAD_TAG_RE.test(t) || LEAD_CAT_RE.test(t)) break;
      if (decision && CONDITION_TEXT_RE.test(t)) {
        if (t !== description || t.replace(CONDITION_TEXT_RE, "").trim()) break;
        i++;
        continue;
      }
      description += " " + t;
      i++;
    }
    const condition = CONDITION_TEXT_RE.test(description);
    if (condition && !description.replace(CONDITION_TEXT_RE, "").trim()) {
      category = REVIEW_FALLBACK_CATEGORY;
      // The closing round recognizes conditions by prefix alone. Keep the label ahead of an empty marker.
      const label = tag ? trimmed.replace(NOTE_BULLET_RE, "") : trimmed;
      if (!tag && CONDITION_TEXT_RE.test(label)) description = "[ambiguity] " + label;
      else description = tag && !tag.description ? label + " " + description : label;
    }
    const key = category + "\0" + (decision ? description : description.replace(/\s+/g, " ").toLowerCase());
    const aside = tag && !LEAD_CAT_RE.test(trimmed) && !BLOCKER_PREFIX_RE.test(trimmed)
      && !(LEAD_TAG_RE.test(trimmed) && (condition || !finalTags));
    if (approval && !inList && aside && !decision?.quotedIssues.has(description)) {
      if (before.has(key) || seenAsides.has(key)) continue;
      seenAsides.add(key);
      asides.push(`[${category}] ${description.length <= MAX_NOTE_CHARS ? description : `${description.slice(0, MAX_NOTE_CHARS)}...`}`);
      continue;
    }
    if (inList && replacesEarlier(trimmed, borrowed, description)) {
      replaces = true;
      // Numbered references and indirect labels retain the draft rule, even on approval.
      if (!NUMBERED_RE.test(trimmed) || (LEAD_TAG_RE.test(trimmed) && LEAD_CAT_RE.test(trimmed))) directList = true;
    }
    const target = inList ? after : before;
    if (!target.has(key)) target.set(key, { category, description });
  }
  const approvalList = decision && first >= 0 && (approval || lines[first].match(VOTE_BOUNDARY_RE)?.[2].toUpperCase() === "APPROVE");
  // A continuous list split by a dissent, or repeated across it, is not a separate draft.
  const prev = lines[first - 1]?.trim();
  const splitList = !approvalList && prev && LEAD_CAT_RE.test(prev) && lines.slice(first + 1).every((line) => {
    const t = line.trim();
    return !t || isVerdictLine(t) || BLOCKERS_HEAD_RE.test(t)
      || (LEAD_CAT_RE.test(t) && NUMBERED_RE.test(prev) === NUMBERED_RE.test(t));
  });
  const repeated = [...before.keys()].some((key) => after.has(key));
  if (replaces && !splitList && !repeated && !(approvalList && directList)) return { issues: [...after.values()], asides: [] };
  for (const [key, issue] of after) before.set(key, issue);
  return { issues: [...before.values()], asides: replaces ? [] : asides };
}

/**
 * Whether a provider is enabled in config: a missing block or flag means enabled, only an
 * explicit `providers.<name>.enabled: false` disables it. The one rule every tool uses
 * (fan-out selection, ask-*, the standalone bridges). For OpenRouter this is the explicit
 * opt-out only; "no block and no key" is a missing credential, not a disabled provider.
 * Claude is the exception: it runs only with an explicit `enabled: true`.
 * @param {any} config  resolved config (anything with a `providers` map)
 * @param {string} name provider name (claude, codex, gemini, grok, openrouter, ollama, lmstudio, bedrock)
 * @returns {boolean}
 */
function providerEnabled(config, name) {
  const p = config && config.providers && config.providers[name];
  return name === "claude" ? p?.enabled === true : !p || p.enabled !== false;
}

const PROVIDER_LABELS = /** @type {Record<string,string>} */ ({ claude: "Claude", codex: "GPT (Codex)", gemini: "Gemini", grok: "Grok", openrouter: "OpenRouter", ollama: "Ollama", lmstudio: "LM Studio", bedrock: "Bedrock" });

/**
 * The message a tool returns, instead of calling the provider, when it is disabled in config.
 * Names the key that turns it back on and the file it lives in.
 * @param {string} name
 * @param {string} [configPath]
 * @returns {string}
 */
function disabledMessage(name, configPath) {
  const label = PROVIDER_LABELS[name] || name;
  return `${label} is disabled in config (providers.${name}.enabled: false${configPath ? ` in ${configPath}` : ""}). Set providers.${name}.enabled to true${name === "claude" ? "" : ", or remove it,"} to turn ${label} back on.`;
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
