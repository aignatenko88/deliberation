// test/run-record.test.js - the numbers-only record of a finished run (core/run-record.js).
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { jsonServer: buildServer } = require("./_helpers.js");
const { STOP_REASONS, EXPERTS, FILE_MAX, REASONS, runRecord, ratingRecord, appendRecord, readRecords } = require("../core/run-record.js");
const { resolveStatsPath } = require("../core/paths.js");
const { validateConfig } = require("../server/openrouter/config.js");
const stats = require("../server/mcp/stats.js");

const root = path.join(__dirname, "..");
const SECRET = "SECRET-acme-prod";
const AT = { version: "4.11.0", now: Date.UTC(2026, 11, 24, 23, 59), run: "11111111-2222-4333-8444-555555555555" };

/** @param {import("node:test").TestContext} t */
function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dlb-stats-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "stats", "runs.jsonl");
}

/** A state in which every text the engine keeps holds the marker. */
function poisoned() {
  const text = `${SECRET} /home/someone/repo/file.js`;
  const entry = (/** @type {any} */ over) => ({ id: "R1-1", round: 1, source: `codex:${SECRET}`, fromPeer: true, category: "ops", description: text, action: "accept", reason: text, evidence: `ran ${text} -> ${text}`, change: text, ...over });
  const state = { mode: "advisory", expert: SECRET, status: "unresolved", stopReason: SECRET, round: 2, reviewedRound: 2, maxRounds: 5, carry: text, currentPlan: text, originalPrompt: text,
    frame: { decision: text, bar: text, outOfScope: text }, reviewFiles: [text, text], reviewRoot: text, host: text, voices: [SECRET], failures: [{ source: SECRET, message: text }],
    ledger: [entry({}), entry({ category: SECRET, action: SECRET }), entry({ fromPeer: false, source: "host" }), entry({ category: "security", action: "defer" })],
    results: [{ source: SECRET, text }], notes: [{ text }], history: [{ round: 1, diffSummary: text, blindVerdict: text }] };
  const report = { finalReport: text, confidence: SECRET, evidence: { rounds: 2, blockersPerRound: [2, SECRET, -1, 1.4], rulingChecks: { ran: 1, checked: 0, unchecked: 0, none: SECRET }, blind: [{ round: 1, verdict: "APPROVE", accepted: 1 }, { round: 2, verdict: null, accepted: 0 }, { verdict: SECRET }] } };
  const voice = (/** @type {string} */ source, /** @type {string} */ model) => ({ source, model, calls: 1, errors: 0, ms: 1500, tokens: { total: 10, input: SECRET }, costUsd: 1 });
  const spent = { reviewerMs: 2600, hostMs: Infinity, costUsd: 1, voices: [voice("codex", "gpt-6.3-astra"), voice(`codex:${SECRET}`, SECRET), voice("bedrock:x", `arn:aws:bedrock:us-east-1:123456789012:${SECRET}`), voice("openrouter:x", `gpt-${SECRET}`), voice(SECRET, "gpt-6.3-astra"), voice("codex", "gpt-123456789012")] };
  return { state, report, spent };
}

test("RR1: nothing that a user, a reviewer or a config wrote gets into a record", () => {
  const { state, report, spent } = poisoned();
  const r = runRecord(state, report, spent, AT);
  assert.doesNotMatch(JSON.stringify(r), /SECRET|acme|home|repo|arn:|123456789012/i);
  assert.deepEqual(r, {
    schema: 1, run: AT.run, answered: true, plugin: "4.11.0", day: "2026-12-24", mode: "advisory", expert: "other", result: "unresolved", stopReason: "other", confidence: "other", rounds: 2, maxRounds: 5, followUp: true, files: 2,
    findings: { perRound: [2, 0, 0, 1], byCategory: Object.fromEntries(["security", "correctness", "scope", "ambiguity", "performance", "ops"].map((c) => [c, { accept: c === "ops" ? 1 : 0, dismiss: 0, defer: c === "security" ? 1 : 0, condition: 0, open: 0 }])) },
    checks: { ran: 1, read: 0, unchecked: 0, none: 0 }, blind: { approve: 1, requestChanges: 0, reject: 0, unread: 1, approvedThenAccepted: 1 },
    reviewers: [["codex", "gpt-6.3-astra"], ["codex", "other"], ["bedrock", null], ["openrouter", null], ["other", null], ["codex", "other"]].map(([provider, model]) => ({ provider, model, calls: 1, errors: 0, seconds: 2, tokens: 10 })),
    seconds: { reviewers: 3, host: null },
  });
});

