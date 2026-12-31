"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildServer } = require("../server/mcp/index.js");

const load = async () => ({ ...(await import("../band/review.js")), ...(await import("../band/words.js")), ...(await import("../band/banners.js")) });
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
  const init = { action: "init" }, ok = { status: "await_blind", reviewers: ["GPT", "Gemini"], estimate: { roundMs: { low: 38_000, high: 294_000 } }, sessionId: "a" };
  assert.equal(finish(null, init, { error: "voices-unavailable" }, 1), null);
  for (const strange of [null, undefined, {}, { status: "new-status" }, { progress: 5 }, { status: "await_adjudication", progress: { rulings: "x" } }]) assert.doesNotThrow(() => rowsOf(finish(finish(null, init, ok, 1), { action: "dispatch_peers" }, strange, 2), 3));
  const reading = begin(finish(null, init, ok, 1), { action: "dispatch_peers" }, 5000);
  assert.deepEqual(text(rowsOf(reading, 5000 + 3_723_000)).slice(0, 2), ["running | GPT and Gemini are reading the plan | Round 1", "│ | 1:02:03 elapsed · Usually 1–5 min"]);
  assert.deepEqual(text(rowsOf(brokenOff(reading, {}, 9), 10)), ["failed | The review was broken off"]);
  assert.equal(finish(reading, { action: "dispatch_peers" }, { error: "dispatch-in-flight" }, 9).step, "reading", "the first call still waits for the reviewer");
  assert.deepEqual(rowsOf(finish(reading, { action: "dispatch_peers" }, { error: "blind-outdated" }, 9), 10), [], "nobody was asked");
  const hidden = finish(reading, { action: "submit_adjudication" }, replyOf("Error: result (300,386 characters) exceeds maximum allowed tokens."), 9);
  assert.deepEqual(rowsOf(hidden, 10), [], "a reply that cannot be read must not leave an old step on the screen");
  assert.deepEqual(text(rowsOf(finish(hidden, { action: "record_blind" }, { status: "converged" }, 11), 12)), ["done | Agreed"]);
  for (const nothing of [null, undefined, "", "text", {}, { content: [] }, { content: [{ type: "text", text: "{cut" }] }]) assert.equal(replyOf(nothing), null);
  assert.deepEqual(replyOf([{ type: "text", text: "{\"a\":1}" }]), { a: 1 });
  assert.equal(begin(null, { action: "dispatch_peers" }, 1), null);
  assert.equal(answered(null), null);
  const none = finish(reading, { action: "dispatch_peers" }, { status: "unresolved", progress: { outcome: "failed", stopReason: "all-providers-circuit-broken", reviewer: "GPT", openProblems: 0 } }, 9);
  assert.deepEqual(text(rowsOf(none, 10)), ["failed | No answer from GPT and Gemini"]);
  const agreed = finish(reading, { action: "submit_adjudication" }, { status: "converged", progress: { rulings: { conditions: 1 } } }, 9);
  assert.deepEqual(text(rowsOf(agreed, 10)), ["done | Agreed · 1 condition"]);
});

