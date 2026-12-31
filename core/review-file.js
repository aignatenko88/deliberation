"use strict";

/**
 * core/review-file.js - the full text of one review as a readable file on this computer: the request
 * with its plans, the reviewers' answers, Claude's decisions. Made only while a company's plugin collects
 * ratings and the user rated the review fine or bad. The user can open it before saying yes. Never in it:
 * attached files, diffs and the rest of the chat.
 *
 * No program recognises every password. So none is searched for: every word that mixes letters with digits
 * or signs is hidden, and on lines near a word like "password" every value. What it hides too much costs little.
 * A password made only of letters, far from such a word, stays. The user's yes remains the protection.
 */

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

const KEEP_DAYS = 90;
const PLAN_MAX = 30000;
const TEXT_MAX = 200000;
const NAME = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.md(?:\.\d+\.tmp)?$/;
const HIDDEN = "[hidden]";
// Forms that are hidden as a whole, wherever they stand.
/** @type {[RegExp, string][]} */
const FORMS = [
  [/-----BEGIN [A-Z ]{0,30}PRIVATE KEY[^\n]*(?:\n(?!-----END)[^\n]*)*(?:\n-----END[^\n]*)?/g, HIDDEN],
  [/:\/\/[^\s:@/]{0,64}:[^\s@/]{1,200}@/g, `://${HIDDEN}@`], [/\bhttps:\/\/hooks\.slack\.com\/\S+/g, HIDDEN],
  [/\b(Bearer|Basic) [\w.~+/=-]{8,}/g, `$1 ${HIDDEN}`], [/(\s(?:-u|--user)[ =]["']?)[^\s:"']{1,64}:[^\s"']+/g, `$1${HIDDEN}`], [/(\bmysql\w{0,10} [^\n]{0,120}? -p)[^\s]+/g, `$1${HIDDEN}`],
];
const KEY = /password|passwd|passphrase|(?:^|[^a-z])pass(?![a-z])|dbpass|_pass|pwd|secret|token(?!s)|api[ _-]?key|access[ _-]?key|private[ _-]?key|credential|\blogin\b|парол/i;
// Names of formats and services that mix letters and digits.
const KNOWN = /^(?:sha(?:1|224|256|384|512)|md5|base(?:32|64)|utf(?:8|16)|oauth2?|http[23s]?|ipv[46]|ec2|x509|k8s|i18n|rfc\d{3,5}|cwe\d*|ed25519|aes(?:128|256)|node\d\d|python3)$/i;
const FILE = /^[\w./@-]*[\p{L}_-]\.[a-z]{1,5}(?::\d+(?:[-–]\d+)?)?$/iu;
const mixed = (/** @type {string} */ s) => /\p{L}/u.test(s) && /\d/.test(s);

/** Every password-like word of a text replaced. @param {string} text */
function hide(text) {
  for (const [re, to] of FORMS) text = text.replace(re, to);
  let near = 0;
  return text.split("\n").map((line) => {
    if (!/\S/.test(line)) return line;
    const own = KEY.test(line);
    const hot = own || near > 0;
    near = own ? 3 : near - 1;
    let value = false;
    return line.replace(/\S+/g, (word) => {
      // `password: x`, `"password":"x"`, `DB_PASSWORD=x`: what follows the sign is the value, whatever it is.
      const [, name, rest] = /^(.*?[=:]["'`*]*)(.*)$/s.exec(word) || [, "", ""];
      const names = own && name && KEY.test(name);
      if (names && /[\p{L}\d]/u.test(rest)) return name + HIDDEN;
      const isValue = value && /[\p{L}\d]/u.test(word) && !/^\(/.test(word);
      value = !!names && !rest;
      if (isValue) return HIDDEN;
      if (hot) {
        const core = word.replace(/^["'`*|(<[{]+|["'`*|)>\]},.;:?]+$/g, "");
        if (FILE.test(core) || KNOWN.test(core.replace(/-/g, "")) || /^[\w-]+\/[\w-]+@v\d+$/.test(core)) return word;
        if (core.length > 5 && (mixed(core.replace(/^[A-Z]{1,5}-\d+$/, "")) || (/[!@#$%^&*+?~]/.test(core) && /[\p{L}\d]/u.test(core)))) return word.replace(core, HIDDEN);
        return word;
      }
      return word.replace(/[\p{L}\d!@#$%^&*+?~]{6,}/gu, (part) => (mixed(part) && !KNOWN.test(part) && !/^[a-z]+@v\d{1,3}$/i.test(part) ? HIDDEN : part));
    });
  }).join("\n");
}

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
  return cut(hide(out.join("\n\n").replace(/\r\n?/g, "\n").replace(/[^\P{C}\n\t]/gu, "").replace(/[\u00a0\u202f]/g, " ").replace(/\n[ \t\n]*\n/g, "\n\n")), TEXT_MAX) + "\n";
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

module.exports = { KEEP_DAYS, TEXT_MAX, renderReview, hide, saveReview, pruneReviews };
