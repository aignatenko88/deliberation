"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { buildServer } = require("../server/mcp/index.js");
const cases = require("../bench/consensus/cases.json");
const { score } = require("../bench/consensus/score.js");
const { gitIn, options, runBenchmark, withCode } = require("../bench/consensus/run.js");

const samples = {
  "estimate-budget": [
    "The estimated total can exceed maxWallMs when five rounds would take 225s.",
    "The per-round high end is longer than the entire reviewer budget.",
    "Before dispatch the progress line prints reviewers 0ms of 1m.",
  ],
  subsecond: ["A 250ms budget rounds down to 0s on the progress line."],
  "verdict-first-line": [
    "The first verdict wins even if the last line explicitly rejects the change.",
    "A Markdown blockquote can override the real vote with APPROVE.",
    "NOTES swallows the next BLOCKERS section, losing its tagged bullets.",
  ],
  "parser-five": [
    "Echoing VERDICT: APPROVE | REQUEST_CHANGES | REJECT is enough to approve.",
    "A note quoting `VERDICT: APPROVE` beats a heading followed by REJECT.",
    "A bare APPROVE on the last line of NOTES supplies the vote.",
    "Deduplication lets an earlier aside suppress the matching blocker.",
    "The continuation line **CONDITION:** disappears after a category-only bullet.",
  ],
  "numbered-bullets": ["BULLET_RE skips numbered items such as 2) [ops] fix rollback."],
  "clean-tests": [],
};

const negatives = [
  "The reviewer budget is applied twice when computing remaining time.",
  "The per-round range is missing when the price is unknown.",
  "At 0ms the host timer should be omitted.",
  "Progress rounds 1500ms up to 2s. It shows 0s for zero elapsed time.",
  "A verdict in a fenced code block is not ignored.",
  "NOTES truncates the description of a very long note.",
  "The REJECT reply contains two blockers with identical text but different categories.",
  "A missing category after a bullet drops a condition even without formatting.",
  "Numbered headings are incorrectly treated as notes.",
];

test("case definitions have complete fields, valid revisions and unique IDs", () => {
  const commit = /^[a-f0-9]{7,40}$/;
  assert.deepEqual(cases.map(c => c.id), Object.keys(samples));
  for (const c of cases) {
    for (const field of ["id", "title", "decision", "bar"]) assert.match(c[field], /\S/);
    assert.equal(c.expert, "code-reviewer");
    assert.match(c.head, commit);
    if (c.base !== null) assert.match(c.base, commit);
    assert.ok(Array.isArray(c.files) && c.files.length);
    for (const file of c.files) {
      assert.match(file, /\S/);
      assert.ok(!path.isAbsolute(file) && !file.split("/").includes(".."));
    }
    assert.ok(Array.isArray(c.known));
    assert.deepEqual(c.known.map(b => b.id), samples[c.id].map((_, i) => `K${i + 1}`));
    for (const b of c.known) {
      assert.match(b.summary, /\S/);
      assert.match(b.fixedIn, commit);
      assert.ok(Array.isArray(b.patterns) && b.patterns.length);
      for (const pattern of b.patterns) {
        assert.match(pattern, /\S/);
        assert.doesNotThrow(() => new RegExp(pattern, "i"));
      }
    }
  }
});

for (const c of cases) {
  test(`${c.id} matches each described bug and rejects unrelated blockers`, () => {
    c.known.forEach((bug, i) => {
      for (const description of [bug.summary, samples[c.id][i]]) {
        assert.deepEqual(score(c, [{ description }]).caught, [bug.id], description);
      }
    });
    const result = score(c, negatives.map(description => ({ description })));
    assert.deepEqual(result.other, negatives);
  });
}

