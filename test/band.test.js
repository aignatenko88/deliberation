"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildServer } = require("../server/mcp/index.js");

const load = async () => ({ ...(await import("../hooks/review.js")), ...(await import("../hooks/words.js")), ...(await import("../hooks/banners.js")) });
const text = (/** @type {any[]} */ rows) => rows.map((r) => [r.sign ?? "│", r.parts.map((/** @type {any} */ p) => p.text).join(""), r.right].filter(Boolean).join(" | "));

/** A review through the real server, with the band listening as the mod does. */
async function run(/** @type {import("node:test").TestContext} */ t, /** @type {any[]} */ answers, { maxRounds = 3 } = {}) {
  const { begin, finish, replyOf, rowsOf } = await load();
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "band-")));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const seen = /** @type {string[][]} */ ([]);
  let review = /** @type {any} */ (null), now = 1_000_000, n = 0, sessionId = "";
  const codex = { name: "codex", structuredReplies: true, capabilities: { canImplement: false, fileUpload: false, multiTurn: false, walksFilesystem: true }, async health() { return { ok: true }; },
    async ask() { const a = answers[Math.min(n++, answers.length - 1)]; now += 84_000; seen.push(text(rowsOf(review, now))); return a === null ? { provider: "codex", model: "m", isError: true, errorKind: "timeout", message: "no answer", ms: 1 } : { provider: "codex", model: "m", isError: false, ms: 1, text: JSON.stringify(a) }; } };
  const srv = buildServer({ providers: [codex], getConfig: () => ({ providers: {}, openrouter: { maxFanout: 3, models: [] }, consensus: { maxRounds } }) });
  const step = async (/** @type {any} */ args) => {
    const call = { ...args, ...(sessionId ? { sessionId } : {}) };
    review = begin(review, call, now);
    const { result } = /** @type {any} */ (await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "consensus-step", arguments: call } }));
    const reply = replyOf(result);
    review = finish(review, call, reply, now);
    if (args.action === "init") sessionId = reply.sessionId;
    seen.push(text(rowsOf(review, now)));
    return reply;
  };
  return { step, seen, cwd, get review() { return review; }, rows: (/** @type {number} */ later, /** @type {boolean} */ narrow = false) => text(rowsOf(review, now + later, narrow)) };
}
const no = { verdict: "REQUEST_CHANGES", blockers: ["one", "two", "three"].map((x) => ({ category: "ops", text: `${x} is missing. Input: a. Result: b. Expected: c.`, condition: false })), notes: [], needs: [] };
const yes = { verdict: "APPROVE", blockers: [], notes: [], needs: [] };
const rule = (/** @type {any} */ reply, /** @type {string[]} */ actions) => reply.opinions[0].criticalIssues.map((/** @type {any} */ x, /** @type {number} */ i) => ({ id: x.id, source: "codex", category: x.category, description: x.description, action: actions[i], reason: "checked" }));

