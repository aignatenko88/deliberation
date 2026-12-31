"use strict";
// `deliberation-mcp stats [--json] [--last N]`: shows the numbers-only run records and the ratings. Reads only.

const path = require("node:path");
const paths = require("../../core/paths.js");
const { RATINGS, REASONS, readRecords } = require("../../core/run-record.js");

const USAGE = "usage: deliberation-mcp stats [--json] [--last N]";
const share = (/** @type {number} */ n, /** @type {number} */ of) => (of ? `${n} of ${of} (${Math.round((100 * n) / of)}%)` : "none");

/** @param {any[]} records @returns {string[]} */
function summary(records) {
  const sum = (/** @type {(r:any) => number} */ f) => records.reduce((n, r) => n + (Number(f(r)) || 0), 0);
  const of = (/** @type {string} */ ruling) => sum((r) => Object.values(r.findings?.byCategory || {}).reduce((/** @type {number} */ n, /** @type {any} */ c) => n + (c[ruling] || 0), 0));
  const found = ["accept", "dismiss", "defer", "condition", "open"].reduce((n, k) => n + of(k), 0);
  const blind = sum((r) => r.blind?.approve);
  const checked = sum((r) => (r.checks ? r.checks.ran + r.checks.read : 0));
  const checkable = sum((r) => (r.checks ? r.checks.ran + r.checks.read + r.checks.unchecked + r.checks.none : 0));
  return [
    `Agreed:                  ${share(records.filter((r) => r.result === "converged").length, records.length)}`,
    `Rounds in all:           ${sum((r) => r.rounds)}`,
    `Reviewer findings:       ${found}, accepted ${share(of("accept"), found)}`,
    `Rulings with a check:    ${share(checked, checkable)}`,
    `Claude approved first, then accepted a finding: ${share(sum((r) => r.blind?.approvedThenAccepted), blind)} rounds`,
    `Reviewer time:           ${Math.round(sum((r) => r.seconds?.reviewers) / 60)} min`,
  ];
}

/** The last rating of each of these runs, counted. @param {any[]} records @param {string} dir */
function ratings(records, dir) {
  const last = new Map(readRecords(path.join(dir, "ratings.jsonl")).filter((r) => r.run).map((r) => [r.run, r]));
  const given = records.flatMap((r) => last.get(r.run) ?? []);
  const count = (/** @type {string[]} */ list, /** @type {string} */ field) => list.map((w) => [w, given.filter((g) => g[field] === w).length]).filter(([, n]) => n).map(([w, n]) => `${n} ${w}`).join(", ");
  const why = count(REASONS, "reason");
  return (count(RATINGS, "rating") || "none") + (why ? ` (${why})` : "");
}

/** @param {string[]} argv @param {{file?:string, out?:(line:string) => void}} [deps] @returns {number} exit code */
function main(argv, deps = {}) {
  const out = deps.out || ((line) => console.log(line));
  const file = deps.file || paths.resolveStatsPath();
  let json = false;
  let last = 0;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json") json = true;
    else if (argv[i] === "--last" && /^[1-9]\d{0,5}$/.test(argv[i + 1] || "")) last = Number(argv[++i]);
    else { out(USAGE); return 2; }
  }
  const all = readRecords(file);
  const records = last ? all.slice(-last) : all;
  if (json) { for (const r of records) out(JSON.stringify(r)); return 0; }
  out(`Numbers-only records of finished consensus runs: ${records.length}`);
  out(`File: ${file}`);
  out("They stay on this machine. Deliberation sends them nowhere.");
  if (!records.length) return 0;
  out("");
  for (const line of summary(records)) out(line);
  out(`Your ratings:            ${ratings(records, path.dirname(file))}`);
  out("");
  out("The latest record, complete, with every field there is:");
  out(JSON.stringify(records.at(-1), null, 2));
  const latest = readRecords(path.join(path.dirname(file), "ratings.jsonl")).at(-1);
  if (latest) { out(""); out("The latest rating, complete:"); out(JSON.stringify(latest, null, 2)); }
  return 0;
}

module.exports = { main };
