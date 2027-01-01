"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildServer } = require("../server/mcp/index.js");

const load = async () => ({ ...(await import("../band/review.js")), ...(await import("../band/words.js")), ...(await import("../band/banners.js")) });
const words = (/** @type {any} */ x) => [x.isNow ? `[${x.sign}]` : x.sign, x.text, x.time ?? x.right].filter(Boolean).join(" | ");
/** The band as lines: the title and each step, or the one line. What stands out is in brackets. */
const text = (/** @type {any} */ band) => !band ? [] : band.line ? [words(band.line)] : [`${band.box.title} | ${band.box.right}`, ...band.box.steps.map(words)];

/** A review through the real server, with the band listening as the mod does. */
async function run(/** @type {import("node:test").TestContext} */ t, /** @type {any[]} */ answers, config = {}) {
  const { begin, finish, replyOf, bandOf } = await load();
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "band-")));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const seen = /** @type {string[][]} */ ([]);
  let review = /** @type {any} */ (null), now = 1_000_000, n = 0, sessionId = "";
  const codex = { name: "codex", structuredReplies: true, capabilities: { canImplement: false, fileUpload: false, multiTurn: false, walksFilesystem: true }, async health() { return { ok: true }; },
    async ask() { const a = answers[Math.min(n++, answers.length - 1)]; now += 84_000; seen.push(text(bandOf(review, now))); return a === null ? { provider: "codex", model: "m", isError: true, errorKind: "timeout", message: "no answer", ms: 1 } : { provider: "codex", model: "m", isError: false, ms: 1, text: JSON.stringify(a) }; } };
  const lookPath = path.join(cwd, "look.json");
  const srv = buildServer({ providers: [codex], lookPath, getConfig: () => ({ providers: {}, openrouter: { maxFanout: 3, models: [] }, consensus: { maxRounds: 3 }, ...config }) });
  const step = async (/** @type {any} */ args) => {
    const call = { ...args, ...(sessionId ? { sessionId } : {}) };
    review = begin(review, call, now);
    const { result } = /** @type {any} */ (await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "consensus-step", arguments: call } }));
    const reply = replyOf(result);
    review = finish(review, call, reply, now);
    if (args.action === "init") sessionId = reply.sessionId;
    seen.push(text(bandOf(review, now)));
    return reply;
  };
  return { step, seen, cwd, lookPath, get review() { return review; }, rows: (/** @type {number} */ later) => text(bandOf(review, now + later)) };
}
const no = { verdict: "REQUEST_CHANGES", blockers: ["one", "two", "three"].map((x) => ({ category: "ops", text: `${x} is missing. Input: a. Result: b. Expected: c.`, condition: false })), notes: [], needs: [] };
const yes = { verdict: "APPROVE", blockers: [], notes: [], needs: [] };
const rule = (/** @type {any} */ reply, /** @type {string[]} */ actions) => reply.opinions[0].criticalIssues.map((/** @type {any} */ x, /** @type {number} */ i) => ({ id: x.id, source: "codex", category: x.category, description: x.description, action: actions[i], reason: "checked" }));

test("BAND1: the band follows a real review from the first verdict to the agreement", async (t) => {
  const r = await run(t, [no, yes]);
  await r.step({ action: "init", prompt: "plan", decision: "Safe?", bar: "harm", cwd: r.cwd });
  assert.deepEqual(r.seen.at(-1), ["Review with GPT | Round 1", "[running] | Claude writes its own assessment | 0:00", "notStarted | Next · GPT reads the plan", "notStarted | Next · Claude checks the reply"]);
  await r.step({ action: "record_blind", blindVerdict: "VERDICT: APPROVE" });
  const first = await r.step({ action: "dispatch_peers", cwd: r.cwd });
  assert.deepEqual(r.seen.at(-2), ["Review with GPT | Round 1", "done | Claude assessed the plan | 0:00", "[running] | GPT reads the plan | 1:24", "notStarted | Next · Claude checks the reply"]);
  assert.deepEqual(r.seen.at(-1), ["Review with GPT | Round 1", "done | Claude assessed the plan | 0:00", "done | GPT found 3 problems | 1:24", "[running] | Claude checks 3 problems | 0:00"]);
  await r.step({ action: "submit_adjudication", verdict: "REQUEST_CHANGES", decisions: rule(first, ["accept", "accept", "dismiss"]) });
  assert.deepEqual(r.seen.at(-1), ["Review with GPT | Round 1", "done | Claude assessed the plan | 0:00", "done | GPT found 3 problems | 1:24", "done | Claude checked all 3 | 0:00", "[running] | Claude makes 2 fixes | 0:00"]);
  await r.step({ action: "submit_revision", revisedPlan: "plan 2", diffSummary: "x", answers: first.opinions[0].criticalIssues.slice(0, 2).map((/** @type {any} */ x) => ({ id: x.id, change: "done" })) });
  assert.deepEqual(r.seen.at(-1), ["Review with GPT | Round 2", "done | Round 1 · 3 found, 2 fixed, 1 rejected | 1:24", "[running] | Claude writes its own assessment | 0:00", "notStarted | Next · GPT checks the changes", "notStarted | Next · Claude checks the reply"]);
  await r.step({ action: "record_blind", blindVerdict: "VERDICT: APPROVE" });
  await r.step({ action: "dispatch_peers", cwd: r.cwd });
  assert.equal(r.seen.at(-2)?.[3], "[running] | GPT checks the changes | 1:24");
  if (!r.review.end) await r.step({ action: "submit_adjudication", verdict: "APPROVE", decisions: [] });
  assert.deepEqual(r.seen.at(-1), ["[done] | Agreed | Round 2 · Total 2:48"]);
  assert.deepEqual([r.rows(29 * 60_000), r.rows(31 * 60_000)], [["[done] | Agreed | Round 2 · Total 2:48"], []], "a result does not stay all day");
});

test("BAND2: open points are counted, and the band asks for nothing", async (t) => {
  const r = await run(t, [no], { consensus: { maxRounds: 1 } });
  await r.step({ action: "init", prompt: "plan", decision: "Safe?", bar: "harm", cwd: r.cwd });
  await r.step({ action: "record_blind", blindVerdict: "VERDICT: APPROVE" });
  const reply = await r.step({ action: "dispatch_peers", cwd: r.cwd });
  if (!r.review.end) await r.step({ action: "submit_adjudication", verdict: "REQUEST_CHANGES", decisions: rule(reply, ["accept", "accept", "accept"]) });
  assert.deepEqual(r.seen.at(-1), ["[yourTurn] | 3 points open | Round 1 · Total 1:24"]);
});

