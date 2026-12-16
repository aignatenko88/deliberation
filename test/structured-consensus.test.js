"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { buildServer } = require("../server/mcp/index.js");
const { REVIEW_SCHEMA } = require("../core/review-schema.js");

const approve = { verdict: "APPROVE", blockers: [], notes: [], needs: [] };
const text = "VERDICT: APPROVE";
const invalid = text + "\n" + JSON.stringify(approve);
const issue = { category: "ops", text: "Check setup before step 2", condition: false };
function voice(name, structuredReplies, reply) {
  const calls = [];
  return {
    name, structuredReplies, calls,
    capabilities: { walksFilesystem: false }, health: async () => ({ ok: true }),
    async ask(req) {
      calls.push(req);
      return { provider: name, model: "m", isError: false, ms: 1, text: req.prompt.includes("REVISE THE PLAN") ? "plan v2" : reply };
    },
  };
}
function server(providers, arbiter = "host", maxRounds = 3) {
  const events = [];
  const journal = { prune() {}, enabled: () => true, newRunId: () => "test", emit: (_, kind, fields) => events.push({ kind, ...fields }) };
  const srv = buildServer({ providers, journal, getConfig: () => ({
    providers: {}, consensus: { arbiter, quorumFloor: 1, maxRounds, blindVote: true }, orientation: { enabled: false },
  }) });
  async function call(name, args) {
    const res = await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const out = JSON.parse(res.result.content[0].text);
    assert.ok(!out.error, JSON.stringify(out));
    return out;
  }
  let sessionId;
  const step = (action, args) => call("consensus-step", { action, sessionId, ...args });
  return {
    events, step,
    async start() {
      const init = await step("init", { prompt: "plan" });
      sessionId = init.sessionId;
      assert.match(init.blindPrompt, /VERDICT:/);
    },
    async dispatch() {
      await step("record_blind", { blindVerdict: "VERDICT: REJECT" });
      return step("dispatch_peers");
    },
    adjudicate: (decisions = []) => step("submit_adjudication", { verdict: "APPROVE", decisions }),
    auto: () => call("consensus", { prompt: "plan" }),
  };
}

for (const structured of [true, false]) {
  test(`consensus-step records the reading path, structured=${structured}`, async () => {
    const peer = voice("grok", structured, structured ? JSON.stringify(approve) : text);
    const s = server([peer]);
    await s.start();
    const d = await s.dispatch();
    assert.equal(d.opinions[0].structured, structured);
    assert.equal(d.opinions[0].verdict, "APPROVE");
    assert.equal(s.events.find(e => e.state === "adjudicate").verdicts[0].structured, structured);
    const prompt = peer.calls[0].prompt;
    assert.equal(prompt.includes("VERDICT:"), !structured);
    assert.equal(prompt.includes("NEEDS:"), !structured);
    assert.equal(prompt.includes(REVIEW_SCHEMA.title), structured);
    assert.match(prompt, /List every blocker/);
    const end = await s.adjudicate();
    assert.equal(end.converged, structured);
    assert.equal(end.confidence, structured ? "medium" : "none");
    if (structured) return;
    assert.deepEqual([end.status, end.stopReason], ["stopped", "text-only-review"]);
    assert.ok(end.finalReport.includes("**Free-text answers** (not counted as approval):\ngrok:\n" + text.trim()), end.finalReport);
    assert.match(end.progressLine, /answered in free text, which cannot count as approval/);
  });
}

test("a schema mismatch remains a responding blocker beyond the breaker threshold", async () => {
  const bad = voice("grok", true, invalid);
  const good = voice("gemini", true, JSON.stringify(approve));
  const s = server([good, bad]);
  await s.start();
  for (let n = 1; n <= 3; n++) {
    const d = await s.dispatch();
    assert.equal(d.droppedProviders, undefined);
    const v = d.opinions.find(o => o.source === bad.name);
    assert.deepEqual([v.structured, v.invalidReply, v.isError, v.verdict, v.criticalIssues], [true, true, false, null, []]);
    assert.match(v.message, /schema/);
    assert.equal(v.excerpt, undefined);
    assert.match(d.progressLine, /invalid JSON/);
    const end = await s.adjudicate();
    if (n < 3) {
      assert.equal(end.status, "await_revision");
      await s.step("submit_revision", { revisedPlan: "update " + n });
    } else {
      assert.equal(end.converged, false);
      assert.equal(end.evidence.approvals, 1);
    }
  }
  assert.equal(bad.calls.length, 3);
  assert.match(good.calls[1].prompt, /concrete failure/);
  assert.equal(s.events.filter(e => e.verdicts?.some(v => v.invalidReply)).length, 3);
});

