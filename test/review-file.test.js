"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { buildServer } = require("../server/mcp/index.js");
const { readRecords } = require("../core/run-record.js");
const { mayHoldSecret, doubtfulLines, pruneReviews, saveReview, renderReview, KEEP_DAYS, TEXT_MAX } = require("../core/review-file.js");

const RUN = "11111111-2222-4333-8444-555555555555";
const tmp = (/** @type {import("node:test").TestContext} */ t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "delib-review-")); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

/** One review through the real server. */
async function review(/** @type {string} */ dir, { plan = "PLAN ONE", who = "the plugin team", stats = { enabled: true, askRating: true } } = {}) {
  const statsDir = path.join(dir, "stats");
  if (who) { fs.mkdirSync(statsDir, { recursive: true }); fs.writeFileSync(path.join(statsDir, "collector.json"), JSON.stringify({ who })); }
  let n = 0;
  const codex = { name: "codex", capabilities: { canImplement: false, fileUpload: false, multiTurn: false, walksFilesystem: true }, async health() { return { ok: true }; },
    async ask() { return { provider: "codex", model: "m", isError: false, ms: 1, text: n++ ? "**Verdict**: APPROVE\n\nThe second plan answers it, and the order of the steps is right." : "**Verdict**: REQUEST_CHANGES\n- [ops] needs a rollback" }; } };
  const cfg = { providers: {}, openrouter: { maxFanout: 3, models: [] }, stats, consensus: { maxRounds: 3 } };
  const srv = buildServer({ providers: [codex], getConfig: () => cfg, statsFile: path.join(statsDir, "runs.jsonl") });
  const step = async (/** @type {any} */ args) => JSON.parse((await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "consensus-step", arguments: args } })).result.content[0].text);
  fs.writeFileSync(path.join(dir, "attached.txt"), "CONTENT OF AN ATTACHED FILE");
  const { sessionId } = await step({ action: "init", prompt: plan, decision: "Safe to run?", bar: "harm", cwd: fs.realpathSync(dir), files: [{ path: "attached.txt" }] });
  await step({ action: "record_blind", sessionId, blindVerdict: "VERDICT: APPROVE" });
  const [b] = (await step({ action: "dispatch_peers", sessionId })).opinions[0].criticalIssues;
  await step({ action: "submit_adjudication", sessionId, verdict: "REQUEST_CHANGES", decisions: [{ id: b.id, source: "codex", category: "ops", description: b.description, action: "accept", reason: "it is true" }] });
  await step({ action: "submit_revision", sessionId, revisedPlan: "PLAN TWO", diffSummary: "a rollback" });
  await step({ action: "record_blind", sessionId, blindVerdict: "VERDICT: APPROVE" });
  await step({ action: "dispatch_peers", sessionId });
  const end = await step({ action: "submit_adjudication", sessionId, verdict: "APPROVE", decisions: [] });
  const { run } = readRecords(path.join(statsDir, "runs.jsonl"))[0] || {};
  const reviews = path.join(statsDir, "reviews");
  return { end, run, reviews, statsDir, files: () => (fs.existsSync(reviews) ? fs.readdirSync(reviews) : []), rate: (/** @type {any} */ args) => step({ action: "rate", sessionId: run, rating: "bad", reason: "other", ...args }),
    last: () => readRecords(path.join(statsDir, "ratings.jsonl")).at(-1) };
}