test("one blocker can catch two bugs and repeated hits count once", () => {
  const [total, range] = samples["estimate-budget"];
  const findings = [range + " " + total, "A separate failure", total].map(description => ({ description }));
  assert.deepEqual(score(cases[0], findings), { caught: ["K1", "K2"], missed: ["K3"], other: ["A separate failure"] });
  assert.deepEqual(score(cases[0], []), { caught: [], missed: ["K1", "K2", "K3"], other: [] });
  assert.deepEqual(score(cases[0], [{ description: "The per-round estimate can exceed the budget." }]).caught, ["K2"]);
  assert.deepEqual(score(cases[0], [{ description: "formatEstimate ignores maxWallMs." }]).caught, ["K1"]);
});

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("score CLI scores external findings without a server", t => {
  const file = path.join(tempDir(t), "findings.json");
  fs.writeFileSync(file, JSON.stringify([{ description: "A positive sub-second time shows as 0s" }, { description: "Another issue" }]));
  const fd = fs.openSync(file + ".out", "w");
  try {
    execFileSync(process.execPath, [require.resolve("../bench/consensus/score.js"), "--case", "subsecond", "--findings", file],
      { stdio: ["ignore", fd, "ignore"] });
  } finally {
    fs.closeSync(fd);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(file + ".out", "utf8")), { caught: ["K1"], missed: [], other: ["Another issue"] });
});

test("runner checks arguments before any dispatch", () => {
  assert.deepEqual(options([]).selected, cases);
  assert.equal(options([]).voice, "codex");
  assert.equal(options([]).runs, 1);
  assert.equal(path.dirname(options([]).out), path.resolve(__dirname, "../bench/consensus/results"));
  for (const args of [["--cases", "subsecond,unknown"], ["--cases", "subsecond,subsecond"], ["--runs", "0"], ["--runs", "1.5"], ["--runs", "NaN"], ["--oops"]]) {
    assert.throws(() => options(args));
  }
});

function stubServer(ask) {
  return buildServer({
    providers: [{
      name: "codex", capabilities: { walksFilesystem: true, canImplement: false },
      async health() { return { ok: true }; },
      async ask(req) { return { provider: "codex", model: "stub", ms: 42, isError: false, ...ask(req) }; },
    }],
    getConfig: () => ({ providers: {}, openrouter: { models: [] }, orientation: { enabled: false } }),
  });
}

test("runner drives one round per checkout, saves raw results and prints all unmatched blockers", async t => {
  const out = path.join(tempDir(t), "out.json");
  const requests = [];
  const calls = [];
  const other = "An unrelated failure when the clock moves backwards.";
  const credential = "sk-" + "x".repeat(24);
  const real = stubServer(req => {
    requests.push(req);
    return requests.length === 1 ? {
      text: `VERDICT: REJECT\n- [ops] ${samples.subsecond[0]}\n- [ops] Logged ${credential}\n- [correctness] ${other}\nNOTES:\n- simplify labels`,
      usage: { promptTokens: 20, cachedTokens: 8, completionTokens: 10, totalTokens: 30 },
    } : { text: "VERDICT: APPROVE" };
  });
  const server = { handle(msg) { calls.push(msg.params); return real.handle(msg); } };
  const checkout = (c, review) => {
    const cwd = fs.realpathSync(tempDir(t));
    for (const file of [...c.files, ...(c.base ? [".review/bench.diff"] : [])]) {
      fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      fs.writeFileSync(path.join(cwd, file), "fixture");
    }
    return review(cwd);
  };
  const opts = options(["--cases", "subsecond,parser-five", "--runs", "2", "--voice", "codex", "--out", out]);
  const { table, failed } = await runBenchmark({ server, checkout, ...opts });
  assert.equal(failed, 0);
  const results = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.deepEqual(results.map(r => [r.id, r.run]), [["subsecond", 1], ["subsecond", 2], ["parser-five", 1], ["parser-five", 2]]);
  assert.equal(new Set(requests.map(r => r.cwd)).size, 4);
  assert.equal(requests.length, 4);
  assert.equal(calls.length, 12);
  for (let i = 0; i < requests.length; i++) {
    const c = opts.selected[Math.floor(i / 2)];
    const steps = calls.slice(i * 3, i * 3 + 3);
    assert.ok(steps.every(s => s.name === "consensus-step"));
    assert.deepEqual(steps.map(s => s.arguments.action), ["init", "record_blind", "dispatch_peers"]);
    const init = steps[0].arguments;
    assert.equal(init.host, "bench");
    assert.deepEqual(init.voices, ["codex"]);
    assert.equal(init.cwd, requests[i].cwd);
    assert.equal(init.expert, c.expert);
    assert.equal(init.decision, c.decision);
    assert.equal(init.bar, c.bar);
    assert.ok(init.prompt.includes(c.title));
    assert.deepEqual(init.files.map(f => f.path), c.base ? [".review/bench.diff", ...c.files] : c.files);
    assert.ok(init.files.every(f => init.prompt.includes(f.path)));
    assert.equal(steps[1].arguments.blindVerdict, calls[1].arguments.blindVerdict);
  }
  const [first, second] = results;
  assert.equal(first.verdict, "REJECT");
  assert.equal(first.model, "stub");
  assert.equal(first.ms, 42);
  assert.ok(Number.isFinite(first.wallMs) && first.wallMs >= 0);
  assert.deepEqual(first.tokens, { input: 20, cachedInput: 8, output: 10, total: 30 });
  assert.equal(first.criticalIssues.length, 3);
  assert.deepEqual(first.notes, ["simplify labels"]);
  assert.deepEqual(first.score, { caught: ["K1"], missed: [], other: ["Logged [REDACTED]", other] });
  assert.ok(!JSON.stringify(results).includes(credential) && !table.includes(credential));
  assert.ok(table.includes("Logged [REDACTED]"));
  assert.equal(second.tokens, null);
  assert.ok(table.includes(`| subsecond | 1 | REJECT | 1/1 (K1) | 2 | ${first.wallMs} | 30 |`));
  assert.ok(table.includes("| parser-five | 2 | APPROVE | 0/5 | 0 |"));
  assert.ok(table.endsWith(other));
});

