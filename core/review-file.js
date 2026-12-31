"use strict";

/**
 * core/review-file.js - one review as a readable file on this computer: the question, the findings and
 * Claude's decisions. Made only while a company's plugin collects ratings and the user rated the review fine
 * or bad. The user can open it before saying yes. Never in it: the plan, attached files, a whole answer in
 * free text. Passwords stand mostly in plans, and no program can make a plan safe.
 *
 * As a second net, words that look like passwords are hidden: those that mix letters with digits or signs, and
 * near a word like "password" the values. That is best effort. The user's yes remains the protection.
 */

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

const KEEP_DAYS = 90;
const TEXT_MAX = 200000;
const NAME = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.md(?:\.\d+\.tmp)?$/;
const HIDDEN = "[hidden]";
const WORD = "password|passwd|passphrase|pwd|_pass|dbpass|secret|token(?!s)|api[ _-]?key|access[ _-]?key|private[ _-]?key|credential";
const KEY = new RegExp(`${WORD}|(?:^|[^a-z])pass(?![a-z])|\\blogin\\b|парол`, "i");
// Forms that are hidden as a whole, wherever they stand.
/** @type {[RegExp, string][]} */
const FORMS = [
  [/-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----(?:(?:(?!-----BEGIN)[\s\S]){0,10000}?-----END [A-Z ]{0,30}PRIVATE KEY-----|(?:\n[ \t]*[\w+/=]{12,}[ \t]*(?=\n|$))*)/g, HIDDEN],
  [new RegExp(`((?:${WORD})[\\w.-]{0,40}["'\`\\]]{0,2}\\s{0,3}(?:=>|:=|==?|:)\\s{0,3})(["'\`])[^"'\`\\n]{1,200}\\2`, "gi"), `$1$2${HIDDEN}$2`],
  [/:\/\/[^\s:@/]{0,64}:[^\s@/]{1,200}@/g, `://${HIDDEN}@`], [/\bhttps:\/\/hooks\.slack\.com\/\S+/g, HIDDEN],
  [/\b(Bearer|Basic) [\w.~+/=-]{8,}/g, `$1 ${HIDDEN}`], [/(\s(?:-u|--user)[ =]["']?)[^\s:"']{1,64}:[^\s"']+/g, `$1${HIDDEN}`], [/(\bmysql\w{0,10} [^\n]{0,120}? -p)[^\s]+/g, `$1${HIDDEN}`],
  [/\b(?=[A-Z\d-]{0,60}[A-Z])(?=[A-Z\d-]{0,60}\d)(?:[A-Z\d]{4,6}-){2,8}[A-Z\d]{4,6}\b/g, HIDDEN],
];
// Names of formats and services that mix letters and digits.
const KNOWN = /^(?:sha(?:1|224|256|384|512)|md5|base(?:32|64)|utf(?:8|16)|oauth2?|http[23s]?|ipv[46]|ec2|x509|k8s|i18n|rfc\d{3,5}|cwe\d*|ed25519|aes(?:128|256)|node\d\d|python3|\d+(?:ms|sec|min|px|[kmgt]i?b?))$/i;
const FILE = /^[\w./@-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|kts?|rb|php|c|h|cpp|cs|swift|sh|ya?ml|json|toml|tf|hcl|md|txt|sql|html?|s?css|lock|xml|vue)(?::\d+(?:[-–:]\d+)?)?$|^(?:[\w./-]+\/)?(?:Dockerfile|Makefile)(?::\d+)?$/i;
const ASSIGNED = new RegExp(`^(.*(?:${WORD}|pass)[\\w.-]*["'\`*\\]]*[=:]+["'\`*]*)(.*)$`, "is");
const mixed = (/** @type {string} */ s) => /\p{L}/u.test(s) && /\d/.test(s);

/** Words that look like passwords replaced. @param {string} text */
function hide(text) {
  for (const [re, to] of FORMS) text = text.replace(re, to);
  let near = 0;
  return text.split("\n").map((line) => {
    if (!/\S/.test(line)) return line;
    const own = KEY.test(line);
    const hot = own || near > 0;
    near = own ? 3 : near - 1;
    let value = false, after = false;
    return line.replace(/\S+/g, (word) => {
      const core = word.replace(/^["'`*|(<[{]+|["'`*|)>\]},.;:?]+$/g, "");
      if (word.includes(HIDDEN)) return word;
      if (FILE.test(core)) { value = false; return word; }
      // `password: x`, `"password":"x"`, `password = x`: what follows the sign is the value, whatever it is.
      const [, name, rest] = (own && word.length < 2000 && ASSIGNED.exec(word)) || [, "", ""];
      if (name && /[\p{L}\d]/u.test(rest)) return name + HIDDEN;
      const isValue = value && /[\p{L}\d]/u.test(word) && !word.startsWith("(");
      value = (!!name && !rest) || (after && /^(?:=|:|:=|=>)$/.test(word));
      after = KEY.test(core);
      if (isValue) return HIDDEN;
      if (core.length < 6) return word;
      if (hot) {
        if (KNOWN.test(core.replace(/-/g, "")) || /^[\w-]+\/[\w-]+@v\d+$/.test(core)) return word;
        return mixed(core.replace(/^[A-Z]{1,5}-\d+$/, "")) || (/[!@#$%^&*+?~]/.test(core) && /[\p{L}\d]/u.test(core)) ? word.replace(core, HIDDEN) : word;
      }
      if (((mixed(core) && /[!$%^&~]/.test(core)) || /\p{L}[!$%^~]\p{L}/u.test(core)) && !/[[\](){}<>=/\\]/.test(core)) return word.replace(core, HIDDEN);
      return word.replace(/[\p{L}\d!@#$%^&*+?~]{6,}/gu, (part) => (mixed(part) && !KNOWN.test(part) && !/^[a-z]+@v\d{1,3}$/i.test(part) ? HIDDEN : part));
    });
  }).join("\n");
}

const cut = (/** @type {unknown} */ s, /** @type {number} */ max) => { const t = typeof s === "string" ? s.trim() : ""; return t.length > max ? `${t.slice(0, max)}\n[cut after ${max} characters]` : t; };
const list = (/** @type {unknown[]} */ items) => items.map((i) => `- ${String(i).replace(/\s*\n\s*/g, " ")}`).join("\n");

/** @param {any} state  the finished loop state @param {{version:string, week:string}} at @returns {string} */
function renderReview(state, at) {
  const frame = state.frame || {};
  const now = (state.results || []).length ? [{ round: state.round, results: state.results }] : [];
  const rounds = [...(state.history || []).filter((/** @type {any} */ h) => !now.length || h.round !== state.round), ...now];
  const out = [`# Review, ${at.week}, Deliberation ${at.version}`, `Result: ${state.status}${state.stopReason ? ` (${state.stopReason})` : ""}, rounds: ${rounds.length}`,
    `Question: ${cut(frame.decision, 2000)}`, `What blocks: ${cut(frame.bar, 2000)}`];
  for (const r of rounds) {
    out.push(`## Round ${r.round}`);
    for (const v of r.results || []) {
      out.push(`### ${v.source}: ${v.isError ? `failed (${v.errorKind || "error"})` : v.verdict || "no verdict"}`);
      // Free text can repeat the plan, and nobody can tell its findings from it.
      if (!v.isError && !v.structured) { out.push("(answered in free text, which is not included)"); continue; }
      const issues = (v.criticalIssues || []).map((/** @type {any} */ i) => `[${i.category}] ${cut(i.description, 4000)}`);
      if (issues.length) out.push(list(issues));
    }
  }
  const ruled = (state.ledger || []).map((/** @type {any} */ e) => `${e.id} ${e.fromPeer ? "reviewer" : "Claude"} [${e.category}]: ${e.fromPeer ? "" : `${cut(e.description, 4000)}: `}${e.action || "open"}${e.reason ? `, because ${cut(e.reason, 2000)}` : ""}`);
  out.push("## Decisions", ruled.length ? list(ruled) : "(none)");
  // Without invisible characters, so that everybody sees what is there.
  const plain = out.join("\n\n").replace(/\r\n?/g, "\n").replace(/[^\P{C}\n\t]/gu, "").replace(/[\u00a0\u202f]/g, " ").replace(/\n[ \t\n]*\n/g, "\n\n");
  return cut(hide(plain), TEXT_MAX) + "\n";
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
