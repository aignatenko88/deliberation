"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { buildServer } = require("../server/mcp/index.js");
const { score } = require("../bench/consensus/score.js");
const { checkCases, dryRun, options, runFull } = require("../bench/consensus/full.js");
const bundled = require("../bench/consensus/full-cases.json");

function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bench-full-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const bug = (id, word, fix) => ({ id, summary: `the ${word} is wrong`, patterns: [`\\b${word}\\b`], fixedIn: fix, proof: { fix, test: `test/${word}.test.js`, names: [`${word} is right`] } });
const blocker = (text, category = "correctness") => ({ category, text, condition: false });
const shown = text => blocker(`${text} Input: 1. Result: 2. Expected: 3.`);
const answer = (verdict, blockers = [], more = {}) => JSON.stringify({ verdict, notes: [], needs: [], blockers, ...more });
const approve = answer("APPROVE");
const changes = (...blockers) => answer("REQUEST_CHANGES", blockers);

function setup(t) {
  const repo = tempDir(t);
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  git("init", "-q", "-b", "main");
  const [base, one, two, three] = ["zero", "one", "two", "three"].map(text => {
    fs.writeFileSync(path.join(repo, "app.js"), `// ${text}\n`);
    git("add", "app.js");
    git("commit", "-q", "-m", text);
    return git("rev-parse", "HEAD");
  });
  const total = bug("K1", "total", two), label = bug("K2", "label", two), limit = bug("K3", "limit", three);
  const caseDef = { id: "small", title: "A small change", expert: "code-reviewer", decision: "Is this diff safe to merge as it is?", bar: "A concrete defect.",
    base, files: ["app.js"], stages: [{ head: one, known: [total, label] }, { head: two, known: [limit] }, { head: three, known: [] }] };
  const worktrees = () => git("worktree", "list").split("\n").length;
  return { repo, git, caseDef, worktrees, heads: [one, two, three] };
}

async function run(t, replies, { change = c => c, voice = "codex", runs = 1, consensus = {}, wrap = server => server } = {}) {
  const env = setup(t);
  const caseDef = change(env.caseDef);
  const asked = [];
  const calls = [];
  const provider = { name: "codex", structuredReplies: true, capabilities: { walksFilesystem: true, canImplement: false },
    async health() { return { ok: true }; },
    async ask(req) {
      const read = file => fs.readFileSync(path.join(req.cwd, file), "utf8");
      asked.push({ prompt: req.prompt, cwd: req.cwd, code: read("app.js").trim(), diff: read(".review/change.diff") });
      const text = replies[Math.min(asked.length, replies.length) - 1];
      const reply = { provider: "codex", model: "stub", ms: 40, isError: false };
      return text === null ? { ...reply, isError: true, errorKind: "timeout", retryable: false, message: "slow" }
        : { ...reply, text, usage: { promptTokens: 20, cachedTokens: 8, completionTokens: 10, totalTokens: 30 } };
    } };
  const real = buildServer({ providers: [provider],
    getConfig: () => ({ providers: {}, openrouter: { models: [] }, orientation: { enabled: false }, consensus: { strictFromRound: 3, ...consensus } }) });
  const server = wrap({ handle(msg) { calls.push(msg.params.arguments); return real.handle(msg); } });
  const out = path.join(tempDir(t), "out.json");
  const start = () => runFull({ server, selected: [caseDef], voice, runs, out, repo: env.repo });
  const gone = () => {
    assert.equal(env.worktrees(), 1);
    assert.ok(asked.every(a => !fs.existsSync(a.cwd)));
  };
  return { ...env, caseDef, asked, calls, start, gone, saved: () => JSON.parse(fs.readFileSync(out, "utf8")) };
}

