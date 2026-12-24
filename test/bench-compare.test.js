"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { chance, compare, report } = require("../bench/consensus/compare.js");

const one = (id, run, caught, missed, more = {}) => ({ id, run, voice: "codex", model: "m", reasoningEffort: "high",
  verdict: missed.length && !caught.length ? "APPROVE" : "REQUEST_CHANGES", wallMs: 1000, tokens: { total: 100 }, score: { caught, missed, other: [] }, ...more });
const suite = (cases, runs, hit, more) => Array.from({ length: cases * runs }, (_, i) => {
  const c = i % cases, run = Math.floor(i / cases) + 1;
  return hit(c, run) ? one(`c${c}`, run, ["K1"], [], more) : one(`c${c}`, run, [], ["K1"], more);
});
const row = (result, name) => result.measures.find(m => m.name.startsWith(name));

test("the same results show no difference", () => {
  const list = suite(12, 3, c => c % 2);
  const result = compare(list, list);
  assert.equal(result.verdict, "NO CLEAR DIFFERENCE");
  assert.ok(result.measures.every(m => m.p === 1));
  assert.deepEqual(result.warnings, []);
});

test("a rule that misses more is worse, and the reverse is better", () => {
  const good = suite(12, 3, () => true), bad = suite(12, 3, c => c > 7);
  assert.equal(compare(good, bad).verdict, "WORSE");
  assert.equal(compare(bad, good).verdict, "BETTER");
  assert.deepEqual([row(compare(good, bad), "known").before, row(compare(good, bad), "approved").after], [1, 8 / 12]);
});

test("a few changed cases are not enough to call it", () => {
  assert.equal(compare(suite(12, 3, () => true), suite(12, 3, c => c > 2)).verdict, "NO CLEAR DIFFERENCE");
});

test("many bugs of one case count as one case", () => {
  const bugs = Array.from({ length: 20 }, (_, i) => `K${i}`);
  const result = compare([one("big", 1, bugs, [])], [one("big", 1, [], bugs)]);
  assert.equal(row(result, "known").verdict, "no clear difference");
  assert.equal(row(result, "known").p, 1);
});

test("false alarms on clean cases are counted apart from the bugs", () => {
  const clean = other => Array.from({ length: 8 }, (_, i) => one(`clean${i}`, 1, [], [], { verdict: "APPROVE", score: { caught: [], missed: [], other } }));
  const result = compare(clean([]), clean(["noise"]));
  assert.equal(result.verdict, "WORSE");
  assert.deepEqual([row(result, "clean").before, row(result, "clean").after, row(result, "known").cases], [0, 1, 0]);
});

test("whole reviews are read as well: missed, agreed with a bug, not reviewed and no answer", () => {
  const full = (id, bugs, agreed, more = {}) => ({ id, run: 1, voice: "codex", model: "m", reasoningEffort: "high", ended: "converged", bugs,
    agreedWithKnownBugs: agreed, forAPerson: [], reviewerMs: 10, tokens: { total: 5 }, log: [{ verdict: "APPROVE" }], ...more });
  const before = [full("a", { K1: 1, K2: 2 }, []), full("b", { K1: 1 }, []), full("c", {}, [], { ended: "error" })];
  const after = [full("a", { K1: "missed", K2: "not reviewed" }, ["K1"]), full("b", { K1: 3 }, []), full("c", {}, [], { log: [{ verdict: null }] })];
  const result = compare(before, after);
  assert.deepEqual([row(result, "known").before, row(result, "known").after], [1, 0.5]);
  assert.deepEqual([row(result, "approved").before, row(result, "approved").after], [0, 0.5]);
  assert.ok(result.warnings.some(w => w === "Runs without an answer: 1 before, 1 after."));
});

test("an approval that counts as a request for changes is not an approval", () => {
  const list = [one("a", 1, [], ["K1"], { countsAs: "REQUEST_CHANGES" })];
  assert.equal(row(compare(list, list), "approved").before, 0);
});

test("different reviewers, different cases and too few runs are named", () => {
  const { warnings } = compare([...suite(3, 1, () => true), one("old", 1, [], [])], suite(3, 1, () => true, { model: "other" }));
  assert.ok(warnings.some(w => w.includes("The model differs: m before, other after")));
  assert.ok(warnings.some(w => w.includes("one file only: old")));
  assert.ok(warnings.some(w => w.startsWith("Fewer than 3 runs")));
});

test("the chance is exact for few cases and close to it for many", () => {
  assert.equal(chance([1, 1, 1]), 0.25);
  assert.equal(chance([1, -1]), 1);
  assert.equal(chance([0, 0]), 1);
  assert.ok(chance(Array(20).fill(1)) < 0.001);
  assert.ok(chance(Array.from({ length: 20 }, (_, i) => (i % 2 ? 1 : -1))) > 0.9);
});

test("the report leads with the verdict and shows a dash for what was not measured", () => {
  const text = report(compare(suite(12, 3, () => true), suite(12, 3, c => c > 7)));
  assert.match(text, /^\*\*WORSE\*\*\n/);
  assert.match(text, /\| known bugs caught \| 100% \| 33% \| 12 \| under 1% \| worse \|/);
  assert.match(text, /\| clean cases with a blocker \| — \| — \| 0 \| 100% \| no clear difference \|/);
});
