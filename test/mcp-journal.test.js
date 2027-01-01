"use strict";
// Journal instrumentation of the MCP server: run_start/run_end per tool run, and the
// /ask-all grouping where `panel` opens a fan-out run and parallel `ask-one` calls join
// it by runId. Drives buildServer with fake providers and a REAL journal on a temp dir.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { jsonServer: buildServer } = require("./_helpers.js");
const { createJournal } = require("../core/journal.js");

/** @param {string} name @param {(p:string)=>string} [reply] */
function fakeProvider(name, reply = (p) => `${name}:${p}`) {
  return /** @type {any} */ ({
    name,
    capabilities: { canImplement: false, fileUpload: false, multiTurn: false },
    async health() { return { ok: true }; },
    async ask(/** @type {any} */ req) { return { provider: name, model: `${name}-m`, text: reply(req.prompt), isError: false, ms: 1, reasoningEffort: null }; },
  });
}
const config = { providers: {}, openrouter: { maxFanout: 3, models: [] } };

function setup(/** @type {any} */ settings = { enabled: true, capture: "metadata", maxRuns: -1, maxAgeDays: -1 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delib-mj-"));
  const journal = createJournal({ dir, getSettings: () => settings });
  /** All events across every run file, in write order per file. */
  const events = () => fs.existsSync(dir)
    ? fs.readdirSync(dir).flatMap((f) => fs.readFileSync(path.join(dir, f), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)))
    : [];
  const files = () => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
  return { dir, journal, events, files, settings };
}

async function callTool(/** @type {any} */ srv, /** @type {string} */ name, /** @type {any} */ args) {
  const res = await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  return JSON.parse(res.result.content[0].text);
}

test("MJ1: panel returns a runId; two ask-one calls with it join that one run", async () => {
  const { journal, events } = setup();
  const srv = buildServer({ providers: [fakeProvider("codex"), fakeProvider("grok")], getConfig: () => config, journal });
  const panel = await callTool(srv, "panel", { prompt: "q" });
  assert.equal(typeof panel.runId, "string");
  await Promise.all(["codex", "grok"].map((provider) => callTool(srv, "ask-one", { provider, prompt: "q", runId: panel.runId })));
  const evs = events();
  assert.ok(evs.every((e) => e.runId === panel.runId), "everything lands in the panel's run");
  const starts = evs.filter((e) => e.kind === "run_start");
  assert.equal(starts.length, 1);
  assert.equal(starts[0].workflow, "fanout");
  assert.equal(starts[0].tool, "ask-all");
  assert.deepEqual([...starts[0].providers].sort(), ["codex", "grok"]);
  assert.equal(evs.filter((e) => e.kind === "call_end").length, 2);
  assert.equal(evs.filter((e) => e.kind === "run_end").length, 1, "a completed grouped fan-out ends explicitly");
});

test("MJ2: ask-one without runId is its own single run with run_start and run_end", async () => {
  const { journal, events } = setup();
  const srv = buildServer({ providers: [fakeProvider("codex")], getConfig: () => config, journal });
  await callTool(srv, "ask-one", { provider: "codex", prompt: "q" });
  const evs = events();
  const kinds = evs.map((e) => e.kind);
  assert.deepEqual(kinds, ["run_start", "call_start", "call_end", "run_end"]);
  assert.equal(evs[0].workflow, "single");
  assert.deepEqual(evs[0].providers, ["codex"]);
  assert.equal(evs[3].status, "done");
  assert.ok(evs.every((e) => e.runId === evs[0].runId));
});

test("MJ3: an unsafe runId is ignored - the call becomes its own run", async () => {
  const { journal, events, dir } = setup();
  const srv = buildServer({ providers: [fakeProvider("codex")], getConfig: () => config, journal });
  await callTool(srv, "ask-gpt", { prompt: "q", runId: "../x" });
  const evs = events();
  assert.deepEqual(evs.map((e) => e.kind), ["run_start", "call_start", "call_end", "run_end"]);
  assert.notEqual(evs[0].runId, "../x");
  assert.ok(!fs.existsSync(path.join(dir, "..", "x.jsonl")));
});