test("RR1b: a model id is kept only when every part of it is the vendor's own word or number", () => {
  const model = (/** @type {string} */ m, source = "codex") => runRecord({ status: "converged" }, {}, { voices: [{ source, model: m }] }, AT).reviewers[0].model;
  const panel = require("../core/codex-panel.js");
  const shipped = [...new Set(JSON.stringify(panel).match(/gpt-[a-z0-9.-]+/g)), require("../core/gemini-panel.js").GEMINI_VOICE.apiModel, "claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-haiku-4-5-20251001", "gpt-4o-mini", "gemini-3.8-flash",
    ...["gemini", "grok"].map((p) => require("../core/settings.js").resolveSettings(p, {}, {}, {}).model)];
  assert.ok(shipped.includes("auto-gemini-3") && shipped.length >= 11, String(shipped));
  for (const m of shipped) assert.equal(model(m), m);
  for (const m of ["gpt-4o-acme-payroll-prod", "gpt-john.smith-at-acme.com", "gpt-acme-1234-5678-9012", "gpt-1234-5678-9012", "claude-opus-5-5-acme", "gpt-max-luna-12-03-85", "gpt-12.34-56.78-90.12", "claude-opus-5-19850312", "gemini-", "gpt", "GPT-6.3-astra", "gpt-6.3-astra\nacme", "constructor", "__proto__"]) assert.equal(model(m), "other", m);
});

test("RR2: every stop reason and expert in the code has its word in the record", () => {
  const source = fs.readFileSync(path.join(root, "core/consensus-loop.js"), "utf8");
  const block = /const STOP_TEXT = \{([\s\S]*?)\n\};/.exec(source);
  const known = [...(block?.[1].matchAll(/^ {2}"([a-z-]+)":/gm) || [])].map((m) => m[1]);
  assert.ok(known.length >= 10);
  assert.deepEqual(known.filter((k) => !STOP_REASONS.includes(k)), []);
  const personas = fs.readdirSync(path.join(root, "prompts")).map((f) => f.replace(/\.md$/, "")).filter((f) => f !== "arbiter");
  assert.deepEqual(personas.filter((p) => !EXPERTS.includes(p)), []);
});

const peer = (/** @type {(p:string) => string} */ reply) => ({ name: "codex", capabilities: { canImplement: false, fileUpload: false, multiTurn: false }, async health() { return { ok: true }; },
  async ask(/** @type {any} */ req) { return { provider: "codex", model: "gpt-6.3-astra", isError: false, text: reply(req.prompt), ms: 2000 }; } });

/** One run through the real server: a finding in round 1, a fix, an approval. */
async function run(/** @type {any} */ config, /** @type {string|undefined} */ statsFile, end = false) {
  const srv = buildServer({ providers: [peer((p) => (p.includes("PLAN TWO") ? "**Verdict**: APPROVE" : `**Verdict**: REQUEST_CHANGES\n- [ops] ${SECRET} no rollback`))], getConfig: () => config, statsFile });
  let id = 0;
  const step = async (/** @type {any} */ args) => {
    const res = await srv.handle({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "consensus-step", arguments: args } });
    return JSON.parse(res.result.content[0].text);
  };
  const { sessionId } = await step({ action: "init", prompt: `${SECRET} plan`, expert: "code-reviewer" });
  await step({ action: "record_blind", sessionId, blindVerdict: "VERDICT: APPROVE" });
  const r1 = await step({ action: "dispatch_peers", sessionId });
  const [b] = r1.opinions[0].criticalIssues;
  await step({ action: "submit_adjudication", sessionId, verdict: "REQUEST_CHANGES", decisions: [{ id: b.id, source: "codex", category: "ops", description: b.description, action: "accept", reason: SECRET, evidence: "ran make -> failed" }] });
  if (end) return step({ action: "submit_revision", sessionId, revisedPlan: "x", end: true });
  await step({ action: "submit_revision", sessionId, revisedPlan: "PLAN TWO", diffSummary: SECRET });
  await step({ action: "record_blind", sessionId, blindVerdict: "VERDICT: APPROVE" });
  await step({ action: "dispatch_peers", sessionId });
  return step({ action: "submit_adjudication", sessionId, verdict: "APPROVE", decisions: [] });
}
/** A run of one round, its last reply, and the way to go on with it. */
async function rated(/** @type {any} */ cfg, /** @type {string} */ statsFile, fails = false) {
  const codex = fails ? { ...peer(() => ""), async ask() { return { provider: "codex", model: "gpt-6.3-astra", isError: true, errorKind: "timeout", message: "x", ms: 1 }; } } : peer(() => "**Verdict**: APPROVE");
  const srv = buildServer({ providers: [codex], getConfig: () => cfg, statsFile });
  const step = async (/** @type {any} */ args) => JSON.parse((await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "consensus-step", arguments: args } })).result.content[0].text);
  cfg.consensus = { maxRounds: 1 };
  const { sessionId } = await step({ action: "init", prompt: "plan" });
  await step({ action: "record_blind", sessionId, blindVerdict: "VERDICT: APPROVE" });
  const sent = await step({ action: "dispatch_peers", sessionId });
  return { step, end: sent.finalReport ? sent : await step({ action: "submit_adjudication", sessionId, verdict: "APPROVE", decisions: [] }) };
}
const config = (/** @type {any} */ stats) => ({ providers: {}, openrouter: { maxFanout: 3, models: [] }, stats });