test("BAND3: errors, strange replies and calls that were broken off change nothing for the worse", async () => {
  const { begin, finish, brokenOff, replyOf, bandOf } = await load();
  const init = { action: "init" }, ok = { status: "await_blind", reviewers: ["GPT", "Gemini"], sessionId: "a" };
  assert.equal(finish(null, init, { error: "voices-unavailable" }, 1), null);
  for (const strange of [null, undefined, {}, { status: "new-status" }, { progress: 5 }, { status: "await_adjudication", progress: { rulings: "x" } }]) assert.doesNotThrow(() => bandOf(finish(finish(null, init, ok, 1), { action: "dispatch_peers" }, strange, 2), 3));
  const reading = begin(finish(null, init, ok, 1), { action: "dispatch_peers" }, 5000);
  assert.deepEqual(text(bandOf(reading, 5000 + 3_723_000)), ["Review | Round 1", "[running] | GPT and Gemini read the plan | 1:02:03", "notStarted | Next · Claude checks both replies"]);
  assert.deepEqual(text(bandOf(brokenOff(reading, { action: "dispatch_peers" }, 9), 10)), ["[failed] | Review interrupted | Round 1 · Total 0:00"]);
  assert.equal(finish(reading, { action: "dispatch_peers" }, { error: "dispatch-in-flight" }, 9).step, "reading", "the first call still waits for the reviewer");
  assert.equal(bandOf(finish(reading, { action: "dispatch_peers" }, { error: "blind-outdated" }, 9), 10), null, "nobody was asked");
  const hidden = finish(reading, { action: "submit_adjudication" }, replyOf("Error: result (300,386 characters) exceeds maximum allowed tokens."), 9);
  assert.equal(bandOf(hidden, 10), null, "a reply that cannot be read must not leave an old step on the screen");
  assert.deepEqual(text(bandOf(finish(hidden, { action: "record_blind" }, { status: "converged" }, 11), 12)), ["[done] | Agreed | Round 1 · Total 0:00"]);
  for (const nothing of [null, undefined, "", "text", {}, { content: [] }, { content: [{ type: "text", text: "{cut" }] }]) assert.equal(replyOf(nothing), null);
  assert.deepEqual(replyOf([{ type: "text", text: "{\"a\":1}" }]), { a: 1 });
  assert.equal(begin(null, { action: "dispatch_peers" }, 1), null);
  const none = finish(reading, { action: "dispatch_peers" }, { status: "unresolved", progress: { outcome: "failed", stopReason: "all-providers-circuit-broken", reviewer: "GPT", openProblems: 0 } }, 9);
  assert.deepEqual(text(bandOf(none, 10)), ["[failed] | No reply from GPT and Gemini | Round 1 · Total 0:00"]);
  const agreed = finish(reading, { action: "submit_adjudication" }, { status: "converged", progress: { rulings: { conditions: 1 } } }, 9);
  assert.deepEqual(text(bandOf(agreed, 10)), ["[done] | Agreed with 1 condition | Round 1 · Total 0:00"]);
});

/** Six cells are for the frame, the sign and the space around them. */
function checkSteps(/** @type {any} */ box, /** @type {number} */ width) {
  for (const row of box.steps) assert.ok(row.text.length + (row.time ? row.time.length + 1 : 0) <= width - 6, `${width}: ${row.text} ${row.time}`);
}

