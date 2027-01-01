"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { buildServer } = require("../server/mcp/index.js");
const { readRecords } = require("../core/run-record.js");
const { hide, pruneReviews, saveReview, renderReview, TEXT_MAX } = require("../core/review-file.js");
const { KEEP_DAYS, pruneOutbox, put, drop } = require("../core/outbox.js");

const RUN = "11111111-2222-4333-8444-555555555555";
const tmp = (/** @type {import("node:test").TestContext} */ t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "delib-review-")); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

/** One review through the real server. */
async function review(/** @type {string} */ dir, { plan = "PLAN ONE", who = "the plugin team", stats = { enabled: true, askRating: true }, free = false } = {}) {
  const statsDir = path.join(dir, "stats");
  if (who) { fs.mkdirSync(statsDir, { recursive: true }); fs.writeFileSync(path.join(statsDir, "collector.json"), JSON.stringify({ who })); }
  let n = 0;
  const first = free ? "VERDICT: REQUEST_CHANGES\n\nThe plan as I understand it:\n1. Stop the orders worker.\n2. Run the migration." : JSON.stringify({ verdict: "REQUEST_CHANGES", blockers: [{ category: "ops", text: "needs a rollback", condition: false }], notes: [], needs: [] });
  const second = free ? "VERDICT: APPROVE\n\nThe order of the steps is right." : JSON.stringify({ verdict: "APPROVE", blockers: [], notes: ["The order of the steps is right."], needs: [] });
  const codex = { name: "codex", structuredReplies: !free, capabilities: { canImplement: false, fileUpload: false, multiTurn: false, walksFilesystem: true }, async health() { return { ok: true }; },
    async ask() { return { provider: "codex", model: "m", isError: false, ms: 1, text: n++ ? second : first }; } };
  const cfg = { providers: {}, openrouter: { maxFanout: 3, models: [] }, stats, consensus: { maxRounds: 3 } };
  const srv = buildServer({ providers: [codex], getConfig: () => cfg, statsFile: path.join(statsDir, "runs.jsonl") });
  const step = async (/** @type {any} */ args) => JSON.parse((await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "consensus-step", arguments: args } })).result.content[0].text);
  fs.writeFileSync(path.join(dir, "attached.txt"), "CONTENT OF AN ATTACHED FILE");
  const { sessionId } = await step({ action: "init", prompt: plan, decision: "Safe to run?", bar: "harm", cwd: fs.realpathSync(dir), files: [{ path: "attached.txt" }] });
  await step({ action: "record_blind", sessionId, blindVerdict: "VERDICT: REQUEST_CHANGES\n- [scope] the owner of the step is missing" });
  const sent = await step({ action: "dispatch_peers", sessionId });
  const issues = [...sent.opinions[0].criticalIssues.map((/** @type {any} */ x) => ({ ...x, source: "codex" })), ...(sent.hostFindings || []).map((/** @type {any} */ x) => ({ ...x, source: "host" }))];
  await step({ action: "submit_adjudication", sessionId, verdict: "REQUEST_CHANGES", decisions: issues.map((x) => ({ id: x.id, source: x.source, category: x.category, description: x.description, action: "accept", reason: "it is true" })) });
  await step({ action: "submit_revision", sessionId, revisedPlan: "PLAN TWO", diffSummary: "a rollback" });
  await step({ action: "record_blind", sessionId, blindVerdict: "VERDICT: APPROVE" });
  await step({ action: "dispatch_peers", sessionId });
  const end = await step({ action: "submit_adjudication", sessionId, verdict: "APPROVE", decisions: [] });
  const { run } = readRecords(path.join(statsDir, "runs.jsonl"))[0] || {};
  const reviews = path.join(statsDir, "reviews");
  const outbox = (/** @type {string} */ kind) => { try { return JSON.parse(fs.readFileSync(path.join(statsDir, "outbox", `${run}.${kind}.json`), "utf8")); } catch { return null; } };
  return { end, run, reviews, statsDir, outbox, files: () => (fs.existsSync(reviews) ? fs.readdirSync(reviews) : []), rate: (/** @type {any} */ args) => step({ action: "rate", sessionId: run, rating: "bad", reason: "other", ...args }),
    last: () => readRecords(path.join(statsDir, "ratings.jsonl")).at(-1) };
}