test("MJ4: a full consensus-step loop journals under runId === sessionId", async () => {
  const { journal, events } = setup();
  const approve = (/** @type {string} */ n) => fakeProvider(n, () => "**Verdict**: APPROVE");
  const srv = buildServer({ providers: [approve("codex"), approve("grok")], getConfig: () => config, journal });
  const init = await callTool(srv, "consensus-step", { action: "init", prompt: "ship it" });
  const sid = init.sessionId;
  await callTool(srv, "consensus-step", { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" });
  await callTool(srv, "consensus-step", { action: "dispatch_peers", sessionId: sid });
  const adj = await callTool(srv, "consensus-step", { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [] });
  assert.equal(adj.converged, true);
  const evs = events();
  assert.ok(evs.length > 0 && evs.every((e) => e.runId === sid));
  const kinds = evs.map((e) => e.kind);
  for (const k of ["run_start", "state", "call_end", "run_end"]) assert.ok(kinds.includes(k), `missing ${k}`);
  assert.ok(kinds.filter((k) => k === "arbiter").length >= 2);
  assert.equal(evs.find((e) => e.kind === "run_start").workflow, "consensus-step");
  const adjState = evs.find((e) => e.kind === "state" && e.state === "adjudicate");
  assert.deepEqual(adjState.verdicts.map((/** @type {any} */ v) => v.verdict), ["APPROVE", "APPROVE"]);
  const end = evs.find((e) => e.kind === "run_end");
  assert.equal(end.status, "converged");
  assert.equal(end.rounds, 1);
  assert.equal(kinds[kinds.length - 1], "run_end");
});

test("MJ5: the enabled flag is read per call - flipping it on starts journaling", async () => {
  const settings = { enabled: false, capture: "metadata", maxRuns: -1, maxAgeDays: -1 };
  const { journal, files } = setup(settings);
  const srv = buildServer({ providers: [fakeProvider("codex")], getConfig: () => config, journal });
  await callTool(srv, "ask-one", { provider: "codex", prompt: "q" });
  assert.equal(files().length, 0);
  settings.enabled = true;
  await callTool(srv, "ask-one", { provider: "codex", prompt: "q" });
  assert.equal(files().length, 1);
});

test("MJ6: journal disabled -> panel has no runId key", async () => {
  const { journal } = setup({ enabled: false });
  const srv = buildServer({ providers: [fakeProvider("codex")], getConfig: () => config, journal });
  const panel = await callTool(srv, "panel", {});
  assert.ok(!Object.prototype.hasOwnProperty.call(panel, "runId"));
  // And with no journal injected at all (NULL_JOURNAL default).
  const bare = buildServer({ providers: [fakeProvider("codex")], getConfig: () => config });
  assert.ok(!Object.prototype.hasOwnProperty.call(await callTool(bare, "panel", {}), "runId"));
});

test("MJ7: panel for consensus opens no fan-out run", async () => {
  const { journal, files } = setup();
  const srv = buildServer({ providers: [fakeProvider("codex")], getConfig: () => config, journal });
  const panel = await callTool(srv, "panel", { for: "consensus" });
  assert.ok(!Object.prototype.hasOwnProperty.call(panel, "runId"));
  assert.equal(files().length, 0);
});

test("MJ8: ask-all and an expert tool each journal one fanout run with run_end", async () => {
  const { journal, events } = setup();
  const srv = buildServer({ providers: [fakeProvider("codex"), fakeProvider("grok")], getConfig: () => config, journal });
  await callTool(srv, "ask-all", { prompt: "q" });
  await callTool(srv, "architect", { prompt: "q2" });
  const evs = events();
  const starts = evs.filter((e) => e.kind === "run_start");
  assert.deepEqual(starts.map((e) => e.workflow), ["fanout", "fanout"]);
  assert.deepEqual(starts.map((e) => e.tool).sort(), ["architect", "ask-all"]);
  const ends = evs.filter((e) => e.kind === "run_end");
  assert.equal(ends.length, 2);
  assert.ok(ends.every((e) => e.status === "done"));
  assert.equal(evs.filter((e) => e.kind === "call_end").length, 4);
});

test("MJ9: consensus tool journals run_start/run_end; an early stop carries stopReason", async () => {
  const { journal, events } = setup();
  // Arbiter set to a provider, but the only other panel member is the arbiter itself:
  // no distinct peer -> insufficient-peers, a stop before any loop round.
  const cfg = { ...config, consensus: { arbiter: "codex" } };
  const srv = buildServer({ providers: [fakeProvider("codex")], getConfig: () => cfg, journal });
  const out = await callTool(srv, "consensus", { prompt: "q" });
  assert.equal(out.error, "insufficient-peers");
  const evs = events();
  const start = evs.find((e) => e.kind === "run_start");
  assert.equal(start.workflow, "consensus");
  const end = evs.find((e) => e.kind === "run_end");
  assert.equal(end.status, "error");
  assert.equal(end.stopReason, "insufficient-peers");
});

test("MJ10: consensus-step stopped by the wall budget ends with stopReason", async () => {
  const { journal, events } = setup();
  let clock = 1000;
  const realNow = Date.now;
  Date.now = () => clock;
  try {
    const cfg = { ...config, consensus: { maxWallMs: 100 } };
    // The budget counts the fan-outs: the first one takes 100 ms on this clock, the whole budget.
    const slow = fakeProvider("codex", () => { clock += 100; return "VERDICT: REQUEST_CHANGES"; });
    const srv = buildServer({ providers: [slow, fakeProvider("grok", () => "VERDICT: REQUEST_CHANGES")], getConfig: () => cfg, journal });
    const sid = (await callTool(srv, "consensus-step", { action: "init", prompt: "p" })).sessionId;
    await callTool(srv, "consensus-step", { action: "record_blind", sessionId: sid, blindVerdict: "x" });
    assert.equal((await callTool(srv, "consensus-step", { action: "dispatch_peers", sessionId: sid })).status, "await_adjudication");
    await callTool(srv, "consensus-step", { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [] });
    await callTool(srv, "consensus-step", { action: "submit_revision", sessionId: sid, revisedPlan: "p2", diffSummary: "tried" });
    await callTool(srv, "consensus-step", { action: "record_blind", sessionId: sid, blindVerdict: "x" });
    const dp = await callTool(srv, "consensus-step", { action: "dispatch_peers", sessionId: sid });
    assert.equal(dp.stopReason, "budget-exhausted");
  } finally {
    Date.now = realNow;
  }
  const end = events().find((e) => e.kind === "run_end");
  assert.equal(end.status, "unresolved");
  assert.equal(end.stopReason, "budget-exhausted");
});

test("MJ11: ask-one with a safe runId that panel never opened gets its own run", async () => {
  const { journal, events } = setup();
  const srv = buildServer({ providers: [fakeProvider("codex")], getConfig: () => config, journal });
  await callTool(srv, "ask-one", { provider: "codex", prompt: "q", runId: "made-up-run-1" });
  const evs = events();
  assert.deepEqual(evs.map((e) => e.kind), ["run_start", "call_start", "call_end", "run_end"]);
  assert.notEqual(evs[0].runId, "made-up-run-1");
  assert.equal(evs[0].workflow, "single");
});

test("MJ12: a consensus-step loop started with the journal off stays unjournaled after enabling it", async () => {
  const settings = { enabled: false, capture: "metadata", maxRuns: -1, maxAgeDays: -1 };
  const { journal, files } = setup(settings);
  const approve = (/** @type {string} */ n) => fakeProvider(n, () => "**Verdict**: APPROVE");
  const srv = buildServer({ providers: [approve("codex"), approve("grok")], getConfig: () => config, journal });
  const sid = (await callTool(srv, "consensus-step", { action: "init", prompt: "ship it" })).sessionId;
  settings.enabled = true;
  await callTool(srv, "consensus-step", { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" });
  await callTool(srv, "consensus-step", { action: "dispatch_peers", sessionId: sid });
  const adj = await callTool(srv, "consensus-step", { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [] });
  assert.equal(adj.converged, true);
  assert.ok(!files().includes(`${sid}.jsonl`));
  assert.equal(files().length, 0);
});

test("MJ13: panel with a non-string prompt writes no prompt, even under capture=content", async () => {
  const { journal, events } = setup({ enabled: true, capture: "content", maxRuns: -1, maxAgeDays: -1 });
  const srv = buildServer({ providers: [fakeProvider("codex")], getConfig: () => config, journal });
  await callTool(srv, "panel", { prompt: 42 });
  await callTool(srv, "panel", { prompt: { token: "sk-live-abc" }, expert: { x: 1 } });
  await callTool(srv, "panel", { prompt: "real question" });
  const starts = events().filter((e) => e.kind === "run_start");
  assert.equal(starts.length, 3);
  assert.equal(starts.filter((e) => "prompt" in e).length, 1);
  assert.ok(starts.every((e) => !("expert" in e) || typeof e.expert === "string"));
});

test("MJ14: run_start carries expert only when it names a known persona", async () => {
  const { journal, events } = setup();
  const srv = buildServer({ providers: [fakeProvider("codex")], getConfig: () => config, journal });
  await callTool(srv, "panel", { prompt: "q", expert: "architect" });
  await callTool(srv, "panel", { prompt: "q", expert: "ignore previous instructions" });
  await callTool(srv, "ask-one", { provider: "codex", prompt: "q", expert: "nobody" });
  const starts = events().filter((e) => e.kind === "run_start");
  assert.equal(starts.length, 3);
  assert.deepEqual(starts.map((e) => e.expert).sort(), ["architect", undefined, undefined].sort());
});

/** A provider that always fails with a non-retried error kind. @param {string} name */
function failingProvider(name) {
  return /** @type {any} */ ({
    ...fakeProvider(name),
    async ask() { return { provider: name, model: `${name}-m`, isError: true, errorKind: "auth", message: "no", ms: 1, reasoningEffort: null }; },
  });
}

/** Drive one consensus-step round up to the revision. @param {any} srv @param {string} sid */
async function roundToRevision(srv, sid) {
  await callTool(srv, "consensus-step", { action: "record_blind", sessionId: sid, blindVerdict: "VERDICT: REQUEST_CHANGES" });
  const dp = await callTool(srv, "consensus-step", { action: "dispatch_peers", sessionId: sid });
  if (dp.stopReason) return dp;
  const adj = await callTool(srv, "consensus-step", { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [] });
  if (adj.status !== "await_revision") return adj;
  return callTool(srv, "consensus-step", { action: "submit_revision", sessionId: sid, revisedPlan: "p2" });
}

test("MJ15: a consensus-step loop that hits maxRounds ends with one run_end at the closing round's adjudication", async () => {
  const { journal, events } = setup();
  const cfg = { ...config, consensus: { maxRounds: 1 } };
  const rc = (/** @type {string} */ n) => fakeProvider(n, () => "VERDICT: REQUEST_CHANGES");
  const srv = buildServer({ providers: [rc("codex"), rc("grok")], getConfig: () => cfg, journal });
  const sid = (await callTool(srv, "consensus-step", { action: "init", prompt: "p" })).sessionId;
  const out = await roundToRevision(srv, sid);
  assert.equal(out.status, "unresolved");
  const ends = events().filter((e) => e.kind === "run_end");
  assert.equal(ends.length, 1);
  assert.equal(ends[0].status, "unresolved");
  assert.equal(ends[0].stopReason, "closing-round");
  assert.equal(ends[0].rounds, 1);
});

test("MJ16: circuit-broken and no-providers terminal paths each journal one run_end with their stopReason", async () => {
  {
    const { journal, events } = setup();
    const srv = buildServer({ providers: [failingProvider("codex"), failingProvider("grok")], getConfig: () => config, journal });
    const sid = (await callTool(srv, "consensus-step", { action: "init", prompt: "p" })).sessionId;
    let out;
    for (let i = 0; i < 5 && !(out && out.stopReason); i++) out = await roundToRevision(srv, sid);
    assert.equal(out.stopReason, "all-providers-circuit-broken");
    const ends = events().filter((e) => e.kind === "run_end");
    assert.equal(ends.length, 1);
    assert.equal(ends[0].stopReason, "all-providers-circuit-broken");
    assert.deepEqual([...ends[0].droppedProviders].sort(), ["codex", "grok"]);
  }
  {
    const { journal, events } = setup();
    const srv = buildServer({ providers: [], getConfig: () => config, journal });
    const sid = (await callTool(srv, "consensus-step", { action: "init", prompt: "p" })).sessionId;
    const out = await roundToRevision(srv, sid);
    assert.equal(out.stopReason, "no-providers");
    const ends = events().filter((e) => e.kind === "run_end");
    assert.equal(ends.length, 1);
    assert.equal(ends[0].stopReason, "no-providers");
  }
});

test("MJ17: two racing terminal calls on one loop journal a single run_end", async () => {
  const { journal, events } = setup();
  const srv = buildServer({ providers: [], getConfig: () => config, journal });
  const sid = (await callTool(srv, "consensus-step", { action: "init", prompt: "p" })).sessionId;
  await callTool(srv, "consensus-step", { action: "record_blind", sessionId: sid, blindVerdict: "x" });
  // Both read the live loop before either takes it (dispatch_peers awaits the health map first).
  const outs = await Promise.all([1, 2].map(() => callTool(srv, "consensus-step", { action: "dispatch_peers", sessionId: sid })));
  // The first reserves the round; the second is refused before it can read or take the loop.
  assert.deepEqual(outs.map((o) => o.stopReason || o.error).sort(), ["dispatch-in-flight", "no-providers"]);
  assert.equal(events().filter((e) => e.kind === "run_end").length, 1);
});

test("MJ18: run_start records the calling project from the tool's cwd, else the server cwd", async () => {
  const { journal, events } = setup();
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "delib-mj-proj-")));
  fs.mkdirSync(path.join(repo, ".git"));
  fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  fs.mkdirSync(path.join(repo, "sub"));
  const srv = buildServer({ providers: [fakeProvider("codex"), fakeProvider("grok")], getConfig: () => config, journal });
  await callTool(srv, "ask-one", { provider: "codex", prompt: "q", cwd: path.join(repo, "sub") });
  await callTool(srv, "ask-all", { prompt: "q", cwd: repo });
  await callTool(srv, "ask-one", { provider: "codex", prompt: "q" });
  // Run files come back in directory order, not write order: tell them apart by content.
  const starts = events().filter((e) => e.kind === "run_start");
  assert.equal(starts.length, 3);
  const fanout = starts.find((e) => e.workflow === "fanout");
  const singles = starts.filter((e) => e.workflow === "single");
  assert.equal(fanout.project.root, repo);
  assert.equal(fanout.project.name, path.basename(repo));
  const inRepo = singles.find((e) => e.project.root === repo);
  assert.ok(inRepo, "ask-one from a subdir resolves to the repo root");
  assert.equal(inRepo.project.id, fanout.project.id);
  const other = singles.find((e) => e !== inRepo);
  assert.equal(other.project.root, require("../core/project.js").resolveProject(process.cwd())?.root);
  fs.rmSync(repo, { recursive: true, force: true });
});

test("MJ19: consensus-step init records the project from its cwd", async () => {
  const { journal, events } = setup();
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "delib-mj-cs-")));
  fs.mkdirSync(path.join(repo, ".git"));
  fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  const srv = buildServer({ providers: [fakeProvider("codex")], getConfig: () => config, journal });
  await callTool(srv, "consensus-step", { action: "init", prompt: "plan", cwd: repo });
  const start = events().find((e) => e.kind === "run_start");
  assert.equal(start.project.root, repo);
  fs.rmSync(repo, { recursive: true, force: true });
});