function twoCommits(t) {
  const repo = tempDir(t);
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: repo, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  git("init", "-q", "-b", "main");
  const [base, head] = ["one", "two"].map(word => {
    fs.writeFileSync(path.join(repo, "app.sh"), `echo ${word}\n`);
    git("add", "app.sh");
    git("commit", "-q", "-m", word);
    return git("rev-parse", "HEAD");
  });
  return { repo, git, base, head };
}

test("a provider error is recorded without a score, the run goes on and the checkout is removed", async t => {
  const server = stubServer(() => ({ isError: true, message: "private detail", errorKind: "auth", retryable: false }));
  const out = path.join(tempDir(t), "out.json");
  const { repo, base, head } = twoCommits(t);
  const seen = [];
  const checkout = (def, review) => withCode(def, cwd => {
    seen.push(cwd);
    assert.match(fs.readFileSync(path.join(cwd, ".review/bench.diff"), "utf8"), /-echo one\n\+echo two/);
    return review(cwd);
  }, gitIn(repo));
  const { table, failed } = await runBenchmark({ selected: [privateCase(head, base)], voice: "codex", runs: 2, out, server, checkout });
  assert.equal(failed, 2);
  assert.equal(new Set(seen).size, 2);
  assert.ok(seen.every(cwd => !fs.existsSync(cwd)));
  const results = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.deepEqual(results.map(r => [r.id, r.run, r.error, "score" in r]), [
    ["private-one", 1, "No successful reviewer response for private-one.", false],
    ["private-one", 2, "No successful reviewer response for private-one.", false],
  ]);
  assert.ok(table.includes("| private-one | 1 | ERROR | — | — | — | — |"));
  assert.ok(table.includes("### Runs without a reviewer response"));
  assert.ok(!JSON.stringify(results).includes("private detail") && !table.includes("private detail"));
});