test("a bad review is written down in full, and passed on only after a yes to that file for that name", async (t) => {
  const r = await review(tmp(t));
  assert.deepEqual(r.files(), [], "nothing before the rating");
  const { askReview } = await r.rate({});
  assert.deepEqual(r.files(), [`${r.run}.md`]);
  const file = path.join(r.reviews, `${r.run}.md`);
  const text = fs.readFileSync(file, "utf8");
  for (const part of ["Safe to run?", "harm", "PLAN ONE", "PLAN TWO", "[ops] needs a rollback", "because it is true", "REQUEST_CHANGES", "APPROVE", "the order of the steps is right"]) assert.ok(text.includes(part), part);
  assert.doesNotMatch(text, /ATTACHED FILE/);
  for (const part of ["the plugin team", file, "Yes, No", "no attached files"]) assert.ok(askReview.includes(part), part);
  const sha = createHash("sha256").update(text).digest("hex");
  assert.deepEqual([r.last().review, r.last().shareReview, r.last().askedReview], [sha, false, "the plugin team"]);
  assert.equal("askReview" in await r.rate({}), false, "asked once");
  await r.rate({ shareReview: true });
  assert.equal(r.last().shareReview, true);
  await r.rate({ words: "It repeated itself", share: false });
  assert.deepEqual([r.last().shareReview, r.last().share], [true, false], "each has its own answer");
  await r.rate({ shareReview: false });
  assert.equal(r.last().shareReview, false, "the last answer counts");
  fs.writeFileSync(path.join(r.statsDir, "collector.json"), JSON.stringify({ who: "another team" }));
  assert.equal((await r.rate({ shareReview: true })).error, "share-not-expected");
  assert.ok((await r.rate({})).askReview.includes("another team"));
  if (process.platform !== "win32") assert.deepEqual([fs.statSync(file).mode & 0o777, fs.statSync(r.reviews).mode & 0o777], [0o600, 0o700]);
});

test("nothing is written for a good review, without a collector, or before the reason is known", async (t) => {
  const good = await review(tmp(t));
  assert.equal("askReview" in await good.rate({ rating: "good", reason: undefined }), false);
  assert.equal("askReview" in await good.rate({ reason: undefined }), false);
  assert.deepEqual(good.files(), []);
  assert.equal((await good.rate({ reason: undefined, shareReview: true })).error, "share-not-expected");
  assert.equal((await good.rate({ shareReview: "yes" })).error, "argument-invalid");
  const alone = await review(tmp(t), { who: "" });
  assert.equal("askReview" in await alone.rate({}), false);
  assert.deepEqual(alone.files(), []);
});

const KEY20 = "9f8e7d6c5b4a" + "3210ffee";
test("a clear password or key is refused: nothing is written, nobody is asked", async (t) => {
  for (const plan of ["DB pass: Winter2026!", `API key: ${KEY20}`, "set the password to Winter2026!", "curl -u admin:Winter2026! https://x.example", "Password:\n\n```\nWinter2026!\n```", "password (prod): Winter2026!", "Password - Winter2026!",
    "пароль Winter2026!", "mysql -h db -uroot -pWinter2026!", "| user | password |\n|---|---|\n| app | Winter2026! |", "https://hooks.slack.com/" + "services/T000/B000/XXXXXXXXXXXX", "**password**: Winter2026!", "env DB_PASSWORD='x1y2$z3w4'",
    "Authorization: Bearer abc123def456ghi7", "postgres://app:secret@db/x", "key gh" + "p_16C7e42F292c6912E7710c838347Ae178B4a", "-----BEGIN RSA PRIVATE KEY-----"]) {
    assert.equal(mayHoldSecret(plan), true, plan);
  }
  const r = await review(tmp(t), { plan: "deploy with password: Winter2026!" });
  assert.equal("askReview" in await r.rate({}), false);
  assert.deepEqual(r.files(), []);
});

test("an ordinary review about security is offered, and doubtful lines are shown before the question", async (t) => {
  const plain = ["does not validate the token (auth.js:42)", "the token is not checked", "max_tokens: 4096 and rounds: 3", "rotate the secret before step 3", "password (CWE-532)", "token_count: 120000", "secretName: app-tls-v2", "password = await getPassword(id)", "the key idea is version 2", "the token\nr2-deepseek-v4-pro-0813-2", "id must match `^[a-z0-9]+(-[a-z0-9]+)*$`, not a token", "path: `/?t=${token}`, headers: { Host: `127.0.0.1:${port}` }", "a secret in eventbridge#212"];
  for (const s of plain) assert.equal(mayHoldSecret(s), false, s);
  assert.deepEqual(doubtfulLines("The password is Winter2026 for now.\nall fine\npassword_hash: argon2id"), ["The password is Winter2026 for now.", "password_hash: argon2id"]);
  assert.equal(doubtfulLines(Array(40).fill("password is Winter2026").join("\n")).length, 5);
  const r = await review(tmp(t), { plan: "The password is Winter2026 for now." });
  const { askReview } = await r.rate({});
  assert.ok(askReview.includes("Show the user these lines first") && askReview.includes("The password is Winter2026 for now."));
  const calm = await review(tmp(t));
  assert.ok(!(await calm.rate({})).askReview.includes("these lines"));
});