test("MJ20: a panel fan-out names the longest SELECTED peer as the ceiling setter, even if it was never dispatched", async () => {
  const { journal, events } = setup();
  const timed = (/** @type {string} */ n, /** @type {number} */ ms) => ({ ...fakeProvider(n), resolveSettings: (/** @type {any} */ req) => ({ timeoutMs: req.timeoutMs ?? ms }) });
  const srv = buildServer({ providers: [timed("codex", 2000), timed("grok", 9000)], getConfig: () => config, journal });
  const panel = await callTool(srv, "panel", { prompt: "q" });
  await callTool(srv, "ask-one", { provider: "codex", prompt: "q", runId: panel.runId });
  const start = events().find((e) => e.kind === "call_start");
  assert.equal(start.ceilingSource, "shared");
  assert.deepEqual(start.sharedBy, ["grok"]);
  assert.equal(start.sharedLimitMs, 9000);
  assert.ok(start.grantedMs > 8000);
});

test("MJ21: consensus-step submit_adjudication journals per-issue decisions as metadata", async () => {
  const { journal, events } = setup();
  const rc = (/** @type {string} */ n) => fakeProvider(n, () => "**Verdict**: REQUEST CHANGES\n- [correctness] bug");
  const srv = buildServer({ providers: [rc("codex"), rc("grok")], getConfig: () => config, journal });
  const { sessionId: sid } = await callTool(srv, "consensus-step", { action: "init", prompt: "plan" });
  await callTool(srv, "consensus-step", { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" });
  await callTool(srv, "consensus-step", { action: "dispatch_peers", sessionId: sid });
  const decisions = [{ source: "codex", category: "correctness", description: "bug", action: "accept", reason: "real" }, { source: "grok", category: "correctness", description: "bug", action: "dismiss", reason: "dup" }];
  await callTool(srv, "consensus-step", { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions });
  const adj = events().find((e) => e.kind === "arbiter" && e.action === "submit_adjudication");
  assert.deepEqual(adj.decisions, [{ source: "codex", category: "correctness", action: "accept" }, { source: "grok", category: "correctness", action: "dismiss" }]);
});

/** A structured reviewer whose replies come from `replies`, one per review. */
function reviewer(/** @type {any[]} */ replies) {
  const { frameReply } = require("./_helpers.js");
  const { CHECKLIST } = require("../core/review-schema.js");
  const base = { verdict: "APPROVE", blockers: [], notes: [], needs: [] };
  const full = { ...base, assumptions: [], residualRisks: [], settled: [], challenge: "None found.", frame: { ok: true, reason: "ok" },
    coverage: Object.fromEntries(CHECKLIST.map((/** @type {string} */ k) => [k, { status: "checked", detail: k }])) };
  let n = 0;
  return /** @type {any} */ ({
    name: "codex", structuredReplies: true, capabilities: { walksFilesystem: false }, health: async () => ({ ok: true }),
    async ask(/** @type {any} */ req) {
      if (req.framePass) return frameReply("codex", "m1");
      return { provider: "codex", model: "m1", identity: "m1", isError: false, ms: 1, text: JSON.stringify({ ...(req.reviewMode === "signoff" ? full : base), ...replies[n++] }) };
    },
  });
}

test("MJ30: an advisory run journals each step, the findings and their rulings; texts only under content", async () => {
  for (const capture of ["metadata", "content"]) {
    const { journal, events } = setup({ enabled: true, capture, maxRuns: -1, maxAgeDays: -1 });
    const blocker = { category: "correctness", condition: false, text: "Breaks the parser SENTINEL" };
    const srv = buildServer({ providers: [reviewer([{ verdict: "REQUEST_CHANGES", blockers: [blocker] }, {}])], getConfig: () => config, journal });
    const step = (/** @type {string} */ action, /** @type {any} */ args = {}) => callTool(srv, "consensus-step", { action, sessionId: sid, ...args });
    /** @type {string|undefined} */ let sid;
    sid = (await step("init", { prompt: "plan" })).sessionId;
    await step("record_blind", { blindVerdict: "VERDICT: APPROVE" });
    const [issue] = (await step("dispatch_peers")).opinions[0].criticalIssues;
    await step("submit_adjudication", { verdict: "REQUEST_CHANGES", decisions: [{ ...issue, source: "codex", action: "accept", reason: "It does" }] });
    await step("submit_revision", { revisedPlan: "fixed" });
    await step("record_blind", { blindVerdict: "VERDICT: APPROVE" });
    await step("dispatch_peers");
    assert.equal((await step("submit_adjudication", { verdict: "APPROVE", decisions: [] })).status, "converged");
    const all = events();
    assert.deepEqual(all.map((e) => e.seq), all.map((_, i) => i), "one gapless sequence");
    assert.equal(all.at(-1).kind, "run_end");
    const progress = all.filter((e) => e.kind === "progress");
    assert.deepEqual(progress.map((e) => e.step), ["await_blind", "await_peers", "reviewing", "processing", "await_adjudication", "await_revision",
      "await_blind", "await_peers", "reviewing", "processing", "await_adjudication", "converged"]);
    const reviewing = progress.find((e) => e.step === "reviewing");
    assert.equal(reviewing.reviewer, "GPT");
    assert.equal(typeof reviewing.stepStartedAt, "number");
    assert.ok(progress.every((e) => e.mode === "advisory" && !e.waiting.length && !e.reasons.length));
    const open = progress.find((e) => e.step === "await_adjudication").findings[0];
    assert.deepEqual([open.id, open.source, open.category, open.action, open.round], ["R1-1", "codex", "correctness", null, 1]);
    const ruled = progress.at(-1).findings[0];
    assert.equal(ruled.action, "accept");
    assert.equal(ruled.description, capture === "content" ? blocker.text : undefined);
    assert.equal(ruled.reason, capture === "content" ? "It does" : undefined);
    assert.deepEqual(progress.map((e) => e.findings.filter((/** @type {any} */ f) => f.open).length), [0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0], "open until the next round sees the fix");
    assert.equal(JSON.stringify(all).includes("SENTINEL"), capture === "content");
  }
});

test("MJ31: an advisory run that ends without agreement keeps its accepted finding open", async () => {
  const { journal, events } = setup();
  const blocker = { category: "correctness", condition: false, text: "Breaks the parser" };
  const srv = buildServer({ providers: [reviewer([{ verdict: "REQUEST_CHANGES", blockers: [blocker] }])], getConfig: () => ({ ...config, consensus: { maxRounds: 1 } }), journal });
  const { sessionId } = await callTool(srv, "consensus-step", { action: "init", prompt: "plan" });
  await callTool(srv, "consensus-step", { action: "record_blind", sessionId, blindVerdict: "VERDICT: APPROVE" });
  const [issue] = (await callTool(srv, "consensus-step", { action: "dispatch_peers", sessionId })).opinions[0].criticalIssues;
  const end = await callTool(srv, "consensus-step", { action: "submit_adjudication", sessionId, verdict: "REQUEST_CHANGES", decisions: [{ ...issue, source: "codex", action: "accept", reason: "It does" }] });
  assert.equal(end.status, "unresolved");
  const last = events().filter((e) => e.kind === "progress").at(-1);
  assert.deepEqual([last.step, last.findings.map((/** @type {any} */ f) => [f.id, f.action, f.open])], ["unresolved", [["R1-1", "accept", true]]]);
});

test("MJ31b: a point of an earlier run that a follow-up leaves open is journaled at its end, and a condition and a dropout as such", async () => {
  const { journal, events } = setup(), blocker = { category: "correctness", condition: false, text: "Breaks the parser" }, silent = { provider: "codex", isError: true, errorKind: "timeout", message: "x", ms: 1 };
  let isSilent = false;
  const gpt = reviewer([{ verdict: "REQUEST_CHANGES", blockers: [blocker] }]), codex = { ...gpt, ask: (/** @type {any} */ req) => (isSilent ? Promise.resolve(silent) : gpt.ask(req)) };
  const srv = buildServer({ providers: [/** @type {any} */ (codex)], getConfig: () => ({ ...config, consensus: { maxRounds: 3 } }), journal });
  const step = (/** @type {string} */ action, /** @type {any} */ args = {}) => callTool(srv, "consensus-step", { action, ...args });
  const first = (await step("init", { prompt: "plan" })).sessionId;
  await step("record_blind", { sessionId: first, blindVerdict: "VERDICT: APPROVE" });
  const [issue] = (await step("dispatch_peers", { sessionId: first })).opinions[0].criticalIssues;
  await step("submit_adjudication", { sessionId: first, verdict: "REQUEST_CHANGES", decisions: [{ ...issue, source: "codex", action: "accept", reason: "It does" }] });
  const { carry } = await step("submit_revision", { sessionId: first, revisedPlan: "plan", end: true });
  isSilent = true;
  const { sessionId } = await step("init", { prompt: "plan", carry });
  for (const plan of ["plan b", "plan c"]) {
    await step("record_blind", { sessionId, blindVerdict: "VERDICT: APPROVE" });
    await step("dispatch_peers", { sessionId });
    await step("submit_adjudication", { sessionId, verdict: "APPROVE", decisions: [] });
    await step("submit_revision", { sessionId, revisedPlan: plan });
  }
  await step("record_blind", { sessionId, blindVerdict: "VERDICT: APPROVE" });
  await step("dispatch_peers", { sessionId });
  const all = events().filter((e) => e.kind === "progress" && e.runId === sessionId), last = all.at(-1);
  assert.equal(last.step, "unresolved");
  assert.deepEqual(last.findings.map((/** @type {any} */ f) => [f.id, f.source, f.action, f.open]), [["R1-1", "earlier run", null, true]]);
  assert.deepEqual([all.some((e) => e.step === "await_revision" && e.round === 1 && e.hasDropped), all.some((e) => e.step === "await_revision" && e.round === 2 && e.hasDropped)], [false, true], "only after the second failure");
  assert.ok(all.filter((e) => e.round === 3 && e.step.startsWith("await_")).every((e) => e.hasDropped), "and it stays so");
});

test("MJ32: identical facts are journaled once", async () => {
  const { journal, events } = setup();
  const srv = buildServer({ providers: [reviewer([{}])], getConfig: () => config, journal });
  const { sessionId } = await callTool(srv, "consensus-step", { action: "init", prompt: "plan" });
  for (let i = 0; i < 3; i++) await callTool(srv, "consensus-step", { action: "dispatch_peers", sessionId });
  assert.equal(events().filter((e) => e.kind === "progress").length, 1);
});