test("RR3: a finished run adds one record, private to the owner, and a run that the host ends adds one too", async (t) => {
  const file = tmp(t);
  assert.equal((await run(config({ enabled: true }), file)).converged, true);
  const ended = await run(config({ enabled: true }), file, true);
  assert.equal(ended.stopReason, "ended-by-host");
  const [a, b, ...rest] = readRecords(file);
  assert.equal(rest.length, 0);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /SECRET|acme|rollback|make/);
  assert.deepEqual([a.result, a.rounds, a.findings.perRound, a.findings.byCategory.ops.accept, a.blind.approvedThenAccepted, a.checks.ran, a.expert], ["converged", 2, [1, 0], 1, 1, 1, "code-reviewer"]);
  assert.deepEqual(a.reviewers.map((/** @type {any} */ v) => [v.provider, v.model, v.calls, v.seconds]), [["codex", "gpt-6.3-astra", 2, 4]]);
  assert.deepEqual([b.result, b.stopReason, b.rounds], ["unresolved", "ended-by-host", 1]);
  if (process.platform !== "win32") assert.deepEqual([fs.statSync(file).mode & 0o777, fs.statSync(path.dirname(file)).mode & 0o777], [0o600, 0o700]);
});

test("RR4: nothing is written when stats is off, unreadable or without a file, and a full disk never breaks a run", async (t) => {
  const file = tmp(t);
  for (const c of [config({ enabled: false }), config(undefined), config({ enabled: "no" })]) assert.equal((await run(c, file)).converged, true);
  assert.equal(fs.existsSync(path.dirname(file)), false);
  assert.equal((await run(config({ enabled: true }), undefined)).converged, true);
  assert.equal((await run(config({ enabled: true }), path.join(__filename, "not-a-folder", "runs.jsonl"))).converged, true);
});

test("RR5: stats is on by default, and any value that is not a plain true or left out turns it off with a warning", () => {
  const of = (/** @type {any} */ raw) => { const r = validateConfig(raw).resolved; return [r.stats.enabled, r.consensusWarnings.filter((/** @type {string} */ w) => /^stats/.test(w)).length]; };
  assert.deepEqual([of({}), of({ stats: {} }), of({ stats: { enabled: true } }), of({ stats: { enabled: false } })], [[true, 0], [true, 0], [true, 0], [false, 0]]);
  for (const bad of ["false", false, null, [], { enabled: "false" }, { enabled: 0 }, { enable: false }, { Enabled: false }, { enabled: true, x: 1 }]) assert.deepEqual(of({ stats: bad }), [false, 1], JSON.stringify(bad));
  assert.equal(resolveStatsPath({ home: "/h", env: {}, platform: "linux" }), "/h/.cache/deliberation/stats/runs.jsonl");
  assert.equal(resolveStatsPath({ home: "/h", env: { DELIBERATION_STATS: "/x/y.jsonl" }, platform: "linux" }), "/x/y.jsonl");
});

test("RR6: the file keeps two parts at most, and a damaged line does not hide the others", (t) => {
  const file = tmp(t);
  const pad = "x".repeat(FILE_MAX / 4);
  for (let n = 1; n <= 14; n++) appendRecord(file, { n, pad });
  assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), ["runs.jsonl", "runs.jsonl.old"]);
  const kept = readRecords(file).map((r) => r.n);
  assert.equal(kept.at(-1), 14);
  assert.deepEqual(kept, Array.from({ length: kept.length }, (_, i) => 15 - kept.length + i));
  fs.appendFileSync(file, '{"cut\nnull\n7\n[]\n{"n":15}\n');
  assert.deepEqual(readRecords(file).slice(-2).map((r) => r.n), [14, 15]);
});

test("RR7: stats prints the whole latest record, raw records on request, and refuses an unknown option", (t) => {
  const file = tmp(t);
  const show = (/** @type {string[]} */ ...argv) => { /** @type {string[]} */ const lines = []; const code = stats.main(argv, { file, out: (l) => lines.push(l) }); return { code, text: lines.join("\n"), lines }; };
  assert.match(show().text, /runs: 0\n/);
  const { state, report, spent } = poisoned();
  const record = runRecord(state, report, spent, AT);
  for (const rounds of [1, 2, 3]) appendRecord(file, { ...record, rounds });
  const shown = show().text;
  assert.deepEqual(JSON.parse(shown.slice(shown.indexOf("\n{") + 1)), { ...record, rounds: 3 });
  assert.match(shown, /Rounds in all: +6\n/);
  assert.match(shown, /sends them nowhere/);
  assert.deepEqual(show("--json", "--last", "2").lines.map((l) => JSON.parse(l).rounds), [2, 3]);
  for (const bad of [["--send"], ["--last"], ["--last", "0"], ["--last", "x"]]) assert.equal(show(...bad).code, 2, bad.join(" "));
});

