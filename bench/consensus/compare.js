"use strict";

const fs = require("node:fs");
const { parseArgs } = require("node:util");
const { answered } = require("./full.js");
const { answers, keyOf } = require("./judge.js");
const { score } = require("./score.js");
const known = new Map(require("./cases.json").map(c => [c.id, c]));

const SURE = 0.025;
const DRAWS = 5000;
const NOTICEABLE = 0.1;
const LOST = 0.1;
const SAME = ["voice", "model", "reasoningEffort", "maxRounds"];

const sum = list => list.reduce((a, b) => a + b, 0);
const mean = list => sum(list) / list.length;
const once = list => [...new Set(list)];

/** What one run says, with the judged matches where there are any. `matches` returns the bugs that a blocker describes. */
function reading(r, matches) {
  if (r.log) {
    const all = Object.keys(r.bugs);
    const rounds = r.log.map(round => ({ ...round, found: round.blockers.map(b => matches(r.id, round.head, b.description, b.bugs, round.known.length)) }));
    const found = once(rounds.flatMap(round => round.found.flat()));
    const passed = rounds.some(round => round.known.length && round.verdict === "APPROVE" && !round.countsAs && !round.failure && !round.found.flat().length);
    return { whole: true, bugs: all.length, caught: all.length ? found.length / all.length : null, passed: passed ? 1 : 0, settled: r.settled ? 1 : 0,
      extra: sum(rounds.map(round => round.found.filter(ids => !ids.length).length)), ms: r.reviewerMs, tokens: r.tokens?.total };
  }
  const ids = [...r.score.caught, ...r.score.missed, ...(r.score.unscored ?? [])];
  const each = r.criticalIssues.map(({ description }) => matches(r.id, r.head, description, null, ids.length));
  const found = once(each.flat());
  const approved = r.verdict === "APPROVE" && !r.countsAs;
  return { whole: false, bugs: ids.length, caught: ids.length ? found.length / ids.length : null, passed: approved && found.length < ids.length ? 1 : 0,
    extra: each.filter(list => !list.length).length, ms: r.wallMs, tokens: r.tokens?.total };
}

function matcher(judged) {
  const open = new Set();
  const matches = (id, head, text, guess, bugs) => {
    if (!bugs) return [];
    const key = keyOf(id, head, text);
    if (judged.has(key)) return judged.get(key);
    open.add(key);
    return guess ?? (known.has(id) ? score(known.get(id), [{ description: text }]).caught : []);
  };
  return { matches, open };
}

const commitsOf = r => (r.commits ?? [r.base, r.head]).join(" ");

function group(results, matches) {
  const cases = new Map();
  let unanswered = 0;
  for (const r of results) {
    if (r.error || (r.log && !answered(r))) { unanswered++; continue; }
    const entry = cases.get(r.id) ?? { commits: commitsOf(r), runs: [] };
    entry.runs.push(reading(r, matches));
    cases.set(r.id, entry);
  }
  return { cases, unanswered, total: results.length };
}

/** Chance of a difference at least this large if the change did nothing: within each case, any run could have been on either side. */
function chance(pairs) {
  const stat = list => Math.abs(sum(list.map(([b, a]) => mean(a) - mean(b))));
  const seen = stat(pairs) - 1e-9;
  if (seen <= 0) return 1;
  let seed = 1;
  const pick = n => { seed = (seed * 48271) % 2147483647; return seed % n; };
  let hits = 0;
  for (let i = 0; i < DRAWS; i++) {
    const mixed = pairs.map(([b, a]) => {
      const all = [...b, ...a];
      for (let j = all.length - 1; j > 0; j--) { const k = pick(j + 1); [all[j], all[k]] = [all[k], all[j]]; }
      return [all.slice(0, b.length), all.slice(b.length)];
    });
    if (stat(mixed) >= seen) hits++;
  }
  return (hits + 1) / (DRAWS + 1);
}

function measure({ name, better, key, only, unit = "share" }, pairs) {
  const used = pairs.filter(sides => sides.every(runs => runs.every(only))).map(sides => sides.map(runs => runs.map(r => r[key])));
  if (!used.length) return null;
  const [before, after] = [0, 1].map(side => mean(used.map(p => mean(p[side]))));
  const p = chance(used);
  const gain = (after - before) * better;
  const back = unit === "share" ? -gain >= NOTICEABLE - 1e-9 : -gain >= Math.max(0.5, before / 4);
  return { name, unit, before, after, cases: used.length, p, result: p < SURE ? (gain > 0 ? "better" : "worse") : back ? "looks worse" : "no clear difference" };
}