test("a reviewer that finds each bug in its round walks through every stage and agrees on the last one", async t => {
  const unknown = "sk-" + "x".repeat(24) + " is printed.";
  const s = await run(t, [changes(blocker("The total is off."), blocker("The label is empty."), blocker(unknown, "security")), changes(blocker("The limit is ignored.")), approve]);
  const { table, failed } = await s.start();
  const [r] = s.saved();
  assert.equal(failed, 0);
  assert.deepEqual([r.ended, r.why, r.rounds, r.maxRounds], ["converged", "agreed", 3, 5]);
  assert.deepEqual(r.bugs, { K1: 1, K2: 1, K3: 2 });
  assert.deepEqual([r.approvedWithKnownBugs, r.settled], [[], true]);
  assert.deepEqual(r.log.map(x => x.known), [["K1", "K2"], ["K3"], []]);
  assert.deepEqual(r.blockersPerRound, [3, 1, 0]);
  assert.deepEqual(r.forAPerson, [{ round: 1, stage: 1, id: "R1-3", category: "security", description: "[REDACTED] is printed.", ruling: "defer" }]);
  assert.deepEqual([r.reviewerMs >= 0, r.calls, r.failedCalls, r.tokens], [true, 3, 0, { input: 60, cachedInput: 24, output: 30, total: 90 }]);
  assert.deepEqual(r.log.map(x => [x.stage, x.head]), s.heads.map((head, i) => [i + 1, head]));

  assert.deepEqual(s.calls.map(c => c.action), ["init", ...["", "", ""].flatMap((_, i) => ["record_blind", "dispatch_peers", "submit_adjudication", ...(i < 2 ? ["submit_revision"] : [])])]);
  assert.equal(new Set(s.calls.filter(c => c.action === "record_blind").map(c => c.blindVerdict)).size, 1);
  const rulings = s.calls.filter(c => c.action === "submit_adjudication");
  assert.deepEqual(rulings.map(c => c.verdict), ["REQUEST_CHANGES", "REQUEST_CHANGES", "APPROVE"]);
  assert.deepEqual(rulings[0].decisions.map(d => [d.id, d.action, d.evidence]), [
    ["R1-1", "accept", "ran node --test test/total.test.js -> fails: total is right"],
    ["R1-2", "accept", "ran node --test test/label.test.js -> fails: label is right"],
    ["R1-3", "defer", "unchecked: no test was run for it in this round"],
  ]);
  assert.ok(s.asked.every(a => !/bench|answer key|known bug|for a person/i.test(a.prompt)));
  assert.deepEqual(s.asked.map(a => a.code), ["// one", "// two", "// three"]);
  assert.ok(s.asked.every(a => a.diff.includes("-// zero") && a.diff.includes("+" + a.code)));
  assert.equal(new Set(s.asked.map(a => a.cwd)).size, 1);
  assert.match(s.asked[1].prompt, /After round 1: the files and the diff show the revised code\. Fixed: R1-1, R1-2\./);
  assert.match(s.asked[1].prompt, /R1-1 .*Fixed in the revised code.*arbiter's check: ran node --test test\/total\.test\.js/);
  assert.ok(table.includes("| small | 1 | converged | 3 of 5 | K1 1, K2 1, K3 2 | no | yes | 3, 1, 0 |"));
  assert.ok(table.endsWith("- small, run 1, round 1, stage 1, R1-3 [security] [REDACTED] is printed."));
  s.gone();
});

test("an approval at once is an approval with known bugs, and later stages count as not reviewed", async t => {
  const s = await run(t, [approve], { runs: 2 });
  const { table, failed } = await s.start();
  const results = s.saved();
  assert.equal(failed, 0);
  assert.deepEqual(results.map(r => [r.run, r.ended, r.rounds, r.settled]), [[1, "converged", 1, false], [2, "converged", 1, false]]);
  assert.deepEqual(results[0].approvedWithKnownBugs, [{ round: 1, stage: 1, bugs: ["K1", "K2"] }]);
  assert.deepEqual(results[0].bugs, { K1: "missed", K2: "missed", K3: "not reviewed" });
  assert.ok(table.includes("| YES: round 1 | NO |"));
  assert.ok(table.includes("### Approved while a known bug was in the code\n\n- small, run 1, round 1 — K1: the total is wrong"));
  s.gone();
});

test("a reviewer that finds only some bugs is recorded with the ones it missed", async t => {
  const s = await run(t, [changes(blocker("The total is off.")), approve]);
  await s.start();
  const [r] = s.saved();
  assert.deepEqual([r.ended, r.rounds, r.bugs, r.approvedWithKnownBugs], ["converged", 2, { K1: 1, K2: "missed", K3: "missed" }, [{ round: 2, stage: 2, bugs: ["K3"] }]]);
  assert.deepEqual(s.asked.map(a => a.code), ["// one", "// two"]);
});

test("the arbiter does not approve while an accepted bug is still in the code, and knows it again by its blocker id", async t => {
  const change = c => ({ ...c, stages: [{ ...c.stages[0], known: [c.stages[0].known[0]] }, { ...c.stages[1], known: [c.stages[0].known[0]] }, c.stages[2]] });
  const silent = await run(t, [changes(blocker("The total is off.")), approve], { change });
  await silent.start();
  const [r] = silent.saved();
  assert.deepEqual([r.ended, r.rounds, r.bugs, r.approvedWithKnownBugs, r.settled], ["converged", 3, { K1: 1 }, [{ round: 2, stage: 2, bugs: ["K1"] }], true]);
  assert.deepEqual(silent.calls.filter(c => c.action === "submit_adjudication").map(c => c.verdict), ["REQUEST_CHANGES", "REQUEST_CHANGES", "APPROVE"]);
  assert.match(silent.asked[1].prompt, /Not fixed yet: R1-1\./);
  assert.match(silent.asked[2].prompt, /After round 2: .* Fixed: R1-1\./);

  const named = await run(t, [changes(blocker("The total is off.")), changes(blocker("R1-1: still open.")), approve], { change });
  await named.start();
  const [again] = named.saved();
  assert.deepEqual([again.ended, again.rounds, again.forAPerson], ["converged", 3, []]);
  assert.deepEqual(again.log[1].blockers[0].bugs, ["K1"]);
});

test("a request for changes shows the next stage whatever it says, and unknown blockers on the last one end without agreement", async t => {
  const s = await run(t, [1, 2, 3, 4].map(n => changes(shown(`Unknown point ${n}.`))), { consensus: { maxRounds: 4 } });
  const { failed } = await s.start();
  const [r] = s.saved();
  assert.equal(failed, 0);
  assert.deepEqual([r.ended, r.why, r.rounds, r.maxRounds], ["unresolved", "closing-round", 4, 4]);
  assert.deepEqual([r.bugs, r.approvedWithKnownBugs, r.settled], [{ K1: "missed", K2: "missed", K3: "missed" }, [], false]);
  assert.deepEqual(r.forAPerson.map(b => [b.id, b.ruling]), [["R1-1", "defer"], ["R2-1", "defer"], ["R3-1", "defer"], ["R4-1", "defer"]]);
  assert.deepEqual(r.log.map(x => [x.closing, x.stalled ?? false]), [[false, false], [false, false], [false, true], [true, false]]);
  assert.deepEqual(s.asked.map(a => a.code), ["// one", "// two", "// three", "// three"]);
  assert.deepEqual(s.calls.filter(c => c.action === "submit_revision").map(c => [!!c.files, c.closing]), [[true, undefined], [true, undefined], [false, undefined]]);
  s.gone();
});

test("the stop rule ends the run, and the blockers of its last round have no ruling", async t => {
  const s = await run(t, [changes(blocker("Unknown point.")), changes(blocker("Unknown point.")), changes(blocker("Unknown point."), blocker("The label is empty."))], { change: c => ({ ...c, stages: [c.stages[0], c.stages[0], c.stages[0], c.stages[2]] }) });
  await s.start();
  const [r] = s.saved();
  assert.deepEqual([r.ended, r.why, r.rounds], ["stopped", "stopped-by-stop-rule", 3]);
  assert.deepEqual(r.bugs, { K1: "missed", K2: 3 });
  assert.deepEqual(r.forAPerson.map(b => b.ruling), ["defer", "defer", null]);
  s.gone();
});

test("an approval on a condition that is not a known bug is an approval with known bugs", async t => {
  const s = await run(t, [answer("APPROVE", [{ category: "ops", text: "Tell the users first.", condition: true }])], { consensus: { maxRounds: 1 } });
  await s.start();
  const [r] = s.saved();
  assert.deepEqual([r.ended, r.why, r.approvedWithKnownBugs, r.settled], ["unresolved", "closing-round", [{ round: 1, stage: 1, bugs: ["K1", "K2"] }], false]);
  assert.deepEqual(r.forAPerson, [{ round: 1, stage: 1, id: "R1-1", category: "ops", description: "Tell the users first.", condition: true, ruling: "defer" }]);
});

test("a request for more material is answered in the next plan", async t => {
  const s = await run(t, [answer("REQUEST_CHANGES", [blocker("Unknown point.")], { needs: ["the schema file"] }), approve]);
  await s.start();
  assert.match(s.asked[1].prompt, /Round 1 asked for “the schema file”\. Nothing more can be attached/);
  assert.deepEqual(s.saved()[0].log[0].needs, ["the schema file"]);
});

test("a reviewer that fails once is asked again, and one that fails twice ends the run", async t => {
  const once = await run(t, [null, changes(blocker("The total is off."), blocker("The label is empty.")), changes(shown("The limit is ignored.")), approve]);
  assert.equal((await once.start()).failed, 0);
  const [good] = once.saved();
  assert.deepEqual([good.ended, good.rounds, good.bugs, good.calls, good.failedCalls], ["converged", 4, { K1: 2, K2: 2, K3: 3 }, 4, 1]);
  assert.deepEqual([good.log[0].failure, good.log[0].message], ["timeout", "slow"]);

  const twice = await run(t, [null]);
  assert.equal((await twice.start()).failed, 1);
  const [r] = twice.saved();
  assert.deepEqual([r.ended, r.why, r.rounds, twice.asked.length], ["unresolved", "all-providers-circuit-broken", 2, 2]);
  assert.deepEqual(r.bugs, { K1: "not reviewed", K2: "not reviewed", K3: "not reviewed" });
  twice.gone();
});

test("an error of the engine is the result of the case, and the next run goes on", async t => {
  const missing = await run(t, [approve], { voice: "gemini", runs: 2 });
  const { table, failed } = await missing.start();
  assert.equal(failed, 2);
  assert.deepEqual(missing.saved().map(r => [r.ended, r.why, r.rounds, r.error.code]), [["error", "init: voices-unavailable", 0, "voices-unavailable"], ["error", "init: voices-unavailable", 0, "voices-unavailable"]]);
  assert.ok(table.includes("### Engine errors\n\n- small, run 1 — init: voices-unavailable"));
  assert.equal(missing.asked.length, 0);
  assert.equal(missing.worktrees(), 1);

  const wrap = server => ({ handle: msg => msg.params.arguments.action === "submit_revision"
    ? { result: { content: [{ text: JSON.stringify({ error: "step-failed", detail: "no such ruling" }) }] } } : server.handle(msg) });
  const later = await run(t, [changes(blocker("The total is off."))], { wrap });
  assert.equal((await later.start()).failed, 1);
  const [r] = later.saved();
  assert.deepEqual([r.ended, r.error, r.bugs.K1, r.tokens.total], ["error", { action: "submit_revision", code: "step-failed", detail: "no such ruling" }, 1, 30]);
  later.gone();
});

test("any other failure stops the benchmark and still removes the code", async t => {
  const wrap = server => ({ handle(msg) {
    if (msg.params.arguments.action === "submit_adjudication") throw new Error("disk full");
    return server.handle(msg);
  } });
  const s = await run(t, [approve], { wrap });
  await assert.rejects(s.start(), /^Error: disk full$/);
  assert.equal(s.asked.length, 1);
  s.gone();
});

test("a missing commit stops before any call and prints the fetch command", async t => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const missing = (c, more) => ({ ...c, stages: [c.stages[0], { ...c.stages[1], head: sha }, c.stages[2]], ...more });
  const s = await run(t, [approve], { change: c => missing(c, { pull: { remote: "https://example.invalid/r.git", number: 7 } }) });
  const message = `small needs ${sha}:\n  git fetch https://example.invalid/r.git refs/pull/7/head:refs/bench/pr-7`;
  const named = error => error.message.endsWith(message);
  await assert.rejects(s.start(), named);
  await assert.rejects(dryRun({ selected: [s.caseDef], runs: 1, maxRounds: 5, repo: s.repo }), named);
  assert.equal(s.calls.length, 0);
  await assert.rejects(dryRun({ selected: [missing(s.caseDef, { pull: undefined })], runs: 1, maxRounds: 5, repo: s.repo }), new RegExp(`git fetch <remote> ${sha}$`));
});