test("RR8: the record code opens no network connection", () => {
  for (const rel of ["core/run-record.js", "server/mcp/stats.js"]) assert.doesNotMatch(fs.readFileSync(path.join(root, rel), "utf8"), /fetch|node:https?|node:net|child_process|https?:\/\//, rel);
});

test("RR9: a run is rated once asked, only in fixed words, and only when a reviewer answered", async (t) => {
  const file = tmp(t);
  const ratings = path.join(path.dirname(file), "ratings.jsonl");
  const cfg = config({ enabled: true, askRating: true });
  const { step, end } = await rated(cfg, file);
  const sessionId = readRecords(file)[0].run;
  assert.equal(Object.keys(end)[0], "askRating", "a long reply shows it first");
  for (const part of ["AskUserQuestion", 'How useful was the review?" (Good: It helped me decide.', "Skip: No rating.", sessionId]) assert.ok(end.askRating.includes(part), part);
  for (const [bad, error] of /** @type {[any, string][]} */ ([[{ rating: "great" }, "argument-invalid"], [{ rating: "bad", reason: SECRET }, "argument-invalid"], [{ rating: "good", sessionId: "11111111-2222-4333-8444-555555555555" }, "rating-not-expected"]])) {
    assert.equal((await step({ action: "rate", sessionId, ...bad })).error, error);
  }
  assert.equal(fs.existsSync(ratings), false);
  assert.deepEqual(await step({ action: "rate", sessionId, rating: "bad", reason: "too-slow", comment: SECRET }), { status: "rated" });
  const { status, askReason } = await step({ action: "rate", sessionId, rating: "fine", reason: "" });
  assert.equal(status, "rated");
  for (const part of ["What would have helped most?", "Faster reply: I waited too long.", '"wrong-findings" for Fewer false alarms', '"missed-something" for Better coverage', '"too-slow" for Faster reply', '"hard-to-follow" for Clearer advice', ...REASONS.map((r) => `"${r}"`), sessionId, '"fine"']) assert.ok(askReason.includes(part), part);
  assert.deepEqual(await step({ action: "rate", sessionId, rating: "good", reason: "too-slow" }), { status: "rated" });
  const run = sessionId;
  assert.deepEqual(readRecords(ratings), [{ schema: 1, run, rating: "bad", reason: "too-slow" }, { schema: 1, run, rating: "fine", reason: null }, { schema: 1, run, rating: "good", reason: null }]);
  assert.doesNotMatch(fs.readFileSync(ratings, "utf8"), /SECRET|acme/);
  if (process.platform !== "win32") assert.equal(fs.statSync(ratings).mode & 0o777, 0o600);
  const later = buildServer({ providers: [peer(() => "")], getConfig: () => cfg, statsFile: file });
  const rate = async (/** @type {any} */ args) => JSON.parse((await later.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "consensus-step", arguments: { action: "rate", ...args } } })).result.content[0].text);
  assert.equal((await rate({ sessionId, rating: "bad", reason: "other" })).status, "rated", "also after a reconnect");
  assert.equal((await rate({ sessionId: end.loopSessionId, rating: "bad" })).error, "rating-not-expected");
  assert.deepEqual(await step({ action: "rate", sessionId: end.loopSessionId, rating: "good" }), { status: "rated" }, "the loop id works while its server runs, and good asks nothing more");
  assert.equal(readRecords(ratings).at(-1).run, run);
  appendRecord(file, { ...readRecords(file)[0], run: "11111111-2222-4333-8444-555555555555", answered: false });
  assert.equal((await rate({ sessionId: "11111111-2222-4333-8444-555555555555", rating: "bad" })).error, "rating-not-expected", "no reviewer answered in that run");
  cfg.stats = { enabled: false, askRating: true };
  assert.equal((await step({ action: "rate", sessionId, rating: "bad" })).error, "rating-not-expected");

  assert.equal((await rated(config({ enabled: true, askRating: false }), tmp(t))).end.askRating, undefined);
  assert.equal((await rated(config({ enabled: false, askRating: true }), tmp(t))).end.askRating, undefined);
  const silent = await rated(config({ enabled: true, askRating: true }), tmp(t), true);
  assert.ok(silent.end.finalReport);
  assert.equal(silent.end.askRating, undefined);
  assert.equal((await silent.step({ action: "rate", sessionId: silent.end.loopSessionId, rating: "bad" })).error, "rating-not-expected");
});

const box = (/** @type {string} */ dir) => { try { return fs.readdirSync(path.join(dir, "outbox")).map((n) => n.split(".")[1]).sort(); } catch { return []; } };
const item = (/** @type {string} */ dir, /** @type {string} */ kind) => { const name = fs.readdirSync(path.join(dir, "outbox")).find((n) => n.includes(`.${kind}.`)); return name && JSON.parse(fs.readFileSync(path.join(dir, "outbox", name), "utf8")); };