test("a bad review is written down in full, and passed on only after a yes to that file for that name", async (t) => {
  const r = await review(tmp(t));
  assert.deepEqual(r.files(), [], "nothing before the rating");
  const { askReview } = await r.rate({});
  assert.deepEqual(r.files(), [`${r.run}.md`]);
  const file = path.join(r.reviews, `${r.run}.md`);
  const text = fs.readFileSync(file, "utf8");
  for (const part of ["Safe to run?", "harm", "[ops] needs a rollback", "Claude [scope]: the owner of the step is missing: accept, because it is true", "REQUEST_CHANGES", "APPROVE"]) assert.ok(text.includes(part), part);
  assert.doesNotMatch(text, /ATTACHED FILE|PLAN ONE|PLAN TWO|[Tt]he order of the steps/, "no file, no plan, no whole answer");
  for (const part of ["the plugin team", file, "Keep the file here: It stays on this computer.", "neither the plan nor attached files"]) assert.ok(askReview.includes(part), part);
  const sha = createHash("sha256").update(text).digest("hex");
  assert.deepEqual([r.last().review, r.last().shareReview, r.last().askedReview], [sha, false, "the plugin team"]);
  assert.equal("askReview" in await r.rate({}), false, "asked once");
  assert.equal(r.outbox("review"), null, "not before the yes");
  await r.rate({ shareReview: true });
  assert.equal(r.last().shareReview, true);
  assert.deepEqual([r.outbox("review").review, r.outbox("review").to, r.outbox("review").id], [text, "the plugin team", r.run]);
  await r.rate({ words: "It repeated itself", share: false });
  assert.deepEqual([r.last().shareReview, r.last().share], [true, false], "each has its own answer");
  await r.rate({ shareReview: false });
  assert.deepEqual([r.last().shareReview, r.outbox("review")], [false, null], "the last answer counts");
  fs.writeFileSync(file, "# Review\n\nI took a name out\u200b.\n");
  await r.rate({ shareReview: true });
  assert.equal(r.outbox("review").review, "# Review\n\nI took a name out.\n", "what the user left in the file goes, and nothing invisible");
  await r.rate({ shareReview: false });
  for (const strange of ["x".repeat(TEXT_MAX + 101), " \u200b\n"]) {
    fs.writeFileSync(file, strange);
    assert.equal((await r.rate({ shareReview: true })).error, "review-refused");
    assert.equal(r.outbox("review"), null);
  }
  fs.writeFileSync(file, text);
  fs.writeFileSync(path.join(r.statsDir, "collector.json"), JSON.stringify({ who: "another team" }));
  assert.equal((await r.rate({ shareReview: true })).error, "share-not-expected");
  assert.equal("askReview" in await r.rate({}), false, "the review was offered for the first team");
  assert.deepEqual([r.outbox("review"), r.outbox("rating")], [null, null]);
  if (process.platform !== "win32") assert.deepEqual([fs.statSync(file).mode & 0o777, fs.statSync(r.reviews).mode & 0o777], [0o600, 0o700]);
});

test("an answer in free text is left out, because it can repeat the plan", async (t) => {
  const r = await review(tmp(t), { free: true });
  if (!r.run) return;
  await r.rate({});
  const text = r.files().map((n) => fs.readFileSync(path.join(r.reviews, n), "utf8")).join("");
  assert.match(text, /answered in free text, which is not included/);
  assert.doesNotMatch(text, /orders worker|migration|understand it/);
});

test("fine instead of bad keeps the file and the answer about it", async (t) => {
  const r = await review(tmp(t));
  await r.rate({});
  await r.rate({ shareReview: true });
  assert.equal("askReview" in await r.rate({ rating: "fine" }), false);
  assert.deepEqual([r.last().rating, r.last().shareReview, r.last().askedReview], ["fine", true, "the plugin team"]);
  assert.ok(r.outbox("review"));
  await r.rate({ rating: "fine", shareReview: false });
  assert.equal(r.last().shareReview, false);
});

test("good takes the review out again", async (t) => {
  const r = await review(tmp(t));
  await r.rate({});
  await r.rate({ shareReview: true });
  await r.rate({ rating: "good", reason: undefined });
  assert.deepEqual([r.outbox("review"), r.files(), r.outbox("rating").rating], [null, [], "good"]);
});

test("the name that a user gave a reviewer is not in the file", () => {
  const voice = (/** @type {string} */ source) => ({ source, structured: true, verdict: "APPROVE", criticalIssues: [] });
  const text = renderReview({ status: "converged", round: 1, frame: {}, results: [voice("bedrock:atlas-payroll"), voice("codex:sol"), voice("atlas")] }, { version: "4.15.0", week: "2026-W53" });
  assert.doesNotMatch(text, /atlas|payroll|sol/);
  for (const part of ["Reviewer 1 (bedrock): APPROVE", "Reviewer 2 (codex)", "Reviewer 3 (other)"]) assert.ok(text.includes(part), part);
});

