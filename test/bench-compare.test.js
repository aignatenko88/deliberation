"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { chance, compare, report } = require("../bench/consensus/compare.js");
const { answers, keyOf, sheet } = require("../bench/consensus/judge.js");

const RUNS = [1, 2, 3];
const who = { voice: "codex", model: "m", reasoningEffort: "high" };
const range = n => Array.from({ length: n }, (_, i) => i);
/** A first round over `bugs` known bugs: `found` of them named, and `extra` other blockers. */
const first = (id, run, bugs, found, extra = 0, more = {}) => {
  const said = [...range(found).map(i => `bug K${i}`), ...range(extra).map(i => `other ${i} of ${id} ${run}`)];
  return { id, run, head: "h", base: "b", ...who, verdict: said.length ? "REQUEST_CHANGES" : "APPROVE", wallMs: 1000, tokens: { total: 100 },
    criticalIssues: said.map(description => ({ description })), score: { caught: range(found).map(i => `K${i}`), missed: range(bugs - found).map(i => `K${i + found}`), other: [] }, ...more };
};
/** A whole review of two stages with one bug each and a clean one. `path` gives per round: found, junk or approve. */
const whole = (id, run, path, more = {}) => {
  let stage = 1;
  const log = path.map((what, i) => {
    const round = { round: i + 1, stage, head: `h${stage}`, known: stage < 3 ? [`K${stage}`] : [], verdict: what === "approve" ? "APPROVE" : "REQUEST_CHANGES",
      blockers: what === "approve" ? [] : [{ id: `R${i + 1}-1`, description: what === "found" ? `bug K${stage}` : `junk ${id} ${run} ${i}`, bugs: what === "found" ? [`K${stage}`] : [] }] };
    if (what !== "approve" && stage < 3) stage++;
    return round;
  });
  const last = path[path.length - 1];
  return { id, run, commits: ["b", "h1", "h2", "h3"], ...who, maxRounds: 5, ended: last === "approve" ? "converged" : "stopped", settled: last === "approve" && log[log.length - 1].stage === 3,
    bugs: { K1: "missed", K2: "missed" }, reviewerMs: 10, tokens: { total: 5 }, log, ...more };
};
const suite = (n, make) => range(n).flatMap(c => RUNS.map(run => make(c, run)));
/** The key that a careful reader would give: "bug K2" is K2, anything else is no known bug. */
const judged = (...lists) => new Map(lists.flat().flatMap(r => (r.log ? r.log.flatMap(l => l.blockers.map(b => [l.head, b.description])) : r.criticalIssues.map(b => [r.head, b.description]))
  .map(([head, text]) => [keyOf(r.id, head, text), text.startsWith("bug ") ? [text.slice(4)] : []])));
const judge = (before, after) => compare(before, after, judged(before, after));
const row = (result, name) => result.measures.find(m => m.name === name);
const good = (c, run) => whole(`w${c}`, run, ["found", "found", "approve"]);

test("the same results show no difference and no warning", () => {
  const list = [...suite(12, (c, run) => first(`c${c}`, run, 2, c % 3)), ...suite(4, good)];
  const result = judge(list, list);
  assert.equal(result.verdict, "NO CLEAR DIFFERENCE");
  assert.ok(result.measures.every(m => m.p === 1));
  assert.deepEqual([result.warnings, result.draft], [[], false]);
});

test("a first round that misses more is worse, and the reverse is better", () => {
  const all = suite(12, (c, run) => first(`c${c}`, run, 2, 2, 1)), half = suite(12, (c, run) => first(`c${c}`, run, 2, c < 8 ? 1 : 2, 1));
  assert.equal(judge(all, half).verdict, "WORSE");
  assert.equal(judge(half, all).verdict, "BETTER");
});

test("whole reviews that start to approve bugs are worse, also when the first round got better", () => {
  const bad = suite(4, (c, run) => whole(`w${c}`, run, ["approve"]));
  assert.equal(judge(suite(4, good), bad).verdict, "WORSE");
  const before = [...suite(4, good), ...suite(12, (c, run) => first(`c${c}`, run, 2, 1))], after = [...bad, ...suite(12, (c, run) => first(`c${c}`, run, 2, 2))];
  const result = judge(before, after);
  assert.equal(result.verdict, "WORSE");
  assert.equal(row(result, "known bugs caught, first round").result, "better");
  assert.deepEqual([row(result, "whole reviews that approved code with a known bug").after, row(result, "known bugs caught, whole reviews").after], [1, 0]);
});

test("whole reviews that no longer reach agreement are worse although they catch every bug", () => {
  const result = judge(suite(4, good), suite(4, (c, run) => whole(`w${c}`, run, ["found", "found", "junk", "junk"])));
  assert.equal(result.verdict, "WORSE");
  assert.equal(row(result, "known bugs caught, whole reviews").result, "no clear difference");
  assert.equal(row(result, "whole reviews that ended in agreement on the clean code").after, 0);
});

test("a rule that never approves is worse, not better, through its noise", () => {
  const before = suite(13, (c, run) => first(`c${c}`, run, 1, c < 7 ? 0 : 1)), after = suite(13, (c, run) => first(`c${c}`, run, 1, c < 7 ? 0 : 1, 3));
  const clean = extra => suite(6, (c, run) => first(`clean${c}`, run, 0, 0, extra));
  assert.equal(judge([...before, ...clean(0)], [...after, ...clean(3)]).verdict, "WORSE");
  assert.equal(judge(before, after).verdict, "WORSE");
});