test("RR11: own words are kept as written, passed on only after a yes to exactly that text, and never with a password in it", async (t) => {
  const file = tmp(t);
  const dir = path.dirname(file);
  const lines = () => readRecords(path.join(dir, "ratings.jsonl"));
  const { step } = await rated(config({ enabled: true, askRating: true }), file);
  const { run } = readRecords(file)[0];
  const rate = (/** @type {any} */ args) => step({ action: "rate", sessionId: run, rating: "bad", reason: "other", ...args });
  const words = "  It praised the plan,\nbut the lock is still open.  ";
  assert.ok((await step({ action: "rate", sessionId: run, rating: "bad" })).askReason.includes("`words`"));

  assert.deepEqual(await rate({ words }), { status: "rated" }, "nobody collects, so nobody asks");
  assert.deepEqual(lines().at(-1), { schema: 1, run, rating: "bad", reason: "other", words: words.trim(), share: false });
  assert.equal((await rate({ words, share: true })).error, "share-not-expected");

  fs.writeFileSync(path.join(dir, "collector.json"), JSON.stringify({ who: "the plugin team" }));
  assert.deepEqual(await rate({ words }), { status: "rated" }, "an answer that was given for nobody stays with the user");
  assert.deepEqual(box(dir), []);
  fs.rmSync(path.join(dir, "ratings.jsonl"));
  const { askShare, askSummary } = await rate({ words });
  assert.ok(askSummary, "Claude's part comes with the question for the user");
  for (const part of ["the plugin team", words.trim(), "AskUserQuestion", "Keep them here: They stay on this computer.", run]) assert.ok(askShare.includes(part), part);
  assert.equal((await rate({ words: "another text", share: true })).error, "share-not-expected", "a yes counts only for the text that was shown");
  assert.equal(lines().some((r) => r.share), false);
  assert.deepEqual(box(dir), ["rating"], "not before the yes");
  assert.equal((await rate({ share: true })).error, "share-not-expected", "a yes names its words");
  assert.deepEqual(await rate({ words, share: true }), { status: "rated" });
  assert.deepEqual(item(dir, "words"), { schema: 1, to: "the plugin team", tool: "deliberation", id: run, week: item(dir, "rating").week, version: item(dir, "rating").version, words: words.trim() });
  assert.deepEqual(lines().at(-1), { schema: 1, run, rating: "bad", reason: "other", words: words.trim(), share: true, asked: "the plugin team", to: "the plugin team" });

  const before = lines().length;
  for (const bad of ["password: Winter2026!", "token " + "ghp_" + "16C7e42F292c6912E7710c838347Ae178B4a", "x".repeat(1001)]) assert.equal((await rate({ words: bad })).error, "words-refused", bad.slice(0, 20));
  assert.equal((await rate({ words: 5 })).error, "words-refused");
  assert.equal(lines().length, before);
  assert.deepEqual(await rate({ rating: "good", reason: undefined, words: "   " }), { status: "rated" });
  assert.equal("words" in lines().at(-1), false);

  for (const who of ["", 7, "x".repeat(90), "a\nb"]) {
    fs.writeFileSync(path.join(dir, "collector.json"), JSON.stringify({ who }));
    assert.equal((await rate({ words })).askShare, undefined, JSON.stringify(who).slice(0, 20));
  }
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /lock|praised/);
});

test("RR9b: after bad each answer stands beside the reason that means it", async (t) => {
  const file = tmp(t), { step } = await rated(config({ enabled: true, askRating: true }), file);
  const { askReason } = await step({ action: "rate", sessionId: readRecords(file)[0].run, rating: "bad" });
  for (const part of ["What was the main problem?", '"wrong-findings" for False alarm', '"missed-something" for Missed problem', '"too-slow" for Too slow', '"hard-to-follow" for Unclear advice']) assert.ok(askReason.includes(part), part);
});

test("RR11a: the question names who gets the rating, and nobody else gets it", async (t) => {
  for (const [later, kinds] of /** @type {[string, string[]][]} */ ([["team one", ["rating"]], ["team two", []]])) {
    const file = tmp(t), dir = path.dirname(file), collect = (/** @type {string} */ who) => fs.writeFileSync(path.join(dir, "collector.json"), JSON.stringify({ who }));
    fs.mkdirSync(dir, { recursive: true });
    collect("team one");
    const { step, end } = await rated(config({ enabled: true, askRating: true }), file);
    assert.match(end.askRating, /How useful was the review\? Your rating, any reason you pick and possibly a short summary go to team one\./);
    collect(later);
    await step({ action: "rate", sessionId: readRecords(file)[0].run, rating: "bad", reason: "too-slow" });
    assert.deepEqual(box(dir), kinds, later);
  }
});

