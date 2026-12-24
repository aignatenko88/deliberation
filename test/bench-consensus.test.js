"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");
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
  "uninstall-script": [
    "`rm -rf \"$CACHE_BASE/deliberation/\"` wipes the directory where core/paths.js also puts sessions, runs and debug.jsonl.",
    "`rm -rf \"$HOME/.claude/rules/deliberation/\"` throws away rule files that the user customised.",
    "The script ends with `Uninstall complete` and status 0 even after printing that MCP entries remain.",
  ],
  "certification-ci": [
    "Two pull requests at one SHA both start at seq 1, and the second publish fails with a conflicting registration.",
    "Neither the receipt nor the attestation includes base.ref, so a review for main also certifies a merge into release.",
    "`pull_request_target` omits the `edited` type, so the previous green status stands after the base is switched.",
    "prepare calls chain without the registered statuses, so a deleted certification is not detected and its sequence is reused.",
  ],
  "session-store": [
    "sanitizeRecord caps opinions and verdicts but writes `question` uncapped, so a multi-megabyte plan goes to disk in full.",
    "scrubSecrets does not recognise postgres://user:password@host, so database credentials in a prompt are written in clear text.",
  ],
  "stdio-transport": ["chunk.toString() on each Buffer corrupts a UTF-8 sequence that spans two data events."],
  "wall-time-budget": ["Only errorKind === 'timeout' increments the streak, so a peer failing with network or auth errors every round is never removed."],
  "run-analytics": ["aggregateByModel pushes e.ms for errored events too, so one 600 s timeout becomes the model's p95."],
  "model-records-followup": ["parseCompletion throws while the return object is built, so usage never reaches the caller and the debug log shows no tokens."],
  "bedrock-provider": [
    "pinAlias passes openrouter.defaults for every provider, so a Bedrock record inherits a preset its endpoint rejects.",
    "askAllDelegates applies maxFanout before the health filter, so an unhealthy Bedrock record displaces a working Ollama one.",
    "The new health filter drops records behind a custom apiBase such as vLLM when OPENROUTER_API_KEY is unset.",
  ],
  "clean-date-note": [],
  "clean-denied-tool": [],
  "clean-extension-manifest": [],
  "clean-sandbox-dirs": [],
  "clean-attachments": [],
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