test("BAND1: the band follows a real review from the first verdict to the agreement", async (t) => {
  const r = await run(t, [no, yes]);
  await r.step({ action: "init", prompt: "plan", decision: "Safe?", bar: "harm", cwd: r.cwd });
  assert.deepEqual(r.seen.at(-1), ["running | Claude is writing its verdict | Round 1", "│ | Before seeing GPT's verdict", "notStarted | Next · GPT reviews the plan"]);
  await r.step({ action: "record_blind", blindVerdict: "VERDICT: APPROVE" });
  const first = await r.step({ action: "dispatch_peers", cwd: r.cwd });
  assert.match(r.seen.at(-2)?.join("\n") ?? "", /^running \| GPT is reading the plan \| Round 1\n│ \| 1:24 elapsed.*\ndone \| Claude recorded its own verdict$/);
  assert.deepEqual(r.seen.at(-1), ["running | Claude is checking findings | Round 1", "│ | 3 problems to check", "done | GPT answered"]);
  await r.step({ action: "submit_adjudication", verdict: "REQUEST_CHANGES", decisions: rule(first, ["accept", "accept", "dismiss"]) });
  assert.deepEqual(r.seen.at(-1), ["running | Claude is making fixes | Round 1", "│ | 2 problems to fix", "notStarted | Next · GPT reviews the fixes in round 2"]);
  await r.step({ action: "submit_revision", revisedPlan: "plan 2", diffSummary: "x", answers: first.opinions[0].criticalIssues.slice(0, 2).map((/** @type {any} */ x) => ({ id: x.id, change: "done" })) });
  assert.deepEqual(r.seen.at(-1), ["running | Claude is writing its verdict | Round 2", "│ | Before seeing GPT's verdict", "done | Round 1 · 3 found, 2 fixed, 1 rejected"]);
  await r.step({ action: "record_blind", blindVerdict: "VERDICT: APPROVE" });
  await r.step({ action: "dispatch_peers", cwd: r.cwd });
  assert.match(r.seen.at(-2)?.[0] ?? "", /^running \| GPT is reading the fixes \| Round 2$/);
  if (!r.review.end) await r.step({ action: "submit_adjudication", verdict: "APPROVE", decisions: [] });
  assert.deepEqual(r.seen.at(-1), ["done | Agreed"]);
  assert.deepEqual([r.rows(29 * 60_000), r.rows(31 * 60_000)], [["done | Agreed"], []], "a result does not stay all day");
});

test("BAND2: open points are the person's turn, and the band folds when they have chosen", async (t) => {
  const { answered, rowsOf } = await load();
  const r = await run(t, [no], { maxRounds: 1 });
  await r.step({ action: "init", prompt: "plan", decision: "Safe?", bar: "harm", cwd: r.cwd });
  await r.step({ action: "record_blind", blindVerdict: "VERDICT: APPROVE" });
  const reply = await r.step({ action: "dispatch_peers", cwd: r.cwd });
  if (!r.review.end) await r.step({ action: "submit_adjudication", verdict: "REQUEST_CHANGES", decisions: rule(reply, ["accept", "accept", "accept"]) });
  assert.deepEqual(r.seen.at(-1), ["yourTurn | Your turn · Choose in the chat", "unclear | 3 points still open"]);
  assert.deepEqual(text(rowsOf(answered(r.review), r.review.since)), ["unclear | Not agreed · 3 points open"]);
});

test("BAND3: errors, strange replies and calls that were broken off change nothing for the worse", async () => {
  const { begin, finish, brokenOff, answered, replyOf, rowsOf } = await load();
  const init = { action: "init" }, ok = { status: "await_blind", estimate: { voices: [{ source: "codex:sol" }, { source: "gemini" }], roundMs: { low: 38_000, high: 294_000 } } };
  assert.equal(finish(null, init, { error: "voices-unavailable" }, 1), null);
  for (const strange of [null, undefined, {}, { status: "new-status" }, { progress: 5 }, { status: "await_adjudication", progress: { rulings: "x" } }]) assert.doesNotThrow(() => rowsOf(finish(finish(null, init, ok, 1), { action: "dispatch_peers" }, strange, 2), 3));
  const reading = begin(finish(null, init, ok, 1), { action: "dispatch_peers" }, 5000);
  assert.deepEqual(text(rowsOf(reading, 5000 + 3_723_000)).slice(0, 2), ["running | GPT and Gemini are reading the plan | Round 1", "│ | 1:02:03 elapsed · Usually 1–5 min"]);
  assert.deepEqual(text(rowsOf(brokenOff(reading, 9), 10)), ["failed | The review was broken off"]);
  assert.equal(finish(reading, { action: "dispatch_peers" }, { error: "dispatch-in-flight" }, 9).step, "checking");
  for (const nothing of [null, undefined, "", "text", {}, { content: [] }, { content: [{ type: "text", text: "{cut" }] }]) assert.equal(replyOf(nothing), null);
  assert.deepEqual(replyOf([{ type: "text", text: "{\"a\":1}" }]), { a: 1 });
  const long = JSON.stringify({ status: "unresolved", say: "**⚑! 2 points are \"still\" open.**", progress: { round: 1, openProblems: 2, outcome: "yourTurn" }, finalReport: "x".repeat(99) }).slice(0, 200);
  assert.deepEqual(text(rowsOf(finish(reading, { action: "submit_adjudication" }, replyOf(long), 9), 10)), ["yourTurn | Your turn · Choose in the chat", "unclear | 2 points still open"]);
  assert.equal(begin(null, { action: "dispatch_peers" }, 1), null);
  assert.equal(answered(null), null);
  const none = finish(reading, { action: "dispatch_peers" }, { status: "unresolved", progress: { outcome: "failed", stopReason: "all-providers-circuit-broken", reviewer: "GPT", openProblems: 0 } }, 9);
  assert.deepEqual(text(rowsOf(none, 10)), ["failed | No answer from GPT"]);
  const agreed = finish(reading, { action: "submit_adjudication" }, { status: "converged", progress: { rulings: { conditions: 1 } } }, 9);
  assert.deepEqual(text(rowsOf(agreed, 10)), ["done | Agreed · 1 condition"]);
});