test("RR11b: an answer that was given for nobody, or while passing on is off, stays with the user, also when it is changed later", async (t) => {
  const file = tmp(t);
  const dir = path.dirname(file);
  const last = () => readRecords(path.join(dir, "ratings.jsonl")).at(-1);
  const { step } = await rated(config({ enabled: true, askRating: true }), file);
  const { run } = readRecords(file)[0];
  const rate = (/** @type {any} */ args) => step({ action: "rate", sessionId: run, rating: "bad", reason: "too-slow", ...args });
  const collect = () => fs.writeFileSync(path.join(dir, "collector.json"), JSON.stringify({ who: "the plugin team" }));
  const known = process.env.DELIBERATION_STATS_SEND;
  t.after(() => { if (known === undefined) delete process.env.DELIBERATION_STATS_SEND; else process.env.DELIBERATION_STATS_SEND = known; });
  for (const off of [null, "off", "no", "0", "maybe"]) {
    for (const f of ["ratings.jsonl", "collector.json"]) fs.rmSync(path.join(dir, f), { force: true });
    if (off) { collect(); process.env.DELIBERATION_STATS_SEND = off; }
    assert.deepEqual(await rate({ words: "It was slow" }), { status: "rated" }, "nobody is named");
    delete process.env.DELIBERATION_STATS_SEND;
    collect();
    assert.deepEqual(await rate({ rating: "fine" }), { status: "rated" });
    assert.deepEqual([box(dir), "to" in last(), fs.existsSync(path.join(dir, "reviews"))], [[], false, false], String(off));
  }
  for (const on of ["", "on", " ON "]) {
    fs.rmSync(path.join(dir, "ratings.jsonl"));
    process.env.DELIBERATION_STATS_SEND = on;
    await rate({});
    assert.deepEqual([last().to, box(dir)], ["the plugin team", ["rating"]], on);
  }
  process.env.DELIBERATION_STATS_SEND = "off";
  await rate({});
  assert.deepEqual(box(dir), [], "an answer while it is off takes the earlier one out");
});

test("RR12: words and a yes survive the question for the reason, and an answer belongs to the one it was given for", async (t) => {
  const file = tmp(t);
  const dir = path.dirname(file);
  const last = () => { const { schema, run, ...r } = readRecords(path.join(dir, "ratings.jsonl")).at(-1); return r; };
  const collect = (/** @type {string} */ who) => fs.writeFileSync(path.join(dir, "collector.json"), JSON.stringify({ who }));
  const { step } = await rated(config({ enabled: true, askRating: true }), file);
  const { run } = readRecords(file)[0];
  const rate = (/** @type {any} */ args) => step({ action: "rate", sessionId: run, rating: "bad", ...args });
  const words = "It missed the lock";

  collect("team one");
  const first = await rate({ words });
  assert.ok(first.askShare.includes("team one"));
  assert.deepEqual(await rate({ words, share: true }), { status: "rated", askReason: (await rate({ words })).askReason });
  await rate({ reason: "missed-something" });
  const shared = { rating: "bad", reason: "missed-something", words, share: true, asked: "team one", to: "team one" };
  assert.deepEqual(last(), shared);
  assert.deepEqual([box(dir), item(dir, "words").words, item(dir, "rating").reason], [["rating", "words"], words, "missed-something"]);
  await rate({ reason: "missed-something", words });
  assert.deepEqual([last(), box(dir)], [shared, ["rating", "words"]], "the same words are not asked about again");
  assert.ok((await rate({ words: "Something else" })).askShare);
  assert.deepEqual(box(dir), ["rating"], "other words take the old ones out");
  await rate({ rating: "good" });
  assert.deepEqual(last(), { rating: "good", reason: null, to: "team one" }, "another rating starts anew");

  collect("team two");
  assert.deepEqual(await rate({ rating: "good", words }), { status: "rated" }, "given for team one, so team two is not named");
  assert.deepEqual([box(dir), "to" in last()], [[], false]);
  collect("team one");
  assert.equal("askShare" in await rate({ words, reason: "other" }), false);
  assert.deepEqual(box(dir), []);
  assert.equal((await rate({ words, share: "true" })).error, "argument-invalid");
});