// Per new bug: other ways to describe it, then other complaints about the same code.
const wording = {
  "uninstall-script": {
    K1: [[
      "The comment calls it a Grok dedup cache, but the same folder is the parent of saved sessions and signed records, so an uninstall silently destroys them.",
      "Uninstalling permanently loses the user's run journals and sign-off receipts because the complete cache directory is removed.",
      "The recursive delete of $XDG_CACHE_HOME/deliberation takes `sessions/` and `carry/` files with it.",
    ], [
      "When DELIBERATION_CACHE points elsewhere, the Grok file cache is left behind and nothing tells the user.",
      "A relative XDG_CACHE_HOME is ignored here but honoured by the server, so the wrong cache folder is removed.",
      "The MCP entries are removed before the user confirms, so a running session loses its tools.",
    ]],
    K2: [[
      "Locally modified rules are deleted without a backup, unlike the aliases, which get a byte comparison.",
      "A user's own .md file placed in the rules directory disappears on uninstall.",
      "rm -rf on ~/.claude/rules/deliberation also removes hand-written rule files that setup never installed.",
    ], [
      "Rules that an older version installed under another name stay in place.",
      "If the rules folder is a symlink, the trailing slash makes rm -rf empty the folder it points to.",
      "The alias loop removes a user-edited command when cmp is not installed.",
    ]],
    K3: [[
      "`rm -rf ... 2>/dev/null || true` hides a permission error and the next line still claims the rules were removed.",
      "A failed removal is not reflected in the exit code, so callers treat a partial uninstall as success.",
      "When `claude mcp remove` fails, the script still prints Uninstall complete and exits 0.",
    ], [
      "The final message asks for a restart even if no server was registered.",
      "With the plugin root unset, every alias is reported as untouched even if it is identical to the bundled one.",
      "The script exits 1 when the claude command is not on PATH.",
    ]],
  },
  "certification-ci": {
    K1: [[
      "The status contexts live on the head commit, so a second PR opened from the same branch against release inherits the first PR's green status.",
      "registrations() never filters by pull request number, so verification fails with `registered but missing or changed` for an unrelated certificate.",
      "If two pull requests share a head commit, the certificate of one blocks the other.",
    ], [
      "A fork pull request can post a comment that looks like a certification.",
      "The workflow does not pass the pull request number when it is started by hand.",
      "Comments beyond the first 100 on a pull request are ignored.",
    ]],
    K2: [[
      "The signed payload does not bind the target branch.",
      "Changing the PR's base branch keeps the certification valid as long as the merge base stays the same, although the review was for main.",
      "After a retarget from main to release the old certification still verifies.",
    ], [
      "The signer list is read from the base commit, so a new signer needs a separate pull request first.",
      "The attestation does not record who ran the publish command.",
      "A certification for a draft pull request is refused although the review is complete.",
    ]],
    K3: [[
      "A push to the base branch does not trigger verification, so a certification for an outdated base stays green.",
      "No event fires the workflow after the PR base changes.",
      "The workflow never runs when a pull request is retargeted.",
    ], [
      "The workflow runs on every issue comment and can use up the runner minutes.",
      "An edited comment from a user without write access starts a needless run.",
      "cancel-in-progress is false, so several runs for one pull request queue up.",
    ]],
    K4: [[
      "If the comment for seq 1 is removed and a new commit is pushed, the chain starts over at 1: registrations are only read from the new head's statuses.",
      "Statuses of previous heads are never consulted; deleting the last certification hides that it ever existed.",
      "A maintainer can delete an unwanted certification from an earlier commit and nothing notices the gap.",
    ], [
      "The old certification comment of a maintainer who left the organisation is still accepted.",
      "Two runs of publish at the same time can both register the same sequence number.",
      "The marker regex accepts a sequence number too large to be a safe integer.",
    ]],
  },
  "session-store": {
    K1: [[
      "MAX_TEXT_BYTES is not applied to the prompt.",
      "A 5 MB prompt is stored whole: only scrubSecrets runs on record.question, never capText.",
      "Every stored text has a size cap except the question.",
    ], [
      "capText can cut a multi-byte character in half.",
      "Finding a question means a linear scan over all saved records.",
      "An annotation longer than the limit is rejected instead of cut.",
    ]],
    K2: [[
      "Connection strings with embedded credentials survive the scrubber.",
      "`Authorization: Token abc` headers are stored verbatim because only Bearer is matched.",
      "A password in a URL such as https://user:secret@host ends up in the session file as plain text.",
    ], [
      "file_url values are saved without scrubbing, so a signed URL keeps its signature.",
      "scrubSecrets redacts ordinary words that start with sk- and are long enough.",
      "The session folder is created with default permissions, so other local users can list the record names.",
    ]],
  },
  "stdio-transport": {
    K1: [[
      "Multi-byte characters at a chunk boundary are mangled; set the stream encoding to utf8.",
      "A Cyrillic prompt larger than the pipe buffer can reach the handler damaged, because every chunk is decoded on its own and half a character becomes U+FFFD.",
      "Use a StringDecoder: an emoji cut between two reads turns into garbage inside the JSON string.",
    ], [
      "A request line of any length is buffered, so a client that never sends a newline exhausts memory.",
      "Two JSON messages in one chunk are answered out of order.",
      "A final line without a newline is dropped when stdin closes.",
    ]],
  },
  "wall-time-budget": {
    K1: [[
      "A timeout followed by a rate-limit error resets timeoutStreak to 0, so an unhealthy provider that alternates error kinds stays on the panel.",
      "The circuit breaker ignores non-timeout failures; a provider with a revoked key is called in all rounds.",
      "Providers that always fail with a connection error are never dropped by the breaker.",
    ], [
      "A network error is retried at once, without a pause, so the second attempt fails the same way.",
      "The budget is checked only before a round, so one slow peer can still exceed it.",
      "The default Codex timeout is applied only when the request has none, and a timeout of 0 is ignored.",
    ]],
  },
  "run-analytics": {
    K1: [[
      "Latency percentiles mix failed and successful calls.",
      "A provider that fails fast with auth errors looks like the fastest model because its 2 ms errors are in the p50.",
      "Calls that timed out are included in the latency samples, which inflates p95 and triggers a wrong suggestion.",
    ], [
      "percentile() interpolates, so the p95 of two calls is a value no call had.",
      "A model with an error rate of 1 is suggested for a lower reasoning effort instead of a key check.",
      "The recommendation text names a config key that does not exist for local providers.",
    ]],
  },
  "model-records-followup": {
    K1: [[
      "Token counts are lost on the new empty-content error.",
      "When finish_reason is length with empty content, the usage block of the response is discarded.",
      "A call that spent 65k output tokens and returned nothing is now logged as a parse error without usage.",
    ], [
      "maxTokens from the record is dropped when ask-openrouter gets an explicit model.",
      "A whitespace-only answer that passed before now fails the whole round.",
      "The hint tells the user to raise models.<id>.maxTokens even when the record comes from the built-in panel.",
    ]],
  },
  "bedrock-provider": {
    K1: [[
      "providers.openrouter.defaults.reasoning_effort leaks into bedrock calls, which answer 400.",
      "A temperature set for OpenRouter is also applied to Bedrock models.",
      "Bedrock records receive the OpenRouter preset although that endpoint has no presets.",
    ], [
      "reasoningParam is passed for Bedrock but not for Ollama.",
      "The Bedrock endpoint falls back to us-east-1 without a warning when no region is set.",
      "A reasoning effort of none is sent to Bedrock as a string.",
    ]],
    K2: [[
      "Health is checked after the cap: a record without its key takes a slot and the working one is reported as omitted.",
      "With a limit of two, an unavailable model can crowd out a model that would have answered.",
      "Dead Bedrock records consume maxFanout, so fewer healthy voices are asked.",
    ], [
      "The health probe of Bedrock makes a network call on every fan-out.",
      "maxFanout is not validated, so 0 disables every record.",
      "An unavailable Bedrock record is listed twice in the reply.",
    ]],
    K3: [[
      "Keyless proxies regress: health() fails and their records move to unavailable.",
      "A self-hosted gateway set in providers.openrouter.apiBase that does not need an API key is no longer dispatched.",
      "Without an API key every record on a custom endpoint is skipped, although those calls worked before this change.",
    ], [
      "A Bedrock record without an API key gives a confusing line in doctor.",
      "The custom apiBase for Bedrock is read once at start, so a config edit needs a restart.",
      "apiKeyEnv for Bedrock has no effect on the reason shown to the user.",
    ]],
  },
};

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
      if (b.proof === null) continue;
      assert.match(b.proof.fix, commit);
      assert.match(b.proof.test, /^test\/[\w-]+\.test\.js$/);
      assert.ok(Array.isArray(b.proof.names) && b.proof.names.length);
      for (const name of b.proof.names) assert.match(name, /\S/);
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

