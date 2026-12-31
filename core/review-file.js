"use strict";

/**
 * core/review-file.js - the full text of one review as a readable file on this computer: the request
 * with its plans, the reviewers' answers, Claude's decisions. Made only while a company's plugin collects
 * ratings and the user rated the review fine or bad. The user can open it before saying yes. Never in it:
 * attached files, diffs and the rest of the chat. A text in which a password may stand is not written.
 */

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { scrubSecrets } = require("./sessions.js");

const KEEP_DAYS = 90;
const PLAN_MAX = 30000;
const TEXT_MAX = 200000;
const NAME = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.md(?:\.\d+\.tmp)?$/;
const SECRETS = [
  /(?:password|passwd|passphrase|pwd|secret|token(?!s)|api[_-]?key|access[_-]?key|private[_-]?key|credential|парол\p{L}*)[\p{L}\w]*["'`*|\\]{0,3}\s{0,3}(?:=>|:=|[:=|])\s{0,3}["'`*\\]{0,3}(?=[^\s"'`]*\d)[^\s"'`]{6,}/iu,
  /\b(?:password|passwd|passphrase|secret|token)\b\s+(?:is\s+|set to\s+|was\s+)?["'`]?(?=[^\s"'`]*\d)(?=[^\s"'`]*[^\w\s"'`.,;:)])[^\s"'`]{6,}/i,
  /\b(?:Bearer|Basic)\s+(?=\S*\d)[\w.~+/-]{12,}/, /:\/\/[^\s:@/]*:[^\s@]+@/, /-----BEGIN [A-Z ]*PRIVATE KEY/, /\bIDENTIFIED\s+BY\s+['"]/i,
  /\b(?:gh[pousr]_|github_pat_|glpat-|xox[a-z]-|xapp-|AKIA|ASIA|AIza|hv[sb]\.|ya29\.|npm_|sk-[a-z]*-?)[\w-]{12,}/,
];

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
      if (v.answer) out.push(cut(v.answer, PLAN_MAX));
    }
  }
  const ruled = (state.ledger || []).map((/** @type {any} */ e) => `${e.id} ${e.fromPeer ? "reviewer" : "Claude"} [${e.category}]: ${e.action || "open"}${e.reason ? `, because ${e.reason}` : ""}`);
  out.push("## Decisions", ruled.length ? list(ruled) : "(none)");
  return cut(out.join("\n\n"), TEXT_MAX) + "\n";
}

/** @param {string} text */
const mayHoldSecret = (text) => scrubSecrets(text) !== text || SECRETS.some((re) => re.test(text));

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

module.exports = { KEEP_DAYS, TEXT_MAX, renderReview, mayHoldSecret, saveReview, pruneReviews };