const MEASURES = [
  { name: "whole reviews that approved code with a known bug", better: -1, key: "passed", only: r => r.whole && r.bugs },
  { name: "whole reviews that ended in agreement on the clean code", better: 1, key: "settled", only: r => r.whole },
  { name: "known bugs caught, whole reviews", better: 1, key: "caught", only: r => r.whole && r.bugs },
  { name: "known bugs caught, first round", better: 1, key: "caught", only: r => !r.whole && r.bugs },
  { name: "first rounds that approved with a known bug", better: -1, key: "passed", only: r => !r.whole && r.bugs },
  { name: "clean changes with a blocker", better: -1, key: "noisy", only: r => !r.whole && !r.bugs },
  { name: "other blockers per run", better: -1, key: "extra", only: () => true, unit: "count" },
];

function compare(beforeResults, afterResults, judged = new Map()) {
  const { matches, open } = matcher(judged);
  const [before, after] = [beforeResults, afterResults].map(list => group(list, matches));
  const shared = [...before.cases.keys()].filter(id => after.cases.has(id));
  const changed = shared.filter(id => before.cases.get(id).commits !== after.cases.get(id).commits);
  const ids = shared.filter(id => !changed.includes(id));
  const pairs = ids.map(id => [before, after].map(side => side.cases.get(id).runs.map(r => ({ ...r, noisy: r.extra ? 1 : 0 }))));
  const measures = MEASURES.map(m => measure(m, pairs)).filter(Boolean);
  const has = result => measures.some(m => m.result === result);
  const lost = [before, after].some(side => side.unanswered > side.total * LOST);
  const verdict = lost ? "INCOMPLETE" : has("worse") ? "WORSE" : has("better") ? (has("looks worse") ? "MIXED" : "BETTER") : "NO CLEAR DIFFERENCE";
  const warnings = [];
  if (open.size) warnings.push(`${open.size} blockers were matched by word patterns only. Judge them first (judge.js), or a change of wording can look like a change of quality.`);
  if (before.unanswered || after.unanswered) warnings.push(`Runs without a full answer: ${before.unanswered} of ${before.total} before, ${after.unanswered} of ${after.total} after. Repeat them.`);
  if (changed.length) warnings.push(`Left out, the case itself changed between the two results: ${changed.join(", ")}.`);
  const only = once([...before.cases.keys(), ...after.cases.keys()]).filter(id => !shared.includes(id));
  if (only.length) warnings.push(`Left out, answered in one result only: ${only.join(", ")}.`);
  for (const key of SAME) {
    const [b, a] = [beforeResults, afterResults].map(list => once(list.map(r => r[key]).filter(v => v != null)).sort().join(", "));
    if (b !== a) warnings.push(`The ${key} differs: ${b || "unknown"} before, ${a || "unknown"} after. The difference may come from that.`);
  }
  if (pairs.some(sides => sides.some(runs => runs.length < 3))) warnings.push("Fewer than 3 runs of a case: a reviewer answers differently each time, so repeat before you trust the result.");
  const cost = key => [0, 1].map(side => {
    const values = pairs.flatMap(p => p[side]).map(r => r[key]).filter(Number.isFinite);
    return values.length ? Math.round(mean(values)) : null;
  });
  return { verdict, draft: open.size > 0, measures, tokens: cost("tokens"), ms: cost("ms"), warnings };
}

function report({ verdict, draft, measures, tokens, ms, warnings }) {
  const show = (v, unit) => (unit === "share" ? Math.round(v * 100) + "%" : v.toFixed(1));
  const value = v => v ?? "—";
  return [
    `**${draft ? `DRAFT, not judged yet: ${verdict}` : verdict}**`, "",
    "| Measure | Before | After | Cases | Chance it is luck | Result |", "| --- | ---: | ---: | ---: | ---: | --- |",
    ...measures.map(m => `| ${m.name} | ${show(m.before, m.unit)} | ${show(m.after, m.unit)} | ${m.cases} | ${m.p < 0.01 ? "under 1%" : show(m.p, "share")} | ${m.result} |`),
    `| tokens per run | ${value(tokens[0])} | ${value(tokens[1])} | | | |`,
    `| time per run (ms) | ${value(ms[0])} | ${value(ms[1])} | | | |`,
    ...(warnings.length ? ["", ...warnings.map(w => "- " + w)] : []),
  ].join("\n");
}

if (require.main === module) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: { judged: { type: "string" }, "fail-if-worse": { type: "boolean" } } });
    if (positionals.length !== 2) throw new Error("Usage: node bench/consensus/compare.js before.json after.json [--judged sheet.json] [--fail-if-worse]. Each side is a result of run.js or full.js, or several joined by commas.");
    const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
    const [before, after] = positionals.map(files => files.split(",").flatMap(read));
    const result = compare(before, after, values.judged ? answers(read(values.judged)) : undefined);
    if (!result.measures.length) throw new Error("The two results have no case in common.");
    console.log(report(result));
    if (values["fail-if-worse"] && !["BETTER", "NO CLEAR DIFFERENCE"].includes(result.verdict)) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}

module.exports = { chance, compare, report };