test("a review rated good later is removed, and a yes before the question writes nothing", async (t) => {
  const r = await review(tmp(t));
  assert.equal((await r.rate({ shareReview: true })).error, "share-not-expected");
  assert.deepEqual(r.files(), []);
  await r.rate({});
  assert.equal(r.files().length, 1);
  await r.rate({ rating: "good", reason: undefined });
  assert.deepEqual(r.files(), []);
  assert.equal("review" in r.last(), false);
});

test("invisible characters, many empty lines and a last plan that nobody reviewed", () => {
  const at = { version: "4.15.0", week: "2026-W53" };
  const text = renderReview({ status: "unresolved", round: 2, frame: {}, currentPlan: "LAST PLAN", results: [], history: [{ round: 1, plan: "a\u200db\u0000c\r\nd\ud800e\u202ef", results: [{ source: "codex", verdict: "REJECT" }] }] }, at);
  assert.ok(text.includes("abc\ndef"), JSON.stringify(text));
  assert.match(text, /Last plan, not reviewed\n\nLAST PLAN/);
  const started = Date.now();
  const long = renderReview({ status: "stopped", round: 1, frame: {}, currentPlan: "\n".repeat(29000), results: [{ source: "codex", verdict: "REJECT", text: " \n".repeat(14000) }] }, at);
  mayHoldSecret(long); doubtfulLines(long);
  for (const unit of ["a", " ", "password ", "token: ", "x=", "| ", "Bearer "]) { const s = unit.repeat(200000 / unit.length); mayHoldSecret(s.slice(0, 200000)); doubtfulLines(s); }
  assert.ok(Date.now() - started < 4000, `${Date.now() - started} ms`);
});

test("a long review is cut, and one without rounds is readable", () => {
  const long = renderReview({ status: "unresolved", round: 1, frame: {}, currentPlan: "a ".repeat(60000), results: Array(20).fill({ source: "codex", verdict: "REJECT", text: "b ".repeat(20000) }) }, { version: "4.15.0", week: "2026-W53" });
  assert.ok(long.length < TEXT_MAX + 100 && long.includes("[cut after"));
  assert.match(renderReview({ status: "stopped" }, { version: "4.15.0", week: "2026-W53" }), /Decisions\n\n\(none\)/);
});

test("only our own files older than the limit are deleted, and a linked folder is left alone", (t) => {
  const dir = path.join(tmp(t), "reviews"), now = Date.now();
  saveReview(dir, RUN, "x");
  saveReview(dir, RUN.replace("1", "2"), "y");
  for (const n of ["notes.md", "mine.txt", `${RUN.replace("1", "3")}.md.12.tmp`]) fs.writeFileSync(path.join(dir, n), "z");
  const old = new Date(now - (KEEP_DAYS + 1) * 86400000);
  for (const n of [`${RUN}.md`, "notes.md", "mine.txt", `${RUN.replace("1", "3")}.md.12.tmp`]) fs.utimesSync(path.join(dir, n), old, old);
  if (process.platform !== "win32") {
    const link = `${dir}-link`;
    fs.symlinkSync(dir, link);
    pruneReviews(link, now);
    assert.equal(fs.readdirSync(dir).length, 5);
    assert.throws(() => saveReview(link, RUN, "x"));
  }
  pruneReviews(dir, now);
  assert.deepEqual(fs.readdirSync(dir).sort(), [`${RUN.replace("1", "2")}.md`, "mine.txt", "notes.md"]);
  pruneReviews(path.join(dir, "missing"), now);
  fs.utimesSync(path.join(dir, `${RUN.replace("1", "2")}.md`), old, old);
  saveReview(dir, RUN, "x");
  assert.equal(fs.existsSync(path.join(dir, `${RUN.replace("1", "2")}.md`)), false, "also when another one is saved");
});