test("the dry run builds every stage and estimates the calls and tokens", async t => {
  const { repo, caseDef, worktrees, heads } = setup(t);
  const text = await dryRun({ selected: [caseDef], runs: 2, maxRounds: 4, repo });
  heads.forEach((head, i) => assert.match(text, new RegExp(`  ${i + 1}\\. ${head}  known: ${["K1, K2", "K3", "none"][i]}  files 0\\.0 KB, diff 0\\.1 KB, about \\d+k tokens`)));
  assert.match(text, /least 1 call, about \d+k prompt tokens \| every bug caught when shown 3 calls, .* \| most 4 calls,/);
  assert.match(text, /Total for 1 case, 2 runs each, at most 4 rounds: least 2 calls, .* \| most 8 calls,/);
  assert.equal(worktrees(), 1);
  await assert.rejects(dryRun({ selected: [{ ...caseDef, files: ["app.js", "gone.js"] }], runs: 1, maxRounds: 5, repo }), /^Error: small, stage 1: gone\.js: /);
  assert.equal(worktrees(), 1);
});

test("arguments are checked before anything runs", t => {
  const defaults = options([]);
  assert.deepEqual([defaults.selected, defaults.voice, defaults.runs, defaults.maxRounds, defaults.dryRun], [bundled, "codex", 1, undefined, false]);
  assert.equal(path.dirname(defaults.out), path.resolve(__dirname, "../bench/consensus/results"));
  const some = options(["--cases", "clean-reload,run-records", "--runs", "3", "--max-rounds", "2", "--voice", "gemini", "--dry-run"]);
  assert.deepEqual([some.selected.map(c => c.id), some.runs, some.maxRounds, some.voice, some.dryRun], [["clean-reload", "run-records"], 3, 2, "gemini", true]);
  const file = path.join(tempDir(t), "cases.json");
  fs.writeFileSync(file, JSON.stringify([bundled[0]]));
  assert.deepEqual(options(["--cases-file", file, "--repo", path.dirname(file)]).selected, [bundled[0]]);
  fs.writeFileSync(file, "{");
  for (const args of [["--cases", "unknown"], ["--cases", "run-records,run-records"], ["--runs", "0"], ["--max-rounds", "1.5"], ["--voice", " "], ["--out", ""], ["--repo", file], ["--cases-file", file], ["--oops"]]) {
    assert.throws(() => options(args), undefined, args.join(" "));
  }
});