for (const [id, bugs] of Object.entries(wording)) {
  test(`${id} recognizes other wordings and leaves other complaints for triage`, () => {
    const c = cases.find(entry => entry.id === id);
    assert.deepEqual(Object.keys(bugs), c.known.map(bug => bug.id));
    for (const [bug, [same, others]] of Object.entries(bugs)) {
      assert.ok(same.length >= 3 && others.length >= 3);
      for (const description of same) assert.deepEqual(score(c, [{ description }]).caught, [bug], description);
      for (const description of others) assert.deepEqual(score(c, [{ description }]).caught, [], description);
    }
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
    for (const file of [...c.files, ...(c.base ? [".review/change.diff"] : [])]) {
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
    assert.deepEqual(init.files.map(f => f.path), c.base ? [".review/change.diff", ...c.files] : c.files);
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
    assert.match(fs.readFileSync(path.join(cwd, ".review/change.diff"), "utf8"), /-echo one\n\+echo two/);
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
    seen.push(fs.readFileSync(path.join(req.cwd, ".review/change.diff"), "utf8"), fs.readFileSync(path.join(req.cwd, "app.sh"), "utf8"));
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

function proofRepo(t) {
  const repo = tempDir(t);
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: repo, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  const commit = files => {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
      fs.writeFileSync(path.join(repo, name), text);
      git("add", name);
    }
    git("commit", "-q", "-m", "change");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  const setup = 'const { test } = require("node:test");\nconst assert = require("node:assert/strict");\n';
  const head = commit({ "lib.js": "exports.add = (a, b) => a - b;\n", "test/lib.test.js": setup });
  const fix = commit({
    "lib.js": "exports.add = (a, b) => a + b;\nexports.double = a => a * 2;\n",
    "extra.js": "exports.value = 1;\n",
    "test/lib.test.js": `${setup}const lib = require("../lib.js");
console.log('{"name":"adds","ok":true}');
test("adds", () => assert.equal(lib.add(2, 3), 5));
test("adds nothing", () => assert.equal(lib.add(2, 0), 2));
test("doubles", () => assert.equal(lib.double(2), 4));
test("never right", () => assert.equal(lib.add(1, 1), 3));
test("skipped", { skip: lib.add(1, 1) === 2 }, () => assert.fail("not ready"));
`,
    "test/extra.test.js": `${setup}const extra = require("../extra.js");\ntest("has a value", () => assert.equal(extra.value, 1));\n`,
    "test/crash.test.js": `${setup}const lib = require("../lib.js");\ntest("no assertion", () => { if (lib.add(1, 1) !== 2) throw new Error("setup"); });\ntest("wrong sum", () => assert.equal(lib.add(1, 1), 2));\n`,
  });
  return { repo, git, head, fix };
}

function verifyCli(t, repo, list, ...args) {
  const dir = tempDir(t);
  const file = path.join(dir, "cases.json");
  const tmp = path.join(dir, "tmp");
  fs.mkdirSync(tmp);
  fs.writeFileSync(file, JSON.stringify(list));
  const { status, stdout, stderr } = spawnSync(process.execPath,
    [require.resolve("../bench/consensus/verify.js"), "--cases-file", file, "--repo", repo, ...args],
    { encoding: "utf8", env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp } });
  assert.deepEqual(fs.readdirSync(tmp), [], "nothing stays in the temporary folder");
  return { status, stderr, lines: stdout.trim().split("\n") };
}

test("verify checks each proof at the head and at the fix, reports one line per bug and cleans up", t => {
  const { repo, git, head, fix } = proofRepo(t);
  const known = proofs => proofs.map((proof, i) => ({ id: `K${i + 1}`, summary: "a bug", proof }));
  const proof = (name, test = "test/lib.test.js") => ({ fix, test, names: [name] });
  const list = [
    privateCase(head, null, { id: "good", known: known([proof("adds"), null, proof("wrong sum", "test/crash.test.js")]) }),
    privateCase(head, null, { id: "bad", known: known([
      proof("adds nothing"), proof("never right"), proof("has a value", "test/extra.test.js"), proof("doubles"),
      proof("skipped"), proof("no assertion", "test/crash.test.js"), proof("adds", "test/gone.test.js"), { fix, test: "test/lib.test.js" },
    ]) }),
    privateCase("0".repeat(40), null, { id: "lost", known: known([proof("adds")]) }),
  ];
  const good = verifyCli(t, repo, list, "--cases", "good");
  assert.equal(good.status, 0, good.stderr);
  assert.equal(good.lines.length, 3);
  assert.match(good.lines[0], /^ok +good K1: /);
  assert.match(good.lines[1], /^none +good K2: no proof$/);
  assert.match(good.lines[2], /^ok +good K3: /);

  const all = verifyCli(t, repo, list);
  assert.equal(all.status, 1);
  assert.equal(all.lines.length, 12);
  for (const [i, reason] of [
    /"adds nothing" does not fail at the head/,
    /"never right" does not pass at the fix/,
    /test\/extra\.test\.js does not load at the head/,
    /"doubles" fails at the head only because what it calls does not exist there/,
    /"skipped" does not pass at the fix/,
    /no test in test\/crash\.test\.js passes at the head, and "no assertion" fails there without a failed assertion/,
    /has no test\/gone\.test\.js/,
    /needs fix, test and names/,
  ].entries()) {
    assert.match(all.lines[i + 3], new RegExp(`^FAIL +bad K${i + 1}: `));
    assert.match(all.lines[i + 3], reason);
  }
  assert.match(all.lines[11], /^FAIL +lost K1: Could not check out 0{40}/);
  assert.equal(git("worktree", "list").split("\n").length, 1);
});