test("BAND4: no line is too long, also at 40 columns, and a name from outside is shortened and harmless", async () => {
  const { begin, finish, rowsOf } = await load();
  let review = finish(null, { action: "init" }, { status: "await_blind" }, 1);
  review = finish(review, { action: "submit_adjudication" }, { status: "await_revision", round: 4, progress: { round: 4, panel: ["GPT", "Gemini"], roundMs: { low: 60_000, high: 600_000 }, rulings: { raised: 14, accepted: 11, dismissed: 3 }, ruled: { found: 14, fixed: 11, rejected: 3, postponed: 0, own: 0 } } }, 1);
  review = finish(review, { action: "submit_revision" }, { status: "await_blind", round: 5, progress: {} }, 1);
  for (const step of [review, begin(review, { action: "dispatch_peers" }, 1)]) for (const [narrow, max] of /** @type {[boolean, number][]} */ ([[false, 60], [true, 44]])) for (const row of rowsOf(step, 700_000, narrow)) {
    const line = row.parts.map((/** @type {any} */ p) => p.text).join("");
    assert.ok(line.length + 2 + (row.right ? row.right.length + 1 : 0) <= max, `${narrow} ${line}`);
  }
  const odd = finish(review, { action: "record_blind" }, { status: "await_peers", progress: { panel: ["<b>`x`\n" + "y".repeat(90)] } }, 1);
  assert.doesNotMatch(odd.reviewer, /[<>`\n]/);
  assert.ok(odd.reviewer.length <= 24);
});

test("BAND5: every state has its own banner, with a sign beside the colour", async () => {
  const { banner } = await load();
  const all = ["done", "running", "yourTurn", "failed", "unclear", "notStarted"].map(banner);
  assert.equal(new Set(all).size, 6);
  assert.deepEqual(all.map((svg) => /@keyframes/.test(svg)), [false, true, false, false, false, false], "only the running mark moves");
  assert.match(all[1], /prefers-reduced-motion:no-preference/);
  for (const svg of all) { assert.match(svg, /^<svg xmlns='http:\/\/www\.w3\.org\/2000\/svg' viewBox='0 0 36 36'>.*<\/svg>$/s); assert.doesNotMatch(svg, /script|href|undefined/); }
});

test("BAND6: a reviewer that did not answer is never shown as one that did, and a zero is not counted", async (t) => {
  const r = await run(t, [null, yes]);
  await r.step({ action: "init", prompt: "plan", decision: "Safe?", bar: "harm", cwd: r.cwd });
  await r.step({ action: "record_blind", blindVerdict: "VERDICT: APPROVE" });
  await r.step({ action: "dispatch_peers", cwd: r.cwd });
  assert.deepEqual(r.seen.at(-1), ["running | Claude is finishing the round | Round 1", "failed | GPT did not answer"]);
  await r.step({ action: "submit_adjudication", verdict: "APPROVE", decisions: [] });
  await r.step({ action: "submit_revision", revisedPlan: "plan", diffSummary: "same" });
  assert.equal(r.seen.at(-1)?.at(-1), "failed | Round 1 · No answer from GPT");
  await r.step({ action: "record_blind", blindVerdict: "VERDICT: APPROVE" });
  await r.step({ action: "dispatch_peers", cwd: r.cwd });
  assert.equal(r.seen.at(-2)?.[0], "running | GPT is reading the plan again | Round 2");
});

test("BAND7: several reviewers have a readable name, and conditions are called conditions", async () => {
  const { finish, rowsOf } = await load();
  const opinion = (/** @type {string} */ name, /** @type {string} */ said, count = 0) => ({ name, said, count });
  const start = finish(null, { action: "init" }, { status: "await_blind", reviewers: ["GPT", "Gemini", "Grok"] }, 1);
  assert.deepEqual(text(rowsOf(start, 2)).slice(1), ["│ | Before seeing the 3 reviewers' verdicts", "notStarted | Next · 3 reviewers review the plan"]);
  const checking = (/** @type {any[]} */ opinions, /** @type {number} */ raised) => text(rowsOf(finish(start, { action: "dispatch_peers" }, { status: "await_adjudication", round: 1, progress: { panel: opinions.map((o) => o.name), voices: opinions, rulings: { raised } } }, 3), 4)).slice(1);
  assert.deepEqual(checking([opinion("GPT", "objects", 1), opinion("Gemini", "silent")], 1), ["│ | 1 problem to check", "done | GPT answered, Gemini did not"]);
  const after = (/** @type {any[]} */ voices, /** @type {any} */ rulings) => {
    const ruled = finish(start, { action: "submit_adjudication" }, { status: "await_revision", round: 1, progress: { round: 1, voices, ruled: rulings } }, 3);
    return text(rowsOf(finish(ruled, { action: "submit_revision" }, { status: "await_blind", round: 2 }, 4), 5)).at(-1);
  };
  assert.equal(after([opinion("GPT", "agrees"), opinion("Gemini", "silent")], {}), "failed | Round 1 · No answer from Gemini");
  assert.equal(after([opinion("GPT", "objects", 1), opinion("Gemini", "silent")], { found: 1, fixed: 1 }), "done | Round 1 · 1 found, 1 fixed, Gemini silent");
  assert.deepEqual(checking([opinion("GPT", "agrees", 2)], 2), ["│ | 2 conditions to check", "done | GPT answered"]);
});

test("BAND8: the band follows the newest run only, and a run that was broken off goes on", async () => {
  const { begin, finish, brokenOff, rowsOf } = await load();
  const init = (/** @type {string} */ id) => finish(null, { action: "init" }, { status: "await_blind", sessionId: id, reviewers: ["GPT"] }, 1);
  const b = begin(init("b"), { action: "dispatch_peers", sessionId: "b" }, 2);
  const other = { action: "submit_adjudication", sessionId: "a" };
  assert.equal(finish(b, other, { status: "converged", progress: { outcome: "agreed" } }, 3), b, "the end of another run is not the end of this one");
  assert.equal(brokenOff(b, other, 3), b);
  const again = begin(brokenOff(b, { sessionId: "b" }, 3), { action: "dispatch_peers", sessionId: "b" }, 4);
  assert.equal(text(rowsOf(again, 5))[0], "running | GPT is reading the plan | Round 1");
  const next = finish(brokenOff(b, { sessionId: "b" }, 3), { action: "record_blind", sessionId: "b" }, { status: "await_peers", progress: {} }, 4);
  assert.equal(text(rowsOf(next, 5))[0], "running | Claude is asking GPT | Round 1");
});

test("BAND9: a sign-off has no band, and an old state goes away", async () => {
  const { finish, rowsOf } = await load();
  const init = (extra = {}) => finish({ id: "old", step: "checking", since: 1 }, { action: "init" }, { status: "await_blind", sessionId: "s", ...extra }, 1);
  assert.equal(init({ mode: "signoff" }), null);
  assert.equal(rowsOf(init(), 3_600_000).length, 3);
  assert.deepEqual(rowsOf(init(), 7_300_000), []);
  const idle = finish(init(), { action: "dispatch_peers", sessionId: "s" }, { error: "session-expired", status: "unresolved", progress: { outcome: "failed", stopReason: "idle-expired" } }, 2);
  assert.deepEqual(text(rowsOf(idle, 3)), ["failed | The review ended without a result"]);
});

test("BAND10: a new run that cannot be read takes the old result away, and the clock runs from the first call", async () => {
  const { begin, finish, rowsOf } = await load();
  const agreed = { id: "a", step: "checking", end: "agreed", conditions: 0, since: 1 };
  assert.equal(finish(agreed, { action: "init" }, null, 2), null);
  assert.equal(finish(agreed, { action: "init" }, { error: "voices-unavailable" }, 2), agreed);
  const run = finish(null, { action: "init" }, { status: "await_blind", sessionId: "s", reviewers: ["GPT"] }, 1);
  const call = { action: "dispatch_peers", sessionId: "s" }, reading = begin(run, call, 1000);
  assert.equal(begin(reading, call, 240_000), reading, "a second call does not start the time again");
  assert.equal(finish({ ...run, step: "checking" }, { action: "submit_adjudication", sessionId: "s" }, { error: "session-expired" }, 2), null);
  const closing = finish(run, { action: "submit_adjudication", sessionId: "s" }, { status: "await_revision", round: 2, progress: { round: 2, panel: ["GPT"], absent: ["GPT"], rulings: {} } }, 2);
  assert.deepEqual(text(rowsOf(closing, 3)), ["running | Claude is closing the review | Round 2", "failed | GPT did not answer twice"]);
  const third = finish(closing, { action: "submit_revision", sessionId: "s" }, { status: "await_blind", round: 3 }, 4);
  assert.deepEqual(text(rowsOf(third, 5)), ["running | Claude is closing the review | Round 3", "failed | GPT did not answer twice"]);
});

test("BAND11: the minimal look is one setting for the texts and the band", async (t) => {
  const { finish, replyOf } = await load();
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "band-look-")));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const codex = { name: "codex", structuredReplies: true, capabilities: { canImplement: false, fileUpload: false, multiTurn: false, walksFilesystem: true }, async health() { return { ok: true }; }, async ask() { return { provider: "codex", model: "m", isError: false, ms: 1, text: JSON.stringify(yes) }; } };
  for (const look of ["full", "minimal"]) {
    let chosen = look; // changed after the start: the run keeps its look
    const srv = buildServer({ providers: [codex], getConfig: () => ({ providers: {}, openrouter: { maxFanout: 3, models: [] }, look: chosen }) });
    const call = async (/** @type {any} */ args) => replyOf(/** @type {any} */ (await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "consensus-step", arguments: args } })).result);
    const init = await call({ action: "init", prompt: "plan", decision: "Safe?", bar: "harm", cwd });
    assert.equal(finish(null, { action: "init" }, init, 1).isMinimal, look === "minimal");
    assert.deepEqual(init.reviewers, ["GPT"], "the names come from the server");
    chosen = look === "minimal" ? "full" : "minimal";
    const next = await call({ action: "record_blind", sessionId: init.sessionId, blindVerdict: "VERDICT: APPROVE" });
    assert.match(next.say, look === "minimal" ? /^\*\*→ GPT is reviewing/ : /^\*\*⚑→ GPT is reviewing/);
  }
});

test("BAND12: nothing on the band is found in a text: a name may hold any words", async () => {
  const { finish, rowsOf } = await load();
  const start = (/** @type {string[]} */ names) => finish(null, { action: "init" }, { status: "await_blind", reviewers: names }, 1);
  assert.deepEqual(text(rowsOf(start(["rock and roll"]), 2)).slice(1), ["│ | Before seeing rock and roll's verdict", "notStarted | Next · rock and roll reviews the plan"]);
  assert.equal(text(rowsOf(start(["my reviewers"]), 2))[1], "│ | Before seeing my reviewers's verdict");
  assert.equal(text(rowsOf(start(["GPT", "Gemini"]), 2, true))[1], "│ | Before seeing their verdicts");
  const review = finish(start(["GPT"]), { action: "dispatch_peers" }, { status: "await_adjudication", say: "**⚐✓ GPT and I agree.**", progress: { voices: [{ name: "GPT", said: "objects", count: 2 }] } }, 3);
  assert.equal(text(rowsOf(review, 4))[1], "│ | 2 problems to check", "the text of a reply is not read");
});

test("BAND13: the band names who failed, and a repeated call starts no new wait", async () => {
  const { begin, finish, rowsOf } = await load();
  const start = finish(null, { action: "init" }, { status: "await_blind", reviewers: ["GPT", "Gemini"] }, 1);
  const end = finish(start, { action: "dispatch_peers" }, { status: "unresolved", progress: { outcome: "failed", stopReason: "quorum-lost", absent: ["GPT"], isMute: false, voices: [{ name: "GPT", said: "text", count: 0 }, { name: "Gemini", said: "objects", count: 0 }] } }, 2);
  assert.deepEqual(text(rowsOf(end, 3)), ["failed | No usable answer from GPT"]);
  const checking = finish(start, { action: "dispatch_peers" }, { status: "await_adjudication", progress: { voices: [] } }, 2);
  assert.equal(begin(checking, { action: "dispatch_peers" }, 9), checking);
});

test("BAND14: one shared choice changes the texts at once, also in a run that goes on", async (t) => {
  const { replyOf } = await load();
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "band-shared-"))), lookPath = path.join(cwd, "look.json");
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const codex = { name: "codex", structuredReplies: true, capabilities: { canImplement: false, fileUpload: false, multiTurn: false, walksFilesystem: true }, async health() { return { ok: true }; }, async ask() { return { provider: "codex", model: "m", isError: false, ms: 1, text: JSON.stringify(yes) }; } };
  const srv = buildServer({ providers: [codex], lookPath, getConfig: () => ({ providers: {}, openrouter: { maxFanout: 3, models: [] }, look: "minimal" }) });
  const call = async (/** @type {any} */ args) => replyOf(/** @type {any} */ (await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "consensus-step", arguments: args } })).result);
  const { sessionId } = await call({ action: "init", prompt: "plan", decision: "Safe?", bar: "harm", cwd });
  assert.match((await call({ action: "record_blind", sessionId, blindVerdict: "VERDICT: APPROVE" })).say, /^\*\*→ /, "nobody chose: our own config counts");
  fs.writeFileSync(lookPath, '{"look":"full","mode":"light"}');
  assert.match((await call({ action: "dispatch_peers", sessionId, cwd })).say, /^\*\*⚑→ /, "the shared choice wins");
});

test("BAND15: the setting keeps what it does not know, and a sample is a state like any other", async () => {
  const { changed, fieldsOf, settingOf, lineOf, allOf, isWord, SAMPLES, sampleOf } = await import("../band/look.js"), { rowsOf } = await load();
  for (const text of ["", "{oops", "[1]", "null", '{"look":"tiny","mode":7}']) assert.deepEqual(settingOf(text), { look: null, mode: null, isKnown: false }, text);
  assert.deepEqual(changed(fieldsOf('{"look":"minimal","mode":"auto","theirs":1}'), "light"), { look: "full", mode: "light", theirs: 1, isKnown: true });
  assert.deepEqual(changed({ mode: "dark" }, "minimal"), { mode: "dark", look: "minimal", isKnown: true });
  assert.deepEqual(changed({}, ""), { isKnown: true });
  assert.equal(isWord("sample") || isWord("constructor"), false);
  for (const line of [lineOf("full"), lineOf("minimal"), allOf("full"), allOf("minimal")]) assert.ok(line.length <= 56 && !line.includes("\n"), line);
  for (const name of SAMPLES) assert.ok(rowsOf(sampleOf(name, 1000), 1000).length > 0, name);
  assert.equal(sampleOf("toString", 1), null);
});