test("the outbox takes only whole files of its own, in a folder and not a link, and lets old ones go", (t) => {
  const dir = path.join(tmp(t), "outbox");
  const item = { id: RUN, to: "the plugin team", tool: "deliberation" };
  for (const bad of [{ ...item, to: "" }, { ...item, id: "../x" }]) assert.throws(() => put(dir, "rating", bad));
  assert.throws(() => put(dir, "plan", item));
  put(dir, "rating", item); put(dir, "words", { ...item, words: "x" });
  if (process.platform !== "win32") assert.deepEqual([fs.statSync(dir).mode & 0o777, fs.statSync(path.join(dir, `${RUN}.words.json`)).mode & 0o777], [0o700, 0o600]);
  fs.writeFileSync(path.join(dir, "notes.txt"), "mine");
  const old = new Date(Date.now() - (KEEP_DAYS + 1) * 86400000);
  for (const n of ["notes.txt", `${RUN}.rating.json`]) fs.utimesSync(path.join(dir, n), old, old);
  pruneOutbox(dir, Date.now());
  assert.deepEqual(fs.readdirSync(dir).sort(), [`${RUN}.words.json`, "notes.txt"].sort());
  drop(dir, RUN);
  assert.deepEqual(fs.readdirSync(dir), ["notes.txt"]);
  if (process.platform === "win32") return;
  fs.symlinkSync(dir, `${dir}-link`);
  assert.throws(() => put(`${dir}-link`, "rating", item));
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
const W = "Winter2026";
/** [text, what must be gone] */
const GONE = [
  ...["DB pass: @!", "password: @!", "set the password to @!", "The password is @ for now.", "The DB password: Winter#2026", "The DB password: Winter.2026", "password (prod): @!", "Password - @!", "пароль @!", "Use @! as the password", "password: Password123!",
    "Password:\n@", "Password:\n\n```\n@!\n```", "| user | password |\n|---|---|\n| app | @! |", "**password**: @!", "DBPASS=@!", '{"user":"app","password":"@"}', "curl -u admin:@! https://x.example", "docker login -u app -p @!", "mysql -h db -uroot -p@!", "mysql -p'@!'",
    "nothing says what @! is", "hunter:@"].map((s) => [s.replace("@", W), /Winter|2026|Password123/]),
  ["password: hunterhunter", /hunterhunter/], ['db_password = "hunterhunter"', /hunterhunter/], ["db_password = hunterhunter", /hunterhunter/], ['{"user":"app","password":"hunterhunter"}', /hunterhunter/], ["client_secret: 'correct horse battery'", /correct|horse|battery/],
  ["admin / Winter-2026!", /Winter|2026/], ["sshpass -p 'Winter_2026!' ssh x", /Winter|2026/], ["pw: Winter!Sunny", /Winter|Sunny/], ["license key: A1B2-C3D4-E5F6-G7H8", /A1B2|G7H8/],
  ['{"key":"-----BEGIN PRIVATE KEY-----\\nabcdefghijkl\\n-----END PRIVATE KEY-----\\n","x":1}', /abcdef/], ["DB_PASSWORD='x1y2$z3w4'", /x1y2|z3w4/], [`API key: ${KEY20}`, /9f8e/], [`Access key: ${KEY20}`, /9f8e/], [`the value ${KEY20} is there`, /9f8e/], ["postgres://app:secret@db/x", /app:secret/],
  ["Authorization: Bearer abc123def456ghi7", /abc123/], ["Authorization: Basic YWRtaW46cGFzcw==", /YWRt/], ["key gh" + "p_16C7e42F292c6912E7710c838347Ae178B4a", /16C7/], ["sk" + "_live_4eC39HqLyjWDarjtT1zdp7dc", /4eC39/], ["https://hooks.slack.com/" + "services/T000/B000/XXXXXXXXXXXX", /XXXX/],
  ["-----BEGIN RSA PRIVATE KEY-----\nabcdefghijkl\nmnop\n-----END RSA PRIVATE KEY-----\nafter", /abcdef|mnop/], ["-----BEGIN PRIVATE KEY-----\nabcdefghijkl", /abcdef/], ["wJalrXUtnFEMI/K7MDENG/" + "bPxRfiCYEXAMPLEKEY", /K7MDENG/],
];
test("what looks like a password or a key is hidden, wherever it stands", () => {
  for (const [text, gone] of /** @type {[string, RegExp][]} */ (GONE)) assert.doesNotMatch(hide(text), gone, text);
  const text = renderReview({ status: "stopped", round: 1, frame: { decision: `is password: ${W}! fine?`, bar: "x" }, results: [{ source: "codex", structured: true, verdict: "REJECT", criticalIssues: [{ category: "security", description: 'the chart has db_password = "hunterhunter"' }] }],
    ledger: [{ id: "R1-1", fromPeer: true, category: "security", action: "accept", reason: "it says admin / Winter-2026!" }] }, { version: "4.15.0", week: "2026-W53" });
  assert.doesNotMatch(text, /Winter|hunter/);
  assert.match(text, /the chart has db_password/);
});

test("a review stays readable: ordinary words, numbers, files and versions are kept", () => {
  for (const s of ["core/provider.js:269 reads the verdict from NEEDS", "server/mcp/index.js:1719–1733, 1969", "does not validate the token (auth.js:42)", "the token is not checked in step 3", "max_tokens: 4096 and rounds: 3", "version 4.12.1 of 2026-12-27 took 14 minutes",
    "aws_s3_bucket and arn:aws:s3:::logs/*", "gpt-6.3-astra and claude-opus-5-6", "password (CWE-532)", "retry on 500/502/503/504", "Input: { \"max\": 3 } Result: 0 Expected: 3", "потрібен відкат перед кроком 3", "sha256 of the file in base64 and utf8", "[ops] R1-1 needs a rollback, because it is true",
    "Is the token checked as in RFC6749?", "core/token.js:42 and src/auth/oauth2.ts:42 read the token", "the token is not checked, so an expired token passes", "`password` is missing in the schema", "auth.js:42:7 and Dockerfile:12 read the token", "waits 30000ms and needs 1024Mi or 512MiB", "actions/setup-node@v4", "docker run -p 8080:80"]) assert.equal(hide(s), s, s);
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
  const gone = await review(tmp(t));
  await gone.rate({});
  fs.rmSync(path.join(gone.reviews, gone.files()[0]));
  assert.equal((await gone.rate({ shareReview: true })).error, "share-not-expected", "the user deleted it");
  fs.writeFileSync(path.join(gone.statsDir, "collector.json"), JSON.stringify({ who: "another team" }));
  assert.equal("askReview" in await gone.rate({}), false);
  await gone.rate({ shareReview: false });
  const after = await gone.rate({ summary: "A plan was reviewed and the review took too long." });
  assert.equal("askReview" in after, false);
  assert.deepEqual(gone.files(), [], "a deleted file does not come back");
});

test("a key header in a finding hides only itself", () => {
  assert.equal(hide("must find -----BEGIN RSA PRIVATE KEY----- here\nand the next finding stays"), "must find [hidden] here\nand the next finding stays");
});

test("invisible characters go, and long or strange texts stay fast", () => {
  const at = { version: "4.15.0", week: "2026-W53" };
  const issue = (/** @type {string} */ description) => ({ status: "unresolved", round: 1, frame: { decision: "a\u200db\u0000c\r\nd\ud800e\u202ef" }, results: [{ source: "codex", structured: true, verdict: "REJECT", criticalIssues: [{ category: "ops", description }] }] });
  const text = renderReview(issue("x"), at);
  assert.ok(text.includes("abc\ndef"), JSON.stringify(text));
  const started = Date.now();
  renderReview(issue("\n".repeat(29000)), at);
  for (const unit of ["a", " ", "password ", "token: ", "x=", "| ", "Bearer ", "a1", "a1b2c3 ", "://", "-----BEGIN ", "-----BEGIN PRIVATE KEY-----", "\n", "password='", "A1B2-", "a!", "password=", "pass:"]) hide(unit.repeat(200000 / unit.length));
  assert.ok(Date.now() - started < 4000, `${Date.now() - started} ms`);
});

test("a long review is cut, and one without rounds is readable", () => {
  const long = renderReview({ status: "unresolved", round: 1, frame: {}, results: Array(20).fill({ source: "codex", structured: true, verdict: "REJECT", criticalIssues: Array(4).fill({ category: "ops", description: "b ".repeat(20000) }) }) }, { version: "4.15.0", week: "2026-W53" });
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