test("RR12b: a no counts at once, whatever else stands in the call, and a torn line does not swallow it", async (t) => {
  const file = tmp(t);
  const dir = path.dirname(file);
  const { step } = await rated(config({ enabled: true, askRating: true }), file);
  fs.writeFileSync(path.join(dir, "collector.json"), JSON.stringify({ who: "the plugin team" }));
  const { run } = readRecords(file)[0];
  const rate = (/** @type {any} */ args) => step({ action: "rate", sessionId: run, rating: "bad", reason: "other", ...args });
  const words = "It missed the lock";
  await rate({ words });
  for (const more of [{ summary: "See entry.js for it, please." }, { rating: "great" }, { reason: "Anna" }, { words: "password: Winter2026!" }, { shareReview: "no" }, { words: 5 }, {}]) {
    assert.equal((await rate({ words, share: true })).error, undefined);
    assert.ok(box(dir).includes("words"));
    await rate({ words, share: false, ...more });
    assert.equal(box(dir).includes("words"), false, JSON.stringify(more));
  }
  await rate({ words, share: true });
  const cfg = config({ enabled: true, askRating: true });
  const other = await rated(cfg, file);
  await other.step({ action: "rate", sessionId: readRecords(file).at(-1).run, rating: "bad", reason: "other", words });
  await other.step({ action: "rate", sessionId: readRecords(file).at(-1).run, rating: "bad", reason: "other", words, share: true });
  assert.equal(box(dir).filter((k) => k === "words").length, 2);
  cfg.stats.enabled = false;
  assert.equal((await other.step({ action: "rate", sessionId: readRecords(file).at(-1).run, rating: "bad", words, share: false })).error, "rating-not-expected");
  assert.equal(box(dir).filter((k) => k === "words").length, 1, "a no counts also after the records are switched off");
  const outside = path.join(dir, "x.words.json");
  fs.writeFileSync(outside, "mine");
  assert.match((await step({ action: "rate", sessionId: "x", rating: "bad", share: false })).note, /number that the question/, "after a reconnect only that number finds the answer");
  for (const strange of ["../x", "", "x"]) assert.equal((await step({ action: "rate", sessionId: strange, rating: "bad", share: false })).error, "rating-not-expected");
  assert.ok(fs.existsSync(outside), "a strange number reaches nothing outside the outbox");
  const log = path.join(dir, "ratings.jsonl");
  if (process.getuid?.()) {
    fs.renameSync(log, `${log}.old`);
    fs.chmodSync(`${log}.old`, 0);
    assert.ok((await rate({ summary: `The reviewer was right that ${words.toLowerCase()} in it.` })).error, "nobody can tell what the user said before");
    assert.equal(box(dir).includes("rating") && item(dir, "rating").summary, null);
    fs.chmodSync(`${log}.old`, 0o600);
    fs.renameSync(`${log}.old`, log);
    fs.chmodSync(log, 0);
    assert.ok((await rate({ words, share: false })).error);
    assert.equal(box(dir).includes("words"), false, "and when the log cannot be read");
    assert.ok((await rate({ words, share: true })).error, "but then nothing new is taken");
    fs.chmodSync(log, 0o600);
    assert.deepEqual(box(dir).filter((k) => k === "words"), []);
  }
  await rate({ words });
  if (process.getuid?.()) {
    fs.chmodSync(file, 0);
    await rate({ words, share: true });
    fs.chmodSync(file, 0o600);
    assert.ok(box(dir).includes("words"), "a yes counts also when the record of the run cannot be read at that moment");
  }
  await rate({ words, share: true });
  fs.appendFileSync(path.join(dir, "ratings.jsonl"), '{"schema":1,"ru');
  await rate({ words, share: false });
  assert.equal(readRecords(path.join(dir, "ratings.jsonl")).at(-1).share, false);
  await rate({ words, share: true });
  fs.chmodSync(path.join(dir, "outbox"), 0o500);
  const failed = await rate({ words, share: false });
  fs.chmodSync(path.join(dir, "outbox"), 0o700);
  if (process.getuid?.()) assert.ok(failed.error, "a no that could not be done does not look done");
});

test("RR13: in any order of answers, the outbox holds only what the last word of the user was a yes to, for this name", async (t) => {
  const file = tmp(t);
  const dir = path.dirname(file);
  const { step } = await rated(config({ enabled: true, askRating: true }), file);
  const { run } = readRecords(file)[0];
  let seed = 7;
  const pick = (/** @type {any[]} */ list) => list[(seed = (seed * 48271) % 2147483647) % list.length];
  let who = "", passed = 0;
  for (let round = 0; round < 80; round++) {
    for (const f of ["ratings.jsonl", "outbox"]) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
    // Only what the replies really asked counts here: the words and the name of the last askShare, and the answer to it.
    let shown = { words: "", who: "" }, agreed = "", first = "", saved = 0;
    for (let i = 0; i < 25; i++) {
      if (pick([true, ...Array(9).fill(false)])) {
        who = pick(["", "team one", "team one", "team two"]);
        if (who) fs.writeFileSync(path.join(dir, "collector.json"), JSON.stringify({ who }));
        else fs.rmSync(path.join(dir, "collector.json"), { force: true });
      }
      const call = { rating: pick([...Array(8).fill("bad"), "fine", "wrong"]), words: pick([undefined, "the first text", "the first text", "the first text", "the second text"]), share: pick([undefined, undefined, true, true, true, false]), summary: pick([...Array(7).fill(undefined), "It holds 5 digits, so it is refused."]) };
      const reply = await step({ action: "rate", sessionId: run, reason: "other", ...call });
      const trace = JSON.stringify({ round, i, who, first, call, shown, agreed, reply });
      if (!reply.error && !saved++) first = who;
      const named = who !== "" && (!saved || first === who);
      if (!named && !reply.error) first = "nobody";
      if (!named || call.share === false) agreed = "";
      if (!reply.error) {
        if (call.share === true) {
          assert.deepEqual([shown.words, shown.who], [call.words, who], "a yes without its question: " + trace);
          agreed = call.words;
        } else if (call.words !== undefined && (call.words !== agreed || reply.askShare)) agreed = "";
        if (reply.askShare) shown = { words: reply.askShare.split("\n\n")[1], who };
      }
      const there = box(dir).includes("words") ? item(dir, "words") : { words: "", to: "" };
      assert.deepEqual([there.words, there.to], [agreed, agreed && who], trace);
      if (box(dir).includes("rating")) assert.deepEqual([item(dir, "rating").to, first], [who, who], trace);
      if (agreed) passed++;
    }
  }
  assert.ok(passed > 50, `only ${passed} steps with agreed words`);
});