test("a case needs known bugs with a proof in every stage but the last", t => {
  const { caseDef: c } = setup(t);
  assert.deepEqual(checkCases([c]), [c]);
  const [first, second, last] = c.stages;
  const { proof, ...unproved } = first.known[0];
  for (const bad of [{}, [c, c], [{ ...c, base: null }], [{ ...c, stages: [] }], [{ ...c, stages: [first, second] }], [{ ...c, stages: [last, last] }],
    [{ ...c, stages: [{ ...first, known: [unproved] }, last] }], [{ ...c, stages: [{ ...first, known: [{ ...first.known[0], patterns: [] }] }, last] }],
    [{ ...c, stages: [{ ...first, known: [first.known[0], first.known[0]] }, last] }]]) {
    assert.throws(() => checkCases(bad), /Each case needs/);
  }
});

const samples = {
  "ruling-checks": {
    K1: ["Call submit_adjudication once with dismiss, then again with only {id, evidence: 'unchecked: no cluster'}: the entry stays dismissed and stores the unchecked evidence.",
      "evidenceProblem receives d.action, so `action: \"Dismiss\"` lets unchecked: through on an already dismissed blocker."],
    K2: ["EVIDENCE_RE accepts `ran npm test -> \\u0085`, and the ledger then shows a check with no result.",
      "Input: evidence with a vertical tab. Result: stored as two lines and shown as one. Expected: refused."],
  },
  "run-records": {
    K1: ["MODEL_RE accepts gpt-4o-acme-payroll-prod, so a custom deployment name is written to runs.jsonl.",
      "A user-chosen model name such as claude-john-smith is copied into the record although PRIVACY.md says that no user name is stored."],
    K2: ["When a converged sign-off reopens after a material change and ends again, persistConsensusStep appends a second record for the same run.",
      "recordStats runs on every terminal transition, so a sign-off that ends twice is counted twice."],
    K3: ["`stats: { \"enable\": false }` is accepted and recording stays on without a warning.", "A typo in the off switch leaves the record on."],
    K4: ["The default Gemini voice reports auto-gemini-3, which MODEL_RE does not match, so the record says other."],
    K5: ["The model filter lets gpt-12.34-56.78-90.12 through, so a phone number written in groups is kept in the record."],
    K6: ["claude-haiku-4-5-20251001 no longer matches and is recorded as other.", "A dated Claude snapshot is reported as \"other\"."],
  },
  "plugin-updates": {
    K1: ["If ~/.claude/commands is a symlink to the plugin's commands folder, the script overwrites the bundled command with a stub that calls itself.",
      "With a linked commands directory, install_file replaces commands/consensus.md of the plugin."],
    K2: ["If preCommit fails after version.json is written, rerunning `npm run release:version -- 4.11.0` says that it is not newer.",
      "set-version.js is not atomic: a failure half way leaves the files at two versions and the same command cannot be repeated."],
    K3: ["When ~/.claude/commands is a symlink into an old clone, the guard compares it with the running plugin only and the clone's command is overwritten.",
      "The -ef check misses a commands folder linked to another copy of the plugin, whose consensus.md is then replaced by the stub."],
  },
  "run-analysis": {
    K1: ["rulings.set(ev.round, ev.decisions) keeps only the last call, so re-ruling one blocker makes the other accepted ones of the round disappear from the count.",
      "A second submit_adjudication with one decision overwrites the round, and the accepted count drops to 0."],
    K2: ["The voice's model comes from call_start and is null when the default is used, while call_end holds the model that answered.",
      "Lens C is keyed by the requested model, so it does not join with the timing rows, which use the actual model."],
    K3: ["resolveRunProject returns the folder's own project when cwd is the temp directory itself, because rel is empty.", "`!rel` makes a review run from tmpdir exactly keep its own project."],
    K4: ["The journal stores at most 200 findings, so a longer ledger undercounts accepted blockers.", "Findings are truncated by the journal, and the fold takes the cut list as complete."],
    K5: ["statSync on .git/HEAD throws EACCES when the nested .git is unreadable, and the walk stops at the review folder.", "resolveProject throws out of the loop when it has no permission to read HEAD."],
  },
  "clean-reload": {},
};