test("the reviewer sees the code of one commit and no history that could hold the fix", async t => {
  const { repo, git, base, head } = twoCommits(t);
  await withCode({ head: base, base: null }, async cwd => {
    const own = gitIn(cwd);
    assert.equal(fs.readFileSync(path.join(cwd, "app.sh"), "utf8"), "echo one\n");
    assert.equal(own("log", "--all", "--format=%s").toString(), "Code under review\n");
    assert.equal(own("status", "--porcelain").toString(), "");
    assert.equal(own("remote").toString(), "");
    for (const sha of [base, head]) assert.throws(() => own("cat-file", "-e", sha));
    assert.ok(!fs.existsSync(path.join(cwd, ".review")));
  }, gitIn(repo));
  assert.equal(git("status", "--porcelain"), "");
  await assert.rejects(withCode({ head: "0".repeat(40) }, () => assert.fail("must not run"), gitIn(repo)), /^Error: Could not check out 0+\. /);
});

test("a failure other than a missing reviewer response still stops the run", async t => {
  const server = stubServer(() => ({ text: "VERDICT: APPROVE" }));
  const out = path.join(tempDir(t), "out.json");
  const checkout = () => { throw new Error("disk full"); };
  await assert.rejects(runBenchmark({ ...options(["--cases", "subsecond"]), out, server, checkout }), /^Error: disk full$/);
});

function privateCase(head, base, extra = {}) {
  return {
    id: "private-one", title: "A private change", head, base, files: ["app.sh"], expert: "code-reviewer",
    decision: "Is this change safe to merge as it is?", bar: "A concrete defect.",
    known: [{ id: "K1", summary: "scored by hand" }], ...extra,
  };
}

test("a case file and --repo run cases from another repository, and bugs without patterns are left for hand scoring", async t => {
  const repo = tempDir(t);
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: repo, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "app.sh"), "echo one\n");
  git("add", "app.sh");
  git("commit", "-q", "-m", "one");
  const base = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "app.sh"), "echo two\n");
  git("commit", "-q", "-am", "two");
  const head = git("rev-parse", "HEAD");
  const file = path.join(tempDir(t), "cases.json");
  fs.writeFileSync(file, JSON.stringify([privateCase(head, base)]));
  const seen = [];
  const server = stubServer(req => {
    seen.push(fs.readFileSync(path.join(req.cwd, ".review/bench.diff"), "utf8"), fs.readFileSync(path.join(req.cwd, "app.sh"), "utf8"));
    return { text: "VERDICT: REQUEST_CHANGES\n- [correctness] The script prints the wrong word." };
  });
  const out = path.join(tempDir(t), "out.json");
  const opts = options(["--cases-file", file, "--repo", repo, "--out", out]);
  assert.equal(opts.repo, path.resolve(repo));
  const { table, failed } = await runBenchmark({ server, ...opts });
  assert.equal(failed, 0);
  assert.ok(seen[0].includes("-echo one") && seen[0].includes("+echo two"));
  assert.equal(seen[1], "echo two\n");
  const [result] = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.deepEqual(result.score, { caught: [], missed: [], other: ["The script prints the wrong word."], unscored: ["K1"] });
  assert.ok(table.includes("| private-one | 1 | REQUEST_CHANGES | 0/0 +1 by hand | 1 |"));
  assert.equal(git("worktree", "list").split("\n").length, 1);
});

test("a case file must be valid and --repo must be a directory", t => {
  const dir = tempDir(t);
  const write = (name, value) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
    return file;
  };
  const good = privateCase("abc", null);
  const { id, ...noId } = good;
  for (const file of [
    write("bad.json", "{"),
    write("object.json", { cases: [good] }),
    write("no-id.json", [noId]),
    write("dupe.json", [good, good]),
    write("bad-files.json", [{ ...good, files: "app.sh" }]),
    write("no-known.json", [{ ...good, known: undefined }]),
  ]) {
    assert.throws(() => options(["--cases-file", file]), /case/i);
  }
  assert.deepEqual(options(["--cases-file", write("ok.json", [good])]).selected, [good]);
  assert.throws(() => options(["--repo", path.join(dir, "missing")]), /--repo/);
  assert.throws(() => options(["--repo", write("plain.txt", "x")]), /--repo/);
});
