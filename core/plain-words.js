"use strict";

/**
 * core/plain-words.js - decides whether a short description of a review is made of plain English
 * words only. It lists what is allowed, because a list of what is forbidden always misses something.
 * It cannot know that a common lower-case word is the name of a product.
 */

const os = require("node:os");
const { execFileSync } = require("node:child_process");

const MIN = 20;
const MAX = 300;
const ALLOWED = /^[A-Za-z ,.;:'()-]+$/;
// Capital letters inside a sentence belong to a name, except in these.
const KNOWN = new Set(["I", "GPT", "Claude", "Gemini", "Grok", "API", "SQL", "CI", "UI", "JSON", "YAML", "HTTP", "DNS", "IAM", "VPN", "AWS", "PDF", "CSV", "HTML", "CSS", "PHP",
  "Terraform", "Terragrunt", "Kubernetes", "Helm", "Docker", "Python", "JavaScript", "TypeScript", "Java", "Kotlin", "Swift", "Go", "Rust", "Bash", "Git", "GitHub", "React", "English", "Ukrainian"]);

// A sentence begins with one of these, because a name at its start looks like any other word there.
const STARTS = new Set(("A An The This That These Those It Its There They Their We I He She You One Two Three Some Several Many Most All Each Both Every Another Other No Not None Nothing Only Also "
  + "In On At By For From With Without Within After Before During When While Where Why How What Which Who If Because Since Although But And So Then However Still Later First Second Third Next Finally Overall "
  + "Review Reviews Reviewer Reviewers Plan Plans Design Change Changes Code Finding Findings Question User Rounds Answers Decisions Rulings Small Large Long Short Old New Same Too Very").split(" "));

// People can be called so, and in small letters these are ordinary words.
const COMMON = new Set("to of is as be do go my up us me or am ok no will may mark max test main user root team info mail data long rich small brown black white green young grace grant chase frank price power major field stone baker cooper deploy release service system admin build support owner tester first second third north south summer winter light short stark sharp quick swift".split(" ").concat([...STARTS].map((w) => w.toLowerCase())));

/** @param {unknown} text @param {Set<string>} names  lower case @returns {string} what is wrong, or "" */
function notPlain(text, names) {
  if (typeof text !== "string" || text.length < MIN || text.length > MAX) return `use ${MIN} to ${MAX} characters`;
  if (!ALLOWED.test(text) || /(?:^|[^A-Za-z])'|'(?:[^A-Za-z]|$)|(?:^|\s)--?[A-Za-z]/.test(text)) return "use only English words and simple punctuation: no digits, quotes, code, paths or addresses";
  let start = true;
  for (const part of text.split(" ")) {
    const word = part.replace(/^\(+|[),.;:]+$/g, "").replace(/'s$/, "");
    for (const w of word.replace(/n't$/, "").split(/[-']/)) {
      if (/[.,;:()]/.test(w)) return "put a space after punctuation";
      if (w.length > 25) return "use ordinary words";
      const capital = /[A-Z]/.test(w);
      if (capital && !KNOWN.has(w) && !(start && STARTS.has(w))) return "leave out names of people, products and code, and begin a sentence with a common word such as The, A or It";
      if (names.has(w.toLowerCase()) && !KNOWN.has(w) && !(start && STARTS.has(w)) && (capital || !COMMON.has(w))) return `leave out names of people: "${w}" looks like one`;
      if (w) start = false;
    }
    if (/\.$/.test(part.replace(/\)+$/, ""))) start = true;
  }
  return "";
}

/** Names of the user and of everybody in the project's history, in lower case. @param {string} cwd @returns {Set<string>} */
function namesIn(cwd) {
  const git = (/** @type {string[]} */ ...args) => {
    try {
      return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 5000, maxBuffer: 16 << 20, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    } catch (err) {
      if (typeof (/** @type {any} */ (err).status) === "number") return "";
      throw err;
    }
  };
  const all = [os.userInfo().username, git("config", "--get-all", "user.name"), git("config", "--get-all", "user.email"),
    git("log", "--all", "-n", "20000", "--format=%an%n%ae%n%cn%n%ce%n%(trailers:key=Co-authored-by,valueonly)")].join("\n");
  const names = new Set();
  for (const line of all.split("\n")) {
    for (const who of /^(.*?)\s*<([^<>]*)>\s*$/.exec(line)?.slice(1) ?? [line]) {
      if (/\bbot\b|noreply@|semantic|renovate|^(?:github|gitlab)/i.test(who)) continue;
      for (const p of who.replace(/@.*/, "").toLowerCase().split(/[^\p{L}]+/u)) if (p.length > 1) names.add(p);
    }
  }
  return names;
}

/** Four of the user's own words in a row, or all of them when there are fewer. @param {string} text @param {string} words */
function repeats(text, words) {
  const list = (/** @type {string} */ s) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const said = list(words);
  const n = Math.min(4, said.length);
  const all = ` ${list(text).join(" ")} `;
  return n > 1 && said.some((_, i) => i + n <= said.length && all.includes(` ${said.slice(i, i + n).join(" ")} `));
}

module.exports = { notPlain, namesIn, repeats, MAX };