test("BAND4: no line is too long, also at 41 columns, and a name from outside is shortened and harmless", async () => {
  const { begin, finish, bandOf } = await load();
  let review = finish(null, { action: "init" }, { status: "await_blind" }, 1);
  review = finish(review, { action: "submit_adjudication" }, { status: "await_revision", round: 4, progress: { round: 4, panel: ["GPT", "Gemini"], rulings: { raised: 14, accepted: 11, dismissed: 3 }, ruled: { found: 14, fixed: 11, rejected: 3, postponed: 0, own: 0 } } }, 1);
  review = finish(review, { action: "submit_revision" }, { status: "await_blind", round: 5, progress: {} }, 1);
  for (const step of [review, begin(review, { action: "dispatch_peers" }, 1)]) for (const width of [75, 41]) {
    const { box } = /** @type {any} */ (bandOf(step, 700_000, { width }));
    checkSteps(box, width);
    assert.ok(box.title.length + box.right.length + 4 <= width, box.title);
  }
  const odd = finish(review, { action: "record_blind" }, { status: "await_peers", progress: { panel: ["<b>`x`\n" + "y".repeat(90)] } }, 1);
  assert.doesNotMatch(odd.reviewer, /[<>`\n]/);
  assert.ok(odd.reviewer.length <= 24);
});

test("BAND5: every state has its own banner, with a sign beside the colour", async () => {
  const { banner, stillBanner } = await load();
  const all = ["done", "running", "yourTurn", "failed", "unclear", "notStarted"].map(banner);
  assert.equal(new Set(all).size, 6);
  assert.deepEqual(all.map((svg) => /@keyframes/.test(svg)), [false, true, false, false, false, false], "only the running mark moves");
  assert.match(all[1], /prefers-reduced-motion:no-preference/);
  assert.doesNotMatch(stillBanner("running"), /@keyframes/, "still, where the owl moves");
  const { owl } = await import("../band/owl.js"), owls = ["done", "running", "yourTurn", "failed", "unclear"].map(owl);
  assert.equal(new Set(owls).size, 5);
  for (const svg of owls) { assert.match(svg, /^<svg xmlns='http:\/\/www\.w3\.org\/2000\/svg' viewBox='0 0 44 44'[^>]*>.*<\/svg>$/s); assert.match(svg, /\.b\{opacity:0\}@media \(prefers-reduced-motion:no-preference\)/); assert.doesNotMatch(svg, /script|href|undefined/); assert.ok(svg.length < 9000); }
  for (const svg of all) { assert.match(svg, /^<svg xmlns='http:\/\/www\.w3\.org\/2000\/svg' viewBox='0 0 36 36'>.*<\/svg>$/s); assert.doesNotMatch(svg, /script|href|undefined/); }
});

test("BAND6: a reviewer that did not reply is never shown as one that did, and a zero is not counted", async (t) => {
  const r = await run(t, [null, yes]);
  await r.step({ action: "init", prompt: "plan", decision: "Safe?", bar: "harm", cwd: r.cwd });
  await r.step({ action: "record_blind", blindVerdict: "VERDICT: APPROVE" });
  await r.step({ action: "dispatch_peers", cwd: r.cwd });
  assert.deepEqual(r.seen.at(-1), ["Review with GPT | Round 1", "done | Claude assessed the plan | 0:00", "failed | GPT did not reply | 1:24", "[running] | Claude ends this round | 0:00"]);
  await r.step({ action: "submit_adjudication", verdict: "APPROVE", decisions: [] });
  await r.step({ action: "submit_revision", revisedPlan: "plan", diffSummary: "same" });
  assert.equal(r.seen.at(-1)?.[1], "failed | Round 1 · GPT did not reply | 1:24");
  await r.step({ action: "record_blind", blindVerdict: "VERDICT: APPROVE" });
  await r.step({ action: "dispatch_peers", cwd: r.cwd });
  assert.equal(r.seen.at(-2)?.[3], "[running] | GPT reads the plan again | 1:24");
});

test("BAND7: several reviewers have a readable name, and conditions are called conditions", async () => {
  const { begin, finish, bandOf } = await load();
  const opinion = (/** @type {string} */ name, /** @type {string} */ said, count = 0) => ({ name, said, count });
  const start = finish(null, { action: "init" }, { status: "await_blind", reviewers: ["GPT", "Gemini", "Grok"] }, 1);
  assert.deepEqual(text(bandOf(start, 2)).slice(2), ["notStarted | Next · 3 reviewers read the plan", "notStarted | Next · Claude checks the replies"]);
  const checking = (/** @type {any[]} */ opinions) => text(bandOf(finish(begin(start, { action: "dispatch_peers" }, 2), { action: "dispatch_peers" }, { status: "await_adjudication", round: 1, progress: { panel: opinions.map((o) => o.name), voices: opinions } }, 3), 4)).slice(1);
  assert.deepEqual(checking([opinion("GPT", "objects", 1), opinion("Gemini", "silent")]), ["done | GPT found 1 problem, Gemini did not reply | 0:00", "[running] | Claude checks 1 problem | 0:00"]);
  const after = (/** @type {any[]} */ voices, /** @type {any} */ rulings) => {
    const ruled = finish(start, { action: "submit_adjudication" }, { status: "await_revision", round: 1, progress: { round: 1, voices, ruled: rulings } }, 3);
    return text(bandOf(finish(ruled, { action: "submit_revision" }, { status: "await_blind", round: 2 }, 4), 5))[1];
  };
  assert.equal(after([opinion("GPT", "agrees"), opinion("Gemini", "silent")], {}), "done | Round 1 · nothing found, Gemini silent | 0:00");
  assert.equal(after([opinion("GPT", "objects", 1), opinion("Gemini", "silent")], { found: 1, fixed: 1 }), "done | Round 1 · 1 found, 1 fixed, Gemini silent | 0:00");
  assert.deepEqual(checking([opinion("GPT", "agrees", 2)]), ["done | GPT proposed 2 conditions | 0:00", "[running] | Claude checks 2 conditions | 0:00"]);
});

test("BAND8: the band follows the newest run only, and a run that was broken off goes on", async () => {
  const { begin, finish, brokenOff, bandOf } = await load();
  const init = (/** @type {string} */ id) => finish(null, { action: "init" }, { status: "await_blind", sessionId: id, reviewers: ["GPT"] }, 1);
  const b = begin(init("b"), { action: "dispatch_peers", sessionId: "b" }, 2);
  const other = { action: "dispatch_peers", sessionId: "a" };
  assert.equal(finish(b, other, { status: "converged", progress: { outcome: "agreed" } }, 3), b, "the end of another run is not the end of this one");
  assert.equal(brokenOff(b, other, 3), b);
  const again = begin(brokenOff(b, { action: "dispatch_peers", sessionId: "b" }, 3), { action: "dispatch_peers", sessionId: "b" }, 4);
  assert.equal(text(bandOf(again, 5))[1], "[running] | GPT reads the plan | 0:00");
  assert.equal(begin(brokenOff(b, { action: "dispatch_peers", sessionId: "b" }, 50_000), { action: "dispatch_peers", sessionId: "b" }, 60_000).since, 2, "the reviewer has read all the time");
  const next = finish(brokenOff(b, { action: "dispatch_peers", sessionId: "b" }, 3), { action: "record_blind", sessionId: "b" }, { status: "await_peers", progress: {} }, 4);
  assert.deepEqual(text(bandOf(next, 5)).slice(1), ["[running] | Claude sends the plan to GPT | 0:00", "notStarted | Next · Claude checks the reply"], "nobody has answered");
});

test("BAND9: a sign-off has no band, and an old state goes away", async () => {
  const { finish, bandOf } = await load();
  const init = (extra = {}) => finish({ id: "old", step: "checking", since: 1, done: [] }, { action: "init" }, { status: "await_blind", sessionId: "s", ...extra }, 1);
  assert.equal(init({ mode: "signoff" }), null);
  assert.ok(bandOf(init(), 3_600_000));
  assert.equal(bandOf(init(), 7_300_000), null);
  const idle = finish(init(), { action: "dispatch_peers", sessionId: "s" }, { error: "session-expired", status: "unresolved", progress: { outcome: "failed", stopReason: "idle-expired" } }, 2);
  assert.deepEqual(text(bandOf(idle, 3)), ["[failed] | The review ended without a result | Round 1 · Total 0:00"]);
});

test("BAND10: a new run that cannot be read takes the old result away, and the clock runs from the first call", async () => {
  const { begin, finish, bandOf } = await load();
  const agreed = { id: "a", step: "checking", end: "agreed", conditions: 0, since: 1 };
  assert.equal(finish(agreed, { action: "init" }, null, 2), null);
  assert.equal(finish(agreed, { action: "init" }, { error: "voices-unavailable" }, 2), agreed);
  const run = finish(null, { action: "init" }, { status: "await_blind", sessionId: "s", reviewers: ["GPT"] }, 1);
  const call = { action: "dispatch_peers", sessionId: "s" }, reading = begin(run, call, 1000);
  assert.equal(begin(reading, call, 240_000), reading, "a second call does not start the time again");
  assert.equal(finish({ ...run, step: "checking" }, { action: "submit_adjudication", sessionId: "s" }, { error: "session-expired" }, 2), null);
  const closing = finish(run, { action: "submit_adjudication", sessionId: "s" }, { status: "await_revision", round: 2, progress: { round: 2, panel: ["GPT"], absent: ["GPT"], voices: [{ name: "GPT", said: "silent", count: 0 }], ruled: {} } }, 2);
  assert.deepEqual(text(bandOf(closing, 3)), ["Review with GPT | Round 2", "[running] | Claude closes the review | 0:00"]);
  const third = finish(closing, { action: "submit_revision", sessionId: "s" }, { status: "await_blind", round: 3 }, 4);
  assert.deepEqual(text(bandOf(third, 5)), ["Review with GPT | Round 3", "failed | Round 2 · GPT did not reply | 0:00", "[running] | Claude closes the review | 0:00"]);
});

test("BAND11: the minimal look is one setting for the texts and the band", async (t) => {
  for (const look of ["full", "minimal"]) {
    const config = { look }, r = await run(t, [yes], config);
    const init = await r.step({ action: "init", prompt: "plan", decision: "Safe?", bar: "harm", cwd: r.cwd });
    assert.equal(r.review.isMinimal, look === "minimal");
    assert.deepEqual(init.reviewers, ["GPT"], "the names come from the server");
    config.look = look === "minimal" ? "full" : "minimal";
    const next = await r.step({ action: "record_blind", blindVerdict: "VERDICT: APPROVE" });
    assert.match(next.say, look === "minimal" ? /^\*\*→ GPT is reviewing/ : /^\*\*⚑→ GPT is reviewing/);
  }
});

test("BAND12: nothing on the band is found in a text: a name may hold any words", async () => {
  const { finish, bandOf } = await load();
  const start = (/** @type {string[]} */ names) => finish(null, { action: "init" }, { status: "await_blind", reviewers: names }, 1);
  assert.deepEqual(text(bandOf(start(["rock and roll"]), 2)).slice(2), ["notStarted | Next · rock and roll reads the plan", "notStarted | Next · Claude checks the reply"]);
  const review = finish(start(["GPT"]), { action: "dispatch_peers" }, { status: "await_adjudication", say: "**⚐✓ GPT and I agree.**", progress: { voices: [{ name: "GPT", said: "objects", count: 2 }] } }, 3);
  assert.equal(text(bandOf(review, 4)).at(-1), "[running] | Claude checks 2 problems | 0:00", "the text of a reply is not read");
});

test("BAND13: the band names who failed, and a repeated call starts no new wait", async () => {
  const { begin, finish, bandOf } = await load();
  const start = finish(null, { action: "init" }, { status: "await_blind", reviewers: ["GPT", "Gemini"] }, 1);
  const end = finish(start, { action: "dispatch_peers" }, { status: "unresolved", progress: { outcome: "failed", stopReason: "quorum-lost", absent: ["GPT"], isMute: false, voices: [{ name: "GPT", said: "text", count: 0 }, { name: "Gemini", said: "objects", count: 0 }] } }, 2);
  assert.deepEqual(text(bandOf(end, 3)), ["[failed] | No usable reply from GPT | Round 1 · Total 0:00"]);
  const checking = finish(start, { action: "dispatch_peers" }, { status: "await_adjudication", progress: { voices: [] } }, 2);
  assert.equal(begin(checking, { action: "dispatch_peers" }, 9), checking);
});

test("BAND14: one shared choice changes the texts at once, also in a run that goes on", async (t) => {
  const r = await run(t, [yes], { look: "minimal" });
  await r.step({ action: "init", prompt: "plan", decision: "Safe?", bar: "harm", cwd: r.cwd });
  assert.match((await r.step({ action: "record_blind", blindVerdict: "VERDICT: APPROVE" })).say, /^\*\*→ /, "nobody chose: our own config counts");
  fs.writeFileSync(r.lookPath, '{"look":"full","mode":"light"}');
  assert.match((await r.step({ action: "dispatch_peers", cwd: r.cwd })).say, /^\*\*⚑→ /, "the shared choice wins");
});

test("BAND15: the setting keeps what it does not know, and a sample is a state like any other", async () => {
  const { changed, fieldsOf, settingOf, lineOf, allOf, isWord, SAMPLES, sampleOf } = await import("../band/look.js"), { bandOf } = await load();
  for (const text of ["", "{oops", "[1]", "null", '{"look":"tiny","mode":7}']) assert.deepEqual(settingOf(fieldsOf(text)), { look: null, isKnown: false }, text);
  assert.deepEqual(changed(fieldsOf('{"look":"minimal","mode":"auto","theirs":1}'), "light"), { look: "full", mode: "light", theirs: 1, isKnown: true });
  assert.deepEqual(changed({ mode: "dark" }, "minimal"), { mode: "dark", look: "minimal", isKnown: true });
  assert.deepEqual(changed({}, ""), { isKnown: true });
  assert.equal(isWord("sample") || isWord("constructor"), false);
  for (const line of [lineOf("full"), lineOf("minimal"), allOf("full"), allOf("minimal")]) assert.ok(line.length <= 56 && !line.includes("\n"), line);
  for (const name of SAMPLES) {
    const all = [{}, { isOpen: true }, { width: 41 }, { maxRows: 6 }].map((screen) => text(bandOf(sampleOf(name, 1e6), 1e6, screen)));
    for (const lines of all) assert.ok(lines.length > 0 && !/undefined|NaN|null/.test(lines.join()), `${name} ${lines}`);
  }
  assert.equal(sampleOf("toString", 1), null);
});

test("BAND16: earlier rounds are one row, a new round starts with an empty list, and a step keeps its time", async () => {
  const { begin, finish, bandOf } = await load();
  const S = { sessionId: "s" }, voices = [{ name: "GPT", said: "objects", count: 4 }], ruled = { found: 4, fixed: 3, rejected: 1 };
  let review = finish(null, { action: "init" }, { status: "await_blind", sessionId: "s", reviewers: ["GPT"] }, 0), now = 0;
  const round = (/** @type {number} */ n, /** @type {any[]} */ said) => {
    review = finish(review, { action: "record_blind", ...S }, { status: "await_peers", round: n, progress: {} }, (now += 10_000));
    review = begin(review, { action: "dispatch_peers", ...S }, now);
    review = finish(review, { action: "dispatch_peers", ...S }, { status: "await_adjudication", round: n, progress: { voices: said } }, (now += 60_000));
    review = finish(review, { action: "submit_adjudication", ...S }, { status: "await_revision", round: n, progress: { round: n, voices: said, ruled: said[0].count ? ruled : {} } }, (now += 20_000));
  };
  round(1, voices);
  const again = finish(review, { action: "submit_adjudication", ...S }, { status: "await_revision", round: 1, progress: { round: 1, voices, ruled: { ...ruled, fixed: 2 } } }, now + 5000);
  assert.deepEqual(text(bandOf(again, now + 9000)).slice(-1), ["[running] | Claude makes 2 fixes | 0:09"], "a changed ruling does not start the time again");
  assert.equal(again.done.length, 3, "no step stands there twice");
  const next = (/** @type {number} */ n) => { review = finish(review, { action: "submit_revision", ...S }, { status: "await_blind", round: n, progress: {} }, (now += 30_000)); };
  next(2); round(2, [{ name: "GPT", said: "silent", count: 0 }]); next(3);
  assert.deepEqual(text(bandOf(review, now)).slice(0, 3), ["Review with GPT | Round 3", "done | Rounds 1–2 · 4 found, 3 fixed, 1 rejected, GPT silent in 1 | 4:00", "[running] | Claude writes its own assessment | 0:00"]);
  assert.equal(text(bandOf(review, now, { width: 41 }))[1], "done | R1–2: 4 found, GPT silent | 4:00");
  review = finish(null, { action: "init" }, { status: "await_blind", sessionId: "s", reviewers: ["GPT"] }, 0); now = 0;
  const mute = [{ name: "GPT", said: "silent", count: 0 }];
  round(1, mute); next(2); round(2, mute); next(3);
  assert.equal(text(bandOf(review, now))[1], "failed | Rounds 1–2 · GPT did not reply | 4:00", "nobody looked, so nothing is said about finding nothing");
});

test("BAND17: a result is one line, the button opens its steps, and a low window gets fewer rows", async () => {
  const { bandOf } = await load(), { sampleOf } = await import("../band/look.js");
  const at = (/** @type {string} */ name, /** @type {any} */ screen) => text(bandOf(sampleOf(name, 1e6), 1e6, screen));
  assert.deepEqual(["reading", "turn", "agreed", "failed"].map((name) => bandOf(sampleOf(name, 1e6), 1e6, { isOpen: true })?.box.state), ["running", "yourTurn", "done", "failed"], "the owl tells the state of the whole review");
  assert.deepEqual(at("agreed", {}), ["[done] | Agreed with 1 condition | Round 2 · Total 9:31"]);
  assert.deepEqual(at("agreed", { isOpen: true }).slice(-2), ["done | Claude assessed the plan | 0:42", "[done] | Agreed with 1 condition"]);
  assert.deepEqual(at("reading", { isOpen: false }), ["[running] | GPT reads the plan | Round 1 · 1:24"]);
  assert.deepEqual(at("fixing", { maxRows: 6 }), ["Review with GPT | Round 1", "done | 3 done", "[running] | Claude makes 3 fixes | 1:24"]);
  assert.deepEqual(at("again", { maxRows: 5 }), ["Review with GPT | Round 2", "done | 2 done", "[running] | GPT checks the changes | 1:24"]);
  assert.equal(at("again", { maxRows: 4 }).length, 1, "no room for a list: one line");
});

test("BAND18: more than three reviewers are counted, and nobody is said to agree who said nothing", async () => {
  const { begin, finish, bandOf } = await load(), call = { action: "dispatch_peers" };
  const reading = begin(finish(null, { action: "init" }, { status: "await_blind", reviewers: ["A", "B", "C", "D", "E"] }, 1), call, 2);
  assert.deepEqual(text(bandOf(reading, 2)), ["Review | Round 1", "[running] | 5 reviewers read the plan | 0:00", "notStarted | Next · Claude checks the replies"]);
  const said = (/** @type {any[]|undefined} */ voices) => text(bandOf(finish(reading, call, { status: "await_adjudication", progress: { voices } }, 3), 4)).slice(1);
  assert.deepEqual(said(undefined), ["[running] | Claude checks the replies | 0:00"]);
  assert.deepEqual(said([{ name: "A", said: "agrees", count: 0 }]), ["done | A agrees | 0:00", "[running] | Claude ends this round | 0:00"]);
  assert.deepEqual(said([{ name: "A", said: "agrees", count: 0 }, { name: "B", said: "objects", count: 2 }]), ["done | B found 2 problems | 0:00", "[running] | Claude checks 2 problems | 0:00"]);
});

test("BAND19: nothing is cut off in a band of 41 columns, whatever the reviewers did", async () => {
  const { begin, finish, bandOf } = await load(), S = { sessionId: "s" };
  const said = [["objects", 4], ["agrees", 12], ["agrees", 0], ["silent", 0], ["text", 0], ["invalid", 0]];
  const check = (/** @type {any} */ review) => {
    const { line, box } = /** @type {any} */ (bandOf(review, review.since + 754_000, { width: 41 }));
    if (line) return assert.ok(line.text.length + line.right.length <= 37, `${line.text} ${line.right}`);
    checkSteps(box, 41);
    assert.ok(box.title.length + box.right.length <= 37, box.title);
  };
  for (const a of said) for (const b of said) {
    const voices = [["GPT", ...a], ["Gemini", ...b]].map(([name, how, count]) => ({ name, said: how, count })), found = Number(a[1]) + Number(b[1]);
    let review = finish(null, { action: "init" }, { status: "await_blind", sessionId: "s", reviewers: ["GPT", "Gemini"] }, 0);
    for (const round of [1, 2]) {
      review = finish(review, { action: "record_blind", ...S }, { status: "await_peers", round, progress: {} }, 1000); check(review);
      review = begin(review, { action: "dispatch_peers", ...S }, 2000); check(review);
      review = finish(review, { action: "dispatch_peers", ...S }, { status: "await_adjudication", round, progress: { voices } }, 700_000); check(review);
      review = finish(review, { action: "submit_adjudication", ...S }, { status: "await_revision", round, progress: { round, voices, ruled: { found, fixed: found } } }, 800_000); check(review);
      review = finish(review, { action: "submit_revision", ...S }, { status: "await_blind", round: round + 1, progress: {} }, 900_000); check(review);
    }
    for (const outcome of ["agreed", "yourTurn", "unclear", "failed"]) for (const absent of [[], ["GPT"]]) {
      const end = finish(review, { action: "submit_adjudication", ...S }, { status: "unresolved", progress: { outcome, voices: [], absent, isMute: b[0] === "silent", openProblems: 12, rulings: { conditions: 12 } } }, 950_000);
      check(end);
    }
  }
});

test("BAND20: a result shows no answer that nobody gave, and silences keep their names", async () => {
  const { begin, finish, bandOf } = await load(), S = { sessionId: "s" }, rows = (/** @type {any} */ review) => text(bandOf(review, review.since, { isOpen: true })).slice(1);
  const start = (/** @type {string[]} */ names) => finish(null, { action: "init" }, { status: "await_blind", sessionId: "s", reviewers: names }, 0);
  const asking = finish(start(["GPT"]), { action: "record_blind", ...S }, { status: "await_peers", round: 1, progress: {} }, 1000);
  const idle = finish(begin(asking, { action: "dispatch_peers", ...S }, 2000), { action: "dispatch_peers", ...S }, { status: "unresolved", round: 1, progress: { outcome: "failed", stopReason: "idle-expired", voices: [] } }, 2000);
  assert.deepEqual(rows(idle), ["done | Claude assessed the plan | 0:01", "[failed] | The review ended without a result"]);
  const voice = (/** @type {string} */ name, /** @type {string} */ said, count = 0) => ({ name, said, count });
  const round = (/** @type {any} */ review, /** @type {number} */ n, /** @type {any[]} */ voices) => {
    review = begin(finish(review, { action: "record_blind", ...S }, { status: "await_peers", round: n, progress: {} }, n * 10_000), { action: "dispatch_peers", ...S }, n * 10_000);
    review = finish(review, { action: "dispatch_peers", ...S }, { status: "await_adjudication", round: n, progress: { voices } }, n * 10_000 + 5000);
    review = finish(review, { action: "submit_adjudication", ...S }, { status: "await_revision", round: n, progress: { round: n, voices, ruled: { found: 1, fixed: 1 } } }, n * 10_000 + 6000);
    return finish(review, { action: "submit_revision", ...S }, { status: "await_blind", round: n + 1, progress: {} }, n * 10_000 + 7000);
  };
  const bad = [voice("GPT", "objects", 1), voice("Gemini", "silent")];
  const third = round(round(start(["GPT", "Gemini"]), 1, bad), 2, bad);
  const reading = begin(finish(third, { action: "record_blind", ...S }, { status: "await_peers", round: 3, progress: {} }, 40_000), { action: "dispatch_peers", ...S }, 40_000);
  const lost = finish(reading, { action: "dispatch_peers", ...S }, { status: "unresolved", round: 3, progress: { round: 2, outcome: "failed", stopReason: "quorum-lost", absent: ["Gemini"], isMute: true, voices: bad } }, 40_000);
  assert.equal(rows(lost).some((row) => /found 1 problem/.test(row)), false, "that was the answer of the round before");
  const swapped = round(round(start(["GPT", "Gemini"]), 1, [voice("GPT", "silent"), voice("Gemini", "objects", 1)]), 2, bad);
  assert.match(rows(swapped)[0], /^done \| Rounds 1–2 · 2 found, 2 fixed, a reviewer silent in 2 \|/);
});

test("BAND21: a time that nobody measured and a round that nobody followed are not told", async () => {
  const { begin, finish, brokenOff, bandOf } = await load(), S = { sessionId: "s" }, call = { action: "dispatch_peers", ...S }, voices = [{ name: "GPT", said: "objects", count: 3 }];
  const ready = finish(finish(null, { action: "init" }, { status: "await_blind", sessionId: "s", reviewers: ["GPT"] }, 0), { action: "record_blind", ...S }, { status: "await_peers", round: 1, progress: {} }, 1000);
  const again = begin(brokenOff(begin(ready, call, 2000), call, 9000), call, 3_600_000);
  const landed = finish(again, call, { status: "await_adjudication", round: 1, repeated: true, progress: { voices } }, 3_600_010);
  assert.equal(text(bandOf(landed, 3_600_010))[2], "done | GPT found 3 problems");
  let review = landed;
  const go = (/** @type {string} */ action, /** @type {any} */ reply) => { review = finish(review, { action, ...S }, reply, 3_700_000); };
  go("submit_adjudication", { status: "await_revision", round: 1, progress: { round: 1, voices, ruled: { found: 3, fixed: 3 } } });
  go("submit_revision", { status: "await_blind", round: 2, progress: {} });
  go("submit_adjudication", null);
  go("submit_revision", { status: "await_blind", round: 3, progress: {} });
  assert.deepEqual(text(bandOf(review, 3_700_000)).slice(1, 3), ["[running] | Claude writes its own assessment | 0:00", "notStarted | Next · GPT reads the plan again"], "what came of round 2 is not known");
});

test("BAND22: a row that does not fit takes its short form, at every width", async () => {
  const { begin, finish, bandOf } = await load(), S = { sessionId: "s" }, ruled = { found: 14, fixed: 9, rejected: 3, postponed: 2 };
  const voices = [{ name: "GPT", said: "objects", count: 14 }, { name: "qwen3-max", said: "silent", count: 0 }];
  let review = finish(null, { action: "init" }, { status: "await_blind", sessionId: "s", reviewers: ["GPT", "qwen3-max"] }, 0), now = 0;
  const all = [review];
  for (const round of [1, 2]) for (const [action, reply] of /** @type {[string, any][]} */ ([["record_blind", { status: "await_peers", progress: {} }], ["dispatch_peers", { status: "await_adjudication", progress: { voices } }], ["submit_adjudication", { status: "await_revision", progress: { round, voices, ruled } }], ["submit_revision", { status: "await_blind", progress: {}, next: 1 }]])) {
    if (action === "dispatch_peers") { review = begin(review, { action, ...S }, now); all.push(review); }
    review = finish(review, { action, ...S }, { ...reply, round: round + (reply.next ?? 0) }, (now += 400_000)); all.push(review);
  }
  for (const state of all) for (let width = 44; width <= 110; width++) {
    const { box } = /** @type {any} */ (bandOf(state, state.since + 9000, { width }));
    checkSteps(box, width);
  }
  for (const outcome of ["agreed", "yourTurn", "unclear", "failed"]) for (const absent of [[], ["GPT"], ["GPT", "Gemini"]]) for (let width = 44; width <= 110; width++) {
    const end = finish(review, { action: "submit_adjudication", ...S }, { status: "unresolved", progress: { outcome, voices: [], absent, isMute: false, openProblems: 12, rulings: { conditions: 12 } } }, now);
    const { line } = /** @type {any} */ (bandOf(end, now, { width }));
    assert.ok(line.text.length + line.right.length <= width - 6, `${width}: ${line.text} ${line.right}`);
  }
});

test("BAND23: the band and the chat agree about the fixes, also when they are Claude's own", async () => {
  const { finish, bandOf } = await load(), S = { sessionId: "s" };
  let review = finish(null, { action: "init" }, { status: "await_blind", sessionId: "s", reviewers: ["GPT"] }, 0);
  review = finish(review, { action: "submit_adjudication", ...S }, { status: "await_revision", round: 1, progress: { round: 1, voices: [{ name: "GPT", said: "agrees", count: 0 }], ruled: { found: 0, fixed: 0, own: 1 } } }, 1);
  assert.equal(text(bandOf(review, 1)).at(-1), "[running] | Claude makes 1 fix | 0:00");
  review = finish(review, { action: "submit_revision", ...S }, { status: "await_blind", round: 2, progress: {} }, 2);
  assert.equal(text(bandOf(review, 2))[3], "notStarted | Next · GPT checks the changes");
});

test("BAND24: a malformed reply never throws and never makes a reviewer up", async () => {
  const { begin, finish, bandOf } = await load(), call = { action: "dispatch_peers", sessionId: "s" };
  const reading = begin(finish(null, { action: "init" }, { status: "await_blind", sessionId: "s", reviewers: ["GPT"] }, 0), call, 1);
  assert.equal(bandOf(finish(reading, call, { status: "constructor" }, 2), 3), null);
  const odd = finish(reading, call, { status: "await_adjudication", progress: { voices: [{ name: "GPT", said: "objects", count: 1.5 }] } }, 2);
  assert.equal(text(bandOf(odd, 3))[1], "done | GPT replied | 0:00");
  const checking = finish(reading, call, { status: "await_adjudication", round: 1, progress: { voices: [null, { name: "GPT", said: "objects", count: 2 }] } }, 2);
  assert.equal(text(bandOf(checking, 3))[1], "done | GPT found 2 problems | 0:00");
});

test("BAND25: what the replies do not tell is not on the band", async () => {
  const { begin, finish, bandOf } = await load(), S = { sessionId: "s" }, call = { action: "dispatch_peers", ...S };
  const start = (/** @type {any} */ reviewers) => finish(null, { action: "init" }, { status: "await_blind", sessionId: "s", reviewers }, 0);
  const reading = begin(start(["GPT"]), call, 1), after = (/** @type {any} */ progress) => text(bandOf(finish(reading, call, { status: "await_adjudication", round: 1, progress }, 2), 2)).slice(1);
  for (const progress of [{}, { voices: [] }, { voices: [null] }]) assert.deepEqual(after(progress), ["[running] | Claude checks the reply | 0:00"], "nobody is said to have answered");
  for (const odd of [{ status: { toString: 0 } }, { status: 7 }]) assert.equal(bandOf(finish(reading, call, odd, 2), 2), null);
  assert.doesNotThrow(() => start([{ toString: null }, 7, "GPT"]));
  const voices = [{ name: "GPT", said: "objects", count: 3 }];
  let review = finish(reading, call, { status: "await_adjudication", round: 1, progress: { voices } }, 3);
  review = finish(review, { action: "submit_adjudication", ...S }, { status: "await_revision", round: 1, progress: { round: 1, voices } }, 4);
  assert.equal(text(bandOf(review, 4)).at(-1), "[running] | Claude prepares round 2 | 0:00", "without the rulings no number of fixes");
  const unheard = finish(finish(reading, call, { status: "await_adjudication", round: 1, progress: {} }, 3), { action: "submit_adjudication", ...S }, { status: "await_revision", round: 1, progress: { round: 1 } }, 4);
  assert.deepEqual(text(bandOf(unheard, 4)).slice(1), ["[running] | Claude prepares round 2 | 0:00"], "no answer is known, so none was checked");
  review = finish(review, { action: "submit_revision", ...S }, { status: "await_blind", round: 2, progress: {} }, 5);
  assert.doesNotMatch(text(bandOf(review, 5)).join(), /nothing found|fixes/);
  const ruled = finish(finish(reading, call, { status: "await_adjudication", round: 1, progress: { voices } }, 3), { action: "submit_adjudication", ...S }, { status: "await_revision", round: 1, progress: { round: 1, voices, ruled: { found: 3, fixed: 3 } } }, 4);
  const skipped = text(bandOf(finish(ruled, { action: "submit_revision", ...S }, { status: "await_blind", round: 3, progress: {} }, 5), 5));
  assert.doesNotMatch(skipped.join(), /Round 1|fixes/, "round 2 is not known");
  const nobody = finish(start([]), call, { status: "unresolved", round: 1, progress: { outcome: "failed", stopReason: "no-providers", voices: [] } }, 6);
  assert.deepEqual(text(bandOf(nobody, 6)), ["[failed] | The review ended without a result | Round 1 · Total 0:00"]);
  assert.doesNotMatch(text(bandOf(finish(start(undefined), { action: "record_blind", ...S }, { status: "await_peers", round: 1, progress: {} }, 7), 7)).join(), / The /);
});

test("BAND26: the edges of numbers, names and windows", async () => {
  const { begin, finish, bandOf } = await load(), { sampleOf, settingOf, isWord, lineOf, allOf, hintOf } = await import("../band/look.js");
  const S = { sessionId: "s" }, call = { action: "dispatch_peers", ...S };
  const start = (/** @type {string[]} */ names) => finish(null, { action: "init" }, { status: "await_blind", sessionId: "s", reviewers: names }, 0);
  const lines = (/** @type {any} */ review, screen = {}, later = 0) => text(bandOf(review, review.since + later, screen));

  assert.deepEqual(lines(start(["GPT", "Gemini"])), ["Review | Round 1", "[running] | Claude writes its own assessment | 0:00", "notStarted | Next · GPT and Gemini read the plan", "notStarted | Next · Claude checks both replies"], "the step names them, not the title");
  assert.deepEqual(lines(start(["GPT", "Gemini"]), { width: 41 }).slice(0, 3), ["Review | R1", "[running] | Claude's own assessment | 0:00", "notStarted | Next · Both read the plan"]);
  assert.equal(lines(start(["GPT"]), { width: 41 })[0], "Review with GPT | R1");

  const said = (/** @type {any[]} */ ...voices) => finish(begin(start(["GPT", "Gemini"]), call, 1), call, { status: "await_adjudication", round: 1, progress: { voices: voices.map(([name, how, count]) => ({ name, said: how, count })) } }, 2);
  assert.equal(lines(said(["GPT", "objects", 4], ["Gemini", "agrees", 0]), { width: 41 })[1], "done | GPT found 4 problems | 0:00");
  assert.equal(lines(said(["GPT", "objects", 4], ["Gemini", "objects", 1]), { width: 41 })[1], "done | They found 5 problems | 0:00");

  const ends = (/** @type {any} */ review, /** @type {any} */ progress) => lines(finish(review, call, { status: "converged", round: 1, progress: { round: 1, outcome: "agreed", ...progress } }, 3), { isOpen: true }).slice(1, -1);
  assert.deepEqual(ends(begin(start(["GPT"]), call, 1), { voices: [{ name: "GPT", said: "agrees", count: 0 }] }), ["done | GPT agrees | 0:00"], "a run that ends with the answer shows it");
  assert.deepEqual(ends(begin(start(["GPT"]), call, 1), { voices: [{ name: "GPT", said: "silent", count: 0 }] }), ["failed | GPT did not reply | 0:00"]);
  assert.deepEqual(ends(said(["GPT", "objects", 4]), {}), ["done | GPT found 4 problems | 0:00", "done | Claude checked all 4 | 0:00"]);
  assert.deepEqual([1, 2, 3].map((n) => ends(said(["GPT", "objects", n]), {})[1]), ["it", "both", "all 3"].map((what) => `done | Claude checked ${what} | 0:00`));
  assert.equal(ends(said(["GPT", "agrees", 0], ["Gemini", "agrees", 0]), {})[1], "done | Claude checked both replies | 0:00");
  assert.equal(lines(said(["GPT", "text", 0], ["Gemini", "silent", 0])).at(-1), "[running] | Claude checks the reply | 0:00", "only one came");

  let closing = finish(start(["GPT"]), { action: "submit_adjudication", ...S }, { status: "await_revision", round: 1, progress: { round: 1, absent: ["GPT"], isMute: false, voices: [], ruled: {} } }, 4);
  closing = finish(closing, { action: "submit_revision", ...S }, { status: "await_blind", round: 2, progress: {} }, 5);
  assert.equal(lines(closing).at(-1), "[running] | Claude closes the review | 0:00", "a reply that does not tell it again changes nothing");
  assert.equal(lines(finish(start(["GPT"]), call, { status: "unresolved", round: 1, progress: { outcome: "yourTurn", openProblems: 0, voices: [] } }, 3))[0], "[yourTurn] | No agreement | Round 1 · Total 0:00", "the same sign as in the chat, and no number");

  const dims = [0, 999, 1000, 2000].map((later) => /** @type {any} */ (bandOf(start(["GPT"]), later)).box.steps[0].isDim);
  assert.deepEqual(dims, [false, false, true, false], "the sign in a terminal changes each second");

  const rows = (/** @type {string} */ name, /** @type {number} */ maxRows) => lines({ ...sampleOf(name, 1e6), since: 1e6 }, { maxRows }).length;
  assert.equal(rows("two", 6), 4, "a title and three steps");
  assert.equal(rows("two", 5), 3, "one row less: what comes next goes");
  assert.equal(lines({ ...sampleOf("reading", 1e6), since: 1e6 }, { maxRows: 5 }).some((x) => /1 done/.test(x)), false, "one step is not joined to one");

  for (const [width, long] of /** @type {[number, boolean][]} */ ([[57, false], [58, true]])) assert.equal(lines(start(["GPT"]), { width })[1].includes("writes"), long, `${width}`);

  assert.deepEqual(settingOf({ look: "minimal", isKnown: true }), { look: "minimal", isKnown: true });
  assert.deepEqual(["minimal", "dark", "tiny"].map(isWord), [true, true, false]);
  assert.deepEqual([lineOf("minimal"), lineOf("full"), allOf("minimal"), allOf("full")].map((x) => /^Look: minimal/.test(x)), [true, false, true, false]);
  assert.deepEqual(["full", "minimal"].map((look) => hintOf(look).split("/look ")[1]), ["minimal", "full"], "the hint names the way to the other look");
});

test("BAND27: a review that goes on in the background is followed by what its own reports say, and only forward", async () => {
  const { begin, finish, isHandedOver, brokenOff, landed, reportOf, bandOf } = await load(), S = { sessionId: "s" }, call = { action: "dispatch_peers", ...S };
  const step = (/** @type {string} */ status, /** @type {any} */ progress = {}, extra = {}) => ({ ...S, status, round: 1, progress, ...extra });
  const asking = finish(finish(null, { action: "init" }, { ...step("await_blind"), reviewers: ["GPT"] }, 0), { action: "record_blind", ...S }, step("await_peers"), 1000), reading = begin(asking, call, 2000);
  const found = step("await_adjudication", { voices: [{ name: "GPT", said: "objects", count: 2 }] }), rows = (/** @type {any} */ review) => text(bandOf(review, 200_000));

  const host = "words of the host about task k1ab", blocks = (/** @type {string} */ text_) => [{ type: "text", text: text_ }];
  for (const raw of [{ result: blocks(host) }, { result: { content: blocks(host) } }]) assert.equal(isHandedOver(raw), true);
  for (const raw of [{ result: blocks(JSON.stringify(found)) }, { result: "Error: too large" }, { result: blocks(host), isError: true }, { result: { content: blocks(host), isError: true } }, { result: blocks('{"cut') }, { result: [] }, { deny: "no" }, undefined]) assert.equal(isHandedOver(raw), false, JSON.stringify(raw));

  assert.deepEqual(reportOf("<result>{}</result>"), {});
  assert.equal(isHandedOver({ result: "", content: blocks(host) }), false);
  const envelope = (/** @type {any} */ result) => `<task-notification>\n<task-id>k1ab</task-id>\n<status>completed</status>\n<summary>any words</summary>\n<result>\n${typeof result === "string" ? result : JSON.stringify(result)}\n</result>\n</task-notification>`;
  const after = (/** @type {any} */ review, /** @type {any} */ result) => landed(review, reportOf(envelope(result)), 200_000);
  const checking = after(reading, found);
  assert.deepEqual(rows(checking).slice(2), ["done | GPT found 2 problems | 3:18", "[running] | Claude checks 2 problems | 0:00"]);
  assert.deepEqual(after(checking, found), checking, "a report that comes twice");
  const fixing = (/** @type {any} */ ruled) => step("await_revision", { round: 1, ruled });
  const ruledAgain = after(finish(checking, { action: "submit_adjudication", ...S }, fixing({ found: 2, fixed: 2 }), 3000), fixing({ found: 2, fixed: 0, rejected: 2 }));
  assert.equal(rows(ruledAgain).at(-1)?.startsWith("[running] | Claude prepares round 2"), true, "a changed ruling counts");
  assert.equal(after(reading, step("await_peers")), reading, "an older report never leads back");
  const second = finish(finish(checking, { action: "submit_adjudication", ...S }, step("await_revision", { round: 1, ruled: { found: 2, fixed: 2 } }), 3000), { action: "submit_revision", ...S }, { ...step("await_blind"), round: 2 }, 4000);
  assert.equal(after(second, found), second, "nor one of the round before");
  const agreed = { status: "converged", round: 1, progress: { outcome: "agreed", voices: [] } };
  assert.equal(after(reading, { ...agreed, sessionId: "t" }), reading, "another review");
  assert.equal(after(reading, { ...agreed, sessionId: "saved", loopSessionId: "t" }), reading);
  assert.equal(after(reading, { ...agreed, sessionId: "saved", loopSessionId: "s" }).end, "agreed", "a stored review ends under another name");
  const odd = { ...found, opinions: "<status>ok</status> </result> <task-id>x</task-id>" };
  assert.deepEqual(reportOf(envelope(odd)), odd, "a finding may hold any words");

  assert.equal(after(reading, step("unresolved", { outcome: "failed", voices: [] }, { error: "session-expired" })).end, "failed", "an end counts, also with an error");
  assert.equal(bandOf(after(reading, step("await_blind", {}, { error: "blind-outdated" })), 200_000), null, "nobody was asked");
  assert.equal(after(reading, step("await_adjudication", {}, { error: "dispatch-in-flight" })), reading);
  assert.equal(after(checking, step("await_adjudication", {}, { error: "step-failed" })), checking);
  const broken = brokenOff(reading, call, 3000);
  assert.equal(after(broken, found).step, "checking", "a call that was broken off can still report");
  assert.equal(after(null, found), null);
  for (const nothing of [undefined, "", "hello", "<result>{cut", "<result>{}</result>", "<result>7</result>"]) assert.equal(landed(reading, reportOf(nothing), 5), reading);
});

test("BAND28: an end is told with its own round and answer, and nothing that comes later changes it", async () => {
  const { begin, finish, brokenOff, landed, bandOf } = await load(), S = { sessionId: "s" }, call = { action: "dispatch_peers", ...S };
  const rows = (/** @type {any} */ review) => text(bandOf(review, review.since, { isOpen: true }));
  const voices = [{ name: "GPT", said: "objects", count: 2 }], silent = [{ name: "GPT", said: "silent", count: 0 }];
  const asking = finish(finish(null, { action: "init" }, { status: "await_blind", ...S, reviewers: ["GPT"] }, 0), { action: "record_blind", ...S }, { status: "await_peers", round: 1, progress: {} }, 1000);
  const open = { ...S, status: "unresolved", round: 1, progress: { round: 1, outcome: "yourTurn", openProblems: 2, voices } };

  const reading = begin(asking, call, 2000), broken = brokenOff(reading, call, 5000), late = landed(broken, open, 62_000);
  assert.deepEqual(rows(late), ["Review with GPT | Round 1 · Total 1:02", "done | Claude assessed the plan | 0:01", "done | GPT found 2 problems", "[yourTurn] | 2 points open"], "the answer, without a time that nobody measured");
  assert.deepEqual(rows(landed(broken, { ...open, status: "await_adjudication", progress: { round: 1, voices } }, 62_000))[2], "done | GPT found 2 problems");
  for (const later of [{ status: "unresolved", error: "session-expired", progress: { outcome: "failed", voices: [] } }, { status: "converged", round: 2, progress: { round: 2, outcome: "agreed", voices } }]) assert.equal(finish(late, { action: "submit_revision", ...S }, later, 90_000), late);

  let second = finish(reading, call, { status: "await_adjudication", round: 1, progress: { round: 1, voices: silent } }, 60_000);
  second = finish(second, { action: "submit_adjudication", ...S }, { status: "await_revision", round: 1, progress: { round: 1, voices: silent, ruled: {} } }, 60_000);
  second = finish(second, { action: "submit_revision", ...S }, { status: "await_blind", round: 2, progress: { round: 1 } }, 60_000);
  second = begin(finish(second, { action: "record_blind", ...S }, { status: "await_peers", round: 2, progress: { round: 1 } }, 60_000), call, 60_000);
  const timeless = finish(second, call, { status: "unresolved", round: 2, progress: { round: 1, outcome: "unclear", stopReason: "budget-exhausted", voices: silent } }, 60_000);
  assert.equal(text(bandOf(timeless, 60_000))[0], "[unclear] | No agreement | Round 1 · Total 1:00", "round 2 was never asked");
  const failed = finish(second, call, { status: "unresolved", round: 2, progress: { round: 1, outcome: "failed", stopReason: "budget-exhausted", voices: silent } }, 60_000);
  assert.equal(text(bandOf(failed, 60_000))[0], "[failed] | The review ended without a result | Round 1 · Total 1:00", "nobody was silent there");
  assert.deepEqual(rows(failed), ["Review with GPT | Round 1 · Total 1:00", "failed | Round 1 · GPT did not reply | 1:00", "[failed] | The review ended without a result"], "no step of a round that was never asked");
});