test("only the closing round can keep a condition, all other blockers override approval", async () => {
  for (const [closing, condition] of [[false, false], [false, true], [true, true]]) {
    const peer = voice("grok", true, JSON.stringify({ ...approve, blockers: [{ ...issue, condition }], notes: ["n"], needs: ["file"] }));
    const s = server([peer], "host", closing ? 1 : 3);
    await s.start();
    const d = await s.dispatch();
    const v = d.opinions[0];
    assert.deepEqual([v.notes, v.needs], [["n"], ["file"]]);
    assert.equal(v.countsAs, closing ? undefined : "REQUEST_CHANGES");
    assert.equal(v.criticalIssues[0].id, "R1-1");
    assert.equal(!!v.criticalIssues[0].condition, closing);
    assert.equal(v.criticalIssues[0].description, (condition && !closing ? "CONDITION: " : "") + issue.text);
    const end = await s.adjudicate([{ id: "R1-1", category: issue.category, source: "grok", description: issue.text,
      action: closing ? "condition" : "defer", reason: "next step" }]);
    assert.equal(end.status, closing ? "converged" : "await_revision");
  }
});

test("server-side consensus applies the same parsing, blocker and confidence rules", async () => {
  for (const [structured, reply, confidence] of [[true, JSON.stringify(approve), "medium"], [false, text, "low"],
    [true, invalid, "none"], [true, JSON.stringify({ ...approve, blockers: [issue] }), "none"]]) {
    const arbiter = voice("codex", true, text);
    const peer = voice("grok", structured, reply);
    const others = confidence === "none" ? [voice("gemini", true, JSON.stringify(approve))] : [];
    const s = server([arbiter, peer, ...others], "codex");
    const out = await s.auto();
    assert.equal(out.converged, confidence !== "none");
    assert.equal(out.confidence, confidence);
    assert.equal(out.evidence.unstructured, structured ? 0 : 1);
    assert.equal(peer.calls.length, out.converged ? 1 : 3);
    assert.ok(arbiter.calls.every(c => !c.structuredReview));
    const v = out.opinions.find(o => o.source === "grok");
    assert.equal(v.structured, structured);
    assert.equal(v.isError, false);
    if (reply === invalid) assert.deepEqual([v.verdict, v.invalidReply], [null, true]);
    else if (!out.converged) assert.equal(v.countsAs, "REQUEST_CHANGES");
    assert.equal(s.events.find(e => e.state === "adjudicate").verdicts.find(v => v.provider === "grok").structured, structured);
  }
});

test("a mixed panel shows each reading path, and a text vote leaves the decision to the user", async () => {
  const peers = [voice("grok", false, text), voice("gemini", true, JSON.stringify(approve))];
  const s = server(peers);
  await s.start();
  const d = await s.dispatch();
  assert.match(d.progressLine, /Grok answered in free text and would approve, which does not count as approval/);
  const end = await s.adjudicate();
  assert.deepEqual([end.converged, end.status, end.stopReason], [false, "stopped", "text-only-review"]);
  const { deriveDebateTrajectory } = await import("../server/dashboard/ui/telemetry.js");
  const { verdictLabel } = await import("../server/dashboard/ui/dom.js");
  const [round] = deriveDebateTrajectory({ workflow: "consensus-step", states: s.events.filter(e => e.kind === "state") });
  assert.deepEqual(round.peers.map(p => verdictLabel(p.verdict, p)).sort(), ["APPROVE (JSON)", "APPROVE (text)"]);
  assert.equal(verdictLabel(null, { structured: true, invalidReply: true }), "INVALID (JSON)");
});

test("a valid structured reply after two invalid rounds can still approve", async () => {
  const peer = voice("grok", true, invalid);
  const s = server([peer]);
  await s.start();
  for (let n = 1; n <= 2; n++) {
    await s.dispatch();
    assert.equal((await s.adjudicate()).status, "await_revision");
    await s.step("submit_revision", { revisedPlan: "update " + n });
  }
  peer.ask = async () => ({ provider: peer.name, model: "m", isError: false, ms: 1, text: JSON.stringify(approve) });
  const d = await s.dispatch();
  assert.equal(d.opinions[0].invalidReply, undefined);
  assert.equal((await s.adjudicate()).confidence, "medium");
});