test("better needs that nothing else visibly fell", () => {
  const before = [...suite(12, (c, run) => first(`c${c}`, run, 2, 1)), ...suite(4, good)];
  const after = [...suite(12, (c, run) => first(`c${c}`, run, 2, 2)), ...suite(4, (c, run) => (run === 1 && c < 2 ? whole(`w${c}`, run, ["approve"]) : good(c, run)))];
  const result = judge(before, after);
  assert.equal(result.verdict, "MIXED");
  assert.equal(row(result, "whole reviews that approved code with a known bug").result, "looks worse");
});

test("the judge's answer counts, not the wording: the same findings in other words are no difference", () => {
  const list = suite(12, (c, run) => first(`c${c}`, run, 1, 1));
  const other = list.map(r => ({ ...r, criticalIssues: [{ description: "the same thing in other words" }], score: { caught: [], missed: ["K0"], other: [] } }));
  const key = new Map([...judged(list), ...other.map(r => [keyOf(r.id, r.head, "the same thing in other words"), ["K0"]])]);
  assert.equal(compare(list, other, key).verdict, "NO CLEAR DIFFERENCE");
  const draft = compare(list, other);
  assert.ok(draft.draft && draft.warnings.some(w => w.startsWith("24 blockers were matched by word patterns only")));
  assert.match(report(draft), /^\*\*DRAFT, not judged yet: /);
});

test("too many runs without an answer make the comparison incomplete", () => {
  const list = suite(6, (c, run) => first(`c${c}`, run, 1, 1));
  const failed = list.map((r, i) => (i % 5 ? r : { id: r.id, run: r.run, error: "No successful reviewer response." }));
  assert.equal(judge(list, failed.filter(r => !r.error).concat(failed.filter(r => r.error).map(r => ({ ...r, criticalIssues: [] })))).verdict, "INCOMPLETE");
  const cut = suite(4, (c, run) => { const r = good(c, run); r.log[2].failure = "timeout"; r.log[2].verdict = null; return { ...r, ended: "unresolved", settled: false }; });
  const result = judge(suite(4, good), cut);
  assert.equal(result.verdict, "INCOMPLETE");
  assert.ok(result.warnings.some(w => w.startsWith("Runs without a full answer: 0 of 12 before, 12 of 12 after")));
});

test("a case whose code changed is left out, and other differences between the results are named", () => {
  const before = suite(3, (c, run) => first(`c${c}`, run, 1, 1)), after = suite(3, (c, run) => first(`c${c}`, run, 1, 1, 0, c === 0 ? { head: "other" } : {})).map(r => ({ ...r, model: "n" }));
  const { warnings, measures } = judge([...before, first("old", 1, 1, 1)], after);
  assert.equal(measures[0].cases, 2);
  assert.ok(warnings.some(w => w.endsWith("changed between the two results: c0.")));
  assert.ok(warnings.some(w => w.endsWith("answered in one result only: old.")));
  assert.ok(warnings.some(w => w.startsWith("The model differs: m before, n after")));
  assert.ok(judge(suite(4, good), suite(4, good).map(r => ({ ...r, maxRounds: 3 }))).warnings.some(w => w.startsWith("The maxRounds differs: 5 before, 3 after")));
  assert.ok(judge(before.slice(0, 2), after.slice(0, 2).map(r => ({ ...r, head: "h", model: "m" }))).warnings.some(w => w.startsWith("Fewer than 3 runs")));
});

test("an approval that counts as a request for changes is not an approval", () => {
  const list = [first("a", 1, 1, 0, 0, { countsAs: "REQUEST_CHANGES" })];
  assert.equal(row(judge(list, list), "first rounds that approved with a known bug").before, 0);
});

test("the chance follows from mixing the runs of each case", () => {
  assert.equal(chance([[[1], [1]]]), 1);
  assert.ok(Math.abs(chance([[[0], [1]], [[0], [1]], [[0], [1]]]) - 0.25) < 0.02);
  assert.ok(Math.abs(chance([[[0, 0, 0], [1, 1, 1]]]) - 0.1) < 0.02);
  assert.ok(chance(Array(4).fill([[0, 0, 0], [1, 1, 1]])) < 0.001);
});

test("the sheet lists every different blocker once, says nothing about its side and refuses a wrong answer", () => {
  const cases = [{ id: "c0", title: "T", head: "h", known: [{ id: "K0", summary: "the total is wrong", patterns: ["bug K0"] }] }, { id: "clean", title: "C", head: "h", known: [] },
    { id: "w0", title: "W", stages: [1, 2, 3].map(n => ({ head: `h${n}`, known: n < 3 ? [{ id: `K${n}`, summary: "s", patterns: [`bug K${n}`] }] : [] })) }];
  const before = [first("c0", 1, 1, 1, 1), first("clean", 1, 0, 0, 2)], after = [first("c0", 2, 1, 1), whole("w0", 1, ["found", "junk", "junk", "approve"])];
  const { entries } = sheet([...before, ...after], cases);
  assert.deepEqual(entries.map(e => [e.case, e.blocker, e.guess, e.answer]).sort(), [["c0", "bug K0", ["K0"], null], ["c0", "other 0 of c0 1", [], null], ["w0", "bug K1", ["K1"], null], ["w0", "junk w0 1 1", [], null]]);
  assert.deepEqual(entries.map(e => e.key), entries.map(e => e.key).sort());
  assert.ok(entries.every(e => Object.keys(e).join() === "key,case,title,head,blocker,known,guess,answer"));
  assert.equal(answers({ entries }).size, 0);
  assert.deepEqual([...answers({ entries: [{ ...entries[0], answer: [] }] }).values()], [[]]);
  assert.throws(() => answers({ entries: [{ ...entries[0], answer: ["K9"] }] }), /needs an answer with some of/);
  assert.throws(() => sheet([first("gone", 1, 1, 1)], cases), /No case gone/);
});
