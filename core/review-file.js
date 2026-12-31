"use strict";

/**
 * core/review-file.js - the full text of one review as a readable file on this computer: the request
 * with its plans, the reviewers' answers, Claude's decisions. Made only while a company's plugin collects
 * ratings and the user rated the review fine or bad. The user can open it before saying yes. Never in it:
 * attached files, diffs and the rest of the chat.
 *
 * No program knows every password. So a clear one stops everything, and a line that only looks like
 * one is shown to the user before the question (doubtfulLines). The user's yes stays the protection.
 */

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

const KEEP_DAYS = 90;
const PLAN_MAX = 30000;
const TEXT_MAX = 200000;
const NAME = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.md(?:\.\d+\.tmp)?$/;
// Forms that are a secret wherever they stand.
const FORMS = [
  /-----BEGIN [A-Z ]{0,30}PRIVATE KEY/, /\beyJ[\w-]{10,}\.[\w-]{10,}/, /:\/\/[^\s:@/]{0,64}:[^\s@/]{1,200}@/, /\bhttps:\/\/hooks\.slack\.com\/\S/, /\bIDENTIFIED BY ['"]/i,
  /\b(?:Bearer|Basic) (?=[^\s"'`]{0,60}\d)[\w.~+/=-]{12,}/, /\s(?:-u|--user)[ =]["']?[^\s:"']{1,64}:[^\s"']{3,}/, /\bmysql\w{0,10} [^\n]{0,120}? -p[^\s"']{4,}/,
  /\b(?:gh[pousr]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|xox[a-z]-[\w-]{10,}|xapp-[\w-]{10,}|A[KS]IA[0-9A-Z]{16}|AIza[\w-]{30,}|hv[sb]\.[\w-]{12,}|ya29\.[\w-]{10,}|npm_[A-Za-z0-9]{36}|sk-(?:[a-z]+-)?[\w-]{20,})/,
];
const KEY = /password|passwd|passphrase|(?:^|[^a-z])pass(?![a-z])|pwd|secret|token(?!s)|api[_-]?key|access[_-]?key|private[_-]?key|credential|парол/i;

/**
 * Looks at the words after a key word such as "password", on its line and on the next three lines with text.
 * @param {string} text @returns {{clear:boolean, doubtful:string[]}}
 */
function look(text) {
  const doubtful = /** @type {string[]} */ ([]);
  let lines = 0;
  for (const line of text.split("\n")) {
    const words = line.slice(0, 20000).match(/\S+/g);
    if (!words) continue;
    let hot = lines-- > 0, own = false, seen = false;
    for (let i = 0; i < words.length; i++) {
      let w = words[i].slice(0, 400);
      if (KEY.test(w) || (/^api$/i.test(w) && /^key/i.test(words[i + 1] || ""))) {
        [hot, own, lines] = [true, true, 3];
        w = /[=:](.*)$/s.exec(w)?.[1] ?? "";
      }
      if (!hot) continue;
      w = w.replace(/^["'`*|(<[]+|["'`*|)>\],.;:]+$/g, "");
      if (w.length < 6 || /^\$[A-Z{(]/.test(w) || !/\d/.test(w) || !/\p{L}/u.test(w)) continue;
      const sign = /[!@$%^&*?~+]/.test(w), code = /[[\](){}\\]|\/\//.test(w);
      const random = (w.length > 19 && /^[0-9a-f]+$/i.test(w)) || (w.length > 19 && /^[\w+/=-]+$/.test(w) && /[a-z]/.test(w) && /[A-Z]/.test(w) && (w.match(/\d+/g) || []).length > 2);
      if (random || (sign && !code)) return { clear: true, doubtful: [] };
      if (own && (sign || /^[\w-]+$/.test(w))) seen = true;
    }
    if (seen && doubtful.length < 5) doubtful.push(line.trim().slice(0, 200));
  }
  return { clear: false, doubtful };
}

/** @param {string} text */
const mayHoldSecret = (text) => FORMS.some((re) => re.test(text)) || look(text).clear;
/** Up to five lines in which a password may stand, for the eyes of the user. @param {string} text */
const doubtfulLines = (text) => look(text).doubtful;

const cut = (/** @type {unknown} */ s, /** @type {number} */ max) => { const t = typeof s === "string" ? s.trim() : ""; return t.length > max ? `${t.slice(0, max)}\n[cut after ${max} characters]` : t; };
const list = (/** @type {unknown[]} */ items) => items.map((i) => `- ${String(i).replace(/\s*\n\s*/g, " ")}`).join("\n");

/** @param {any} state  the finished loop state @param {{version:string, week:string}} at @returns {string} */
function renderReview(state, at) {
  const frame = state.frame || {};
  const last = { round: state.round, plan: state.currentPlan, blindVerdict: state.blindVerdict, results: state.results };
  const rounds = [...(state.history || []).filter((/** @type {any} */ h) => h.round !== last.round || !(last.results || []).length), ...((last.results || []).length ? [last] : [])];
  const out = [`# Review, ${at.week}, Deliberation ${at.version}`, `Result: ${state.status}${state.stopReason ? ` (${state.stopReason})` : ""}, rounds: ${rounds.length}`,
    "## Request", `Question: ${cut(frame.decision, 2000)}`, `What blocks: ${cut(frame.bar, 2000)}`];
  if (frame.outOfScope) out.push(`Out of scope: ${cut(frame.outOfScope, 2000)}`);
  for (const r of rounds) {
    out.push(`## Round ${r.round}`, "### Plan", cut(r.plan, PLAN_MAX) || "(none)", "### Claude's own verdict first", cut(r.blindVerdict, 5000) || "(none)");
    for (const v of r.results || []) {
      out.push(`### Answer of ${v.source}: ${v.isError ? `failed (${v.errorKind || "error"})` : v.verdict || "no verdict"}`);
      const issues = (v.criticalIssues || []).map((/** @type {any} */ i) => `[${i.category}] ${i.description}`);
      if (issues.length) out.push(list(issues));
      if ((v.notes || []).length) out.push("Notes:", list(v.notes.map((/** @type {any} */ n) => n.text || n)));
      if (v.text && !v.structured) out.push(cut(v.text, PLAN_MAX));
    }
  }
  if (state.currentPlan && !rounds.some((r) => r.plan === state.currentPlan)) out.push("## Last plan, not reviewed", cut(state.currentPlan, PLAN_MAX));
  const ruled = (state.ledger || []).map((/** @type {any} */ e) => `${e.id} ${e.fromPeer ? "reviewer" : "Claude"} [${e.category}]: ${e.action || "open"}${e.reason ? `, because ${e.reason}` : ""}`);
  out.push("## Decisions", ruled.length ? list(ruled) : "(none)");
  // Without invisible characters, so that everybody sees what is there.
  return cut(out.join("\n\n").replace(/\r\n?/g, "\n").replace(/[^\P{C}\n\t]/gu, "").replace(/[\u00a0\u202f]/g, " ").replace(/\n[ \t\n]*\n/g, "\n\n"), TEXT_MAX) + "\n";
}

const isOurs = (/** @type {string} */ dir) => fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;

/** @param {string} dir @param {string} run @param {string} text @returns {{file:string, sha:string}} */
function saveReview(dir, run, text) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!isOurs(dir)) throw new Error("the folder for reviews is a link");
  pruneReviews(dir, Date.now());
  const file = path.join(dir, `${run}.md`);
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, text, { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return { file, sha: createHash("sha256").update(text).digest("hex") };
}

/** Delete our files that are older than KEEP_DAYS. @param {string} dir @param {number} now */
function pruneReviews(dir, now) {
  if (!isOurs(dir)) return;
  for (const n of fs.readdirSync(dir)) {
    const file = path.join(dir, n);
    const stat = NAME.test(n) && fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && stat.isFile() && stat.mtimeMs < now - KEEP_DAYS * 86400000) fs.rmSync(file, { force: true });
  }
}

module.exports = { KEEP_DAYS, TEXT_MAX, renderReview, mayHoldSecret, doubtfulLines, saveReview, pruneReviews };