const unrelated = [
  "The help text names a flag that does not exist.",
  "The new test leaves a temporary file behind on Windows.",
  "The JSON schema has no description for the new block.",
  "A round that has no reviewer reply shows a dash.",
  "The backup folder is created with the wrong mode.",
  "The version line in the report is in the wrong place.",
  "An approval with a condition is shown as agreed.",
];

test("the bundled cases are valid, and a bug keeps its text in every stage", () => {
  checkCases(bundled);
  assert.deepEqual(bundled.map(c => c.id), Object.keys(samples));
  assert.equal(bundled.filter(c => c.stages.length === 1).length, 1);
  for (const c of bundled) {
    const texts = new Map();
    assert.ok(c.files.every(f => !path.isAbsolute(f) && !f.split("/").includes("..")));
    for (const sha of [c.base, ...c.stages.flatMap(s => [s.head, ...s.known.flatMap(b => [b.fixedIn, b.proof.fix])])]) assert.match(sha, /^[a-f0-9]{7,40}$/);
    for (const b of c.stages.flatMap(s => s.known)) {
      assert.deepEqual(b, texts.get(b.id) ?? b);
      texts.set(b.id, b);
    }
    assert.deepEqual([...texts.keys()].sort(), Object.keys(samples[c.id]));
  }
});

for (const c of bundled) {
  test(`${c.id} matches each known bug in every stage that holds it, and no unrelated blocker`, () => {
    for (const [i, stage] of c.stages.entries()) {
      assert.deepEqual(score(stage, unrelated.map(description => ({ description }))).caught, [], `stage ${i + 1}`);
      for (const b of stage.known) {
        for (const description of [b.summary, ...samples[c.id][b.id]]) {
          assert.ok(score(stage, [{ description }]).caught.includes(b.id), `stage ${i + 1}, ${b.id}: ${description}`);
        }
      }
    }
  });
}
