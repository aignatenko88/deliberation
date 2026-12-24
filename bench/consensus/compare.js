"use strict";

const fs = require("node:fs");
const { parseArgs } = require("node:util");

const SURE = 0.05;
const EXACT = 16;
const DRAWS = 20000;
const SAME = ["voice", "model", "reasoningEffort"];

const mean = list => list.reduce((a, b) => a + b, 0) / list.length;
const sum = list => list.reduce((a, b) => a + b, 0);

/** One run of run.js or full.js in the same shape, or null when the reviewer gave no answer. */
function reading(r) {
  if (r.error || r.ended === "error") return null;
  if (r.log) {
    if (r.log.every(round => !round.verdict)) return null;
    const bugs = Object.entries(r.bugs).filter(([, round]) => round !== "not reviewed").map(([id, round]) => [id, round === "missed" ? 0 : 1]);
    return { bugs, passed: r.agreedWithKnownBugs.length ? 1 : 0, known: Object.keys(r.bugs).length, extra: r.forAPerson.length, ms: r.reviewerMs, tokens: r.tokens?.total };
  }
  const { caught, missed, other, unscored = [] } = r.score;
  const approved = (r.countsAs ?? r.verdict) === "APPROVE";
  return { bugs: [...caught.map(id => [id, 1]), ...missed.map(id => [id, 0])], passed: approved && missed.length ? 1 : 0,
    known: caught.length + missed.length + unscored.length, extra: other.length, ms: r.wallMs, tokens: r.tokens?.total };
}

function byCase(results) {
  const cases = new Map();
  let unanswered = 0;
  for (const r of results) {
    const read = reading(r);
    if (!read) { unanswered++; continue; }
    cases.set(r.id, [...(cases.get(r.id) ?? []), read]);
  }
  return { cases, unanswered };
}

/** Chance of a difference at least this large when before and after are really the same: each case's sign is a coin toss. */
function chance(differences) {
  const list = differences.filter(d => Math.abs(d) > 1e-9);
  if (!list.length) return 1;
  const seen = Math.abs(sum(list)) - 1e-9;
  let hits = 0;
  if (list.length <= EXACT) {
    const all = 2 ** list.length;
    for (let signs = 0; signs < all; signs++) if (Math.abs(sum(list.map((d, i) => (signs >> i) & 1 ? d : -d))) >= seen) hits++;
    return hits / all;
  }
  let seed = 1;
  const coin = () => { seed = (seed * 48271) % 2147483647; return seed & 64; };
  for (let i = 0; i < DRAWS; i++) if (Math.abs(sum(list.map(d => (coin() ? d : -d)))) >= seen) hits++;
  return (hits + 1) / (DRAWS + 1);
}

function catches(runs) {
  const bugs = new Map();
  for (const [id, hit] of runs.flatMap(r => r.bugs)) bugs.set(id, [...(bugs.get(id) ?? []), hit]);
  return new Map([...bugs].map(([id, hits]) => [id, mean(hits)]));
}

function measure(name, better, units) {
  const [before, after] = [0, 1].map(side => units.flatMap(u => u[side]));
  const p = chance(units.map(([b, a]) => sum(a) - sum(b)));
  const gain = (sum(after) - sum(before)) * better;
  const verdict = p >= SURE ? "no clear difference" : gain > 0 ? "better" : "worse";
  return { name, before: before.length ? mean(before) : null, after: after.length ? mean(after) : null, cases: units.length, p, verdict };
}

function compare(beforeResults, afterResults) {
  const [before, after] = [beforeResults, afterResults].map(byCase);
  const ids = [...before.cases.keys()].filter(id => after.cases.has(id));
  const pairs = ids.map(id => [before.cases.get(id), after.cases.get(id)]);
  const withBugs = pairs.filter(([b]) => b[0].known);
  const clean = pairs.filter(([b]) => !b[0].known);
  const found = withBugs.map(sides => {
    const [b, a] = sides.map(catches);
    const both = [...b.keys()].filter(id => a.has(id));
    return [both.map(id => b.get(id)), both.map(id => a.get(id))];
  }).filter(([b]) => b.length);
  const rate = key => sides => sides.map(runs => [mean(runs.map(r => r[key]))]);
  const measures = [
    measure("known bugs caught", 1, found),
    measure("approved or agreed with a known bug", -1, withBugs.map(rate("passed"))),
    measure("clean cases with a blocker", -1, clean.map(sides => sides.map(runs => [mean(runs.map(r => (r.extra ? 1 : 0)))]))),
  ];
  const verdicts = measures.map(m => m.verdict);
  const verdict = verdicts.includes("worse") ? "WORSE" : verdicts.includes("better") ? "BETTER" : "NO CLEAR DIFFERENCE";
  const cost = key => [0, 1].map(side => {
    const values = pairs.flatMap(p => p[side]).map(r => r[key]).filter(Number.isFinite);
    return values.length ? Math.round(mean(values)) : null;
  });
  const warnings = [];
  const only = [...new Set([...before.cases.keys(), ...after.cases.keys()])].filter(id => !ids.includes(id));
  if (only.length) warnings.push(`Left out, answered in one file only: ${only.join(", ")}.`);
  if (before.unanswered || after.unanswered) warnings.push(`Runs without an answer: ${before.unanswered} before, ${after.unanswered} after.`);
  for (const key of SAME) {
    const [b, a] = [beforeResults, afterResults].map(list => [...new Set(list.map(r => r[key]).filter(v => v != null))].sort().join(", "));
    if (b !== a) warnings.push(`The ${key} differs: ${b || "unknown"} before, ${a || "unknown"} after. The difference may come from that.`);
  }
  const counts = pairs.map(p => Math.min(p[0].length, p[1].length));
  if (counts.length && Math.min(...counts) < 3) warnings.push("Fewer than 3 runs per case: a reviewer answers differently each time, so repeat before you trust a small difference.");
  return { verdict, measures, tokens: cost("tokens"), ms: cost("ms"), warnings };
}

function report({ verdict, measures, tokens, ms, warnings }) {
  const share = v => (v === null ? "—" : Math.round(v * 100) + "%");
  const value = v => v ?? "—";
  return [
    `**${verdict}**`, "",
    "| Measure | Before | After | Cases | Chance it is luck | Result |", "| --- | ---: | ---: | ---: | ---: | --- |",
    ...measures.map(m => `| ${m.name} | ${share(m.before)} | ${share(m.after)} | ${m.cases} | ${m.p < 0.01 ? "under 1%" : share(m.p)} | ${m.verdict} |`),
    `| tokens per run | ${value(tokens[0])} | ${value(tokens[1])} | | | |`,
    `| time per run (ms) | ${value(ms[0])} | ${value(ms[1])} | | | |`,
    ...(warnings.length ? ["", ...warnings.map(w => "- " + w)] : []),
  ].join("\n");
}

if (require.main === module) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: { "fail-if-worse": { type: "boolean" } } });
    if (positionals.length !== 2) throw new Error();
    const [before, after] = positionals.map(files => files.split(",").flatMap(file => JSON.parse(fs.readFileSync(file, "utf8"))));
    const result = compare(before, after);
    if (!result.measures.some(m => m.cases)) throw new Error();
    console.log(report(result));
    if (values["fail-if-worse"] && result.verdict === "WORSE") process.exitCode = 1;
  } catch {
    console.error("Usage: node bench/consensus/compare.js before.json after.json [--fail-if-worse]. Each side is a result of run.js or full.js, or several joined by commas, with cases in common.");
    process.exitCode = 2;
  }
}

module.exports = { chance, compare, report };