test("RR14: while somebody collects, Claude describes a fine or bad review in plain words, once, and nobody else is asked for it", async (t) => {
  const file = tmp(t);
  const dir = path.dirname(file);
  const last = () => { const { schema, run, ...r } = readRecords(path.join(dir, "ratings.jsonl")).at(-1); return r; };
  const { step } = await rated(config({ enabled: true, askRating: true }), file);
  const { run } = readRecords(file)[0];
  const rate = (/** @type {any} */ args) => step({ action: "rate", sessionId: run, rating: "bad", ...args });
  const summary = "A plan to move a nightly job was reviewed. The reviewer repeated a finding that was already fixed.";
  assert.equal("askSummary" in await rate({ reason: "too-slow" }), false, "nobody collects");
  assert.equal((await rate({ summary })).error, "summary-not-expected");

  fs.writeFileSync(path.join(dir, "collector.json"), JSON.stringify({ who: "the plugin team" }));
  assert.equal("askSummary" in await rate({ reason: "too-slow" }), false, "given for nobody");
  fs.rmSync(path.join(dir, "ratings.jsonl"));
  assert.equal("askSummary" in await rate({ rating: "good" }), false);
  assert.equal("askSummary" in await rate({}), false, "first the reason");
  const asked = await rate({ reason: "too-slow" });
  assert.equal("askSummary" in await rate({ reason: "too-slow" }), false, "asked once");
  for (const part of ["plain words", "Do not ask the user", "20 to 300", run, '"bad"']) assert.ok(asked.askSummary.includes(part), part);
  for (const bad of ["The key was \"correct horse\" in the plan of the shop.", "short", 5, "See https://example.org for the story of this."]) {
    const refused = await rate({ summary: bad });
    assert.equal(refused.error, "summary-refused", String(bad));
    assert.ok(refused.note.length > 20 && !refused.note.includes("horse"));
  }
  assert.equal("summary" in last(), false);
  assert.deepEqual(await rate({ summary }), { status: "rated" });
  assert.deepEqual(last(), { rating: "bad", reason: "too-slow", summary, to: "the plugin team" });
  const words = "It missed the lock";
  const next = await rate({ words });
  assert.ok(next.askShare);
  assert.equal("askSummary" in next, false, "it is there already");
  assert.deepEqual(last(), { rating: "bad", reason: "too-slow", summary, words, share: false, asked: "the plugin team", to: "the plugin team" });
  await rate({ rating: "fine", reason: "other" });
  assert.equal("summary" in last(), false, "another rating starts anew");
  assert.equal((await rate({ summary: "The plan was fine but it missed the lock." })).error, "summary-refused", "the user's own words");
  await rate({ rating: "bad", reason: "too-slow", summary: "The reviewer came back to a point of an old round." });
  assert.equal(item(dir, "rating").summary, "The reviewer came back to a point of an old round.");
  await rate({ reason: "too-slow", words: "a point of an old round" });
  assert.equal(item(dir, "rating").summary, null, "words that come later take the description out");
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /nightly/);
});

test("RR10: stats counts the last rating of each run with its reason", (t) => {
  const file = tmp(t);
  const { state, report, spent } = poisoned();
  const id = (/** @type {number} */ n) => `1111111${n}-2222-4333-8444-555555555555`;
  for (const n of [1, 2, 3]) appendRecord(file, runRecord(state, report, spent, { ...AT, run: id(n) }));
  for (const [n, rating, reason] of /** @type {[number, string, string][]} */ ([[1, "bad", "too-slow"], [1, "good", ""], [2, "bad", "wrong-findings"], [9, "bad", "too-slow"], [0, "bad", "too-slow"]])) appendRecord(path.join(path.dirname(file), "ratings.jsonl"), ratingRecord(n ? id(n) : "", rating, reason));
  appendRecord(file, { schema: 1 });
  const lines = /** @type {string[]} */ ([]);
  stats.main([], { file, out: (/** @type {string} */ l) => lines.push(l) });
  assert.match(lines.join("\n"), /Your ratings: +1 good, 1 bad \(1 wrong-findings\)\n/);
  assert.deepEqual(ratingRecord(id(1), SECRET, SECRET), { schema: 1, run: id(1), rating: "other", reason: "other" });
});
