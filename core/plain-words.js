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

/** @param {unknown} text @param {Set<string>} names  lower case @returns {string} what is wrong, or "" */
function notPlain(text, names) {
  if (typeof text !== "string" || text.length < MIN || text.length > MAX) return `use ${MIN} to ${MAX} characters`;
  if (!ALLOWED.test(text) || /(?:^|[^A-Za-z])'|'(?:[^A-Za-z]|$)/.test(text)) return "use only English words and simple punctuation: no digits, quotes, code, paths or addresses";
  let start = true;
  for (const part of text.split(" ")) {
    const word = part.replace(/^\(+|[),.;:]+$/g, "").replace(/'s$/, "");
    for (const w of word.split("-")) {
      if (/[.,;:()]/.test(w)) return "put a space after punctuation";
      if (w.length > 25) return "use ordinary words";
      const capital = /[A-Z]/.test(w);
      if (capital && !KNOWN.has(w) && !(start && /^[A-Z][a-z]*$/.test(w))) return "leave out names of people, products and code";
      // A login stands in small letters. A first name such as "will" is also a word, so it counts only with a capital.
      if (names.has(w.toLowerCase()) && (capital || w.length > 7) && !KNOWN.has(w)) return "leave out names of people";
      if (w) start = false;
    }
    if (/[.:;]$/.test(part.replace(/\)+$/, ""))) start = true;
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
    if (/\bbot\b|noreply/i.test(line)) continue;
    for (const p of line.replace(/@\S*/g, "").toLowerCase().split(/[^\p{L}\p{N}]+/u)) if (p.length > 2) names.add(p);
  }
  return names;
}

module.exports = { notPlain, namesIn, MAX };