test("BAND4: no line is too long, also at 40 columns, and a name from outside is shortened and harmless", async () => {
  const { begin, finish, rowsOf } = await load();
  let review = finish(null, { action: "init" }, { status: "await_blind" }, 1);
  review = finish(review, { action: "submit_adjudication" }, { status: "await_revision", round: 4, progress: { round: 4, reviewer: "GPT and Gemini", roundMs: { low: 60_000, high: 600_000 }, rulings: { raised: 14, accepted: 11, dismissed: 3 } } }, 1);
  review = finish(review, { action: "submit_revision" }, { status: "await_blind", round: 5, progress: {} }, 1);
  for (const step of [review, begin(review, { action: "dispatch_peers" }, 1)]) for (const [narrow, max] of /** @type {[boolean, number][]} */ ([[false, 60], [true, 44]])) for (const row of rowsOf(step, 700_000, narrow)) {
    const line = row.parts.map((/** @type {any} */ p) => p.text).join("");
    assert.ok(line.length + 2 + (row.right ? row.right.length + 1 : 0) <= max, `${narrow} ${line}`);
  }
  const odd = finish(review, { action: "record_blind" }, { status: "await_peers", progress: { reviewer: "<b>`x`\n" + "y".repeat(90) } }, 1);
  assert.doesNotMatch(odd.reviewer, /[<>`\n]/);
  assert.ok(odd.reviewer.length <= 24);
});

test("BAND5: every state has its own banner, with a sign beside the colour", async () => {
  const { banner } = await load();
  const all = ["done", "running", "yourTurn", "failed", "unclear", "notStarted"].map(banner);
  assert.equal(new Set(all).size, 6);
  for (const svg of all) { assert.match(svg, /^<svg xmlns='http:\/\/www\.w3\.org\/2000\/svg' viewBox='0 0 36 36'>.*<\/svg>$/s); assert.doesNotMatch(svg, /script|href|undefined/); }
});

test("BAND6: Claude is told once when its last answer does not say how the review ended", async (t) => {
  const { untold, told } = await load();
  const r = await run(t, [yes]);
  await r.step({ action: "init", prompt: "plan", decision: "Safe?", bar: "harm", cwd: r.cwd });
  assert.equal(untold(r.review, "still working"), null, "a run that goes on needs nothing");
  await r.step({ action: "record_blind", blindVerdict: "VERDICT: APPROVE" });
  const reply = await r.step({ action: "dispatch_peers", cwd: r.cwd });
  const last = r.review.end ? reply : await r.step({ action: "submit_adjudication", verdict: "APPROVE", decisions: [] });
  assert.match(last.say, /^\*\*⚐✓ GPT and I agree\.\*\*/);
  assert.equal(last.progress.outcome, "agreed");
  assert.ok(String(untold(r.review, "Done.")).endsWith(last.say));
  assert.equal(untold(r.review, "Text.\n\n" + last.say), null);
  assert.equal(untold(told(r.review), "Done."), null, "once is enough");
  assert.equal(untold(null, "Done."), null);
});
