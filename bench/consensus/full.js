"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { parseArgs } = require("node:util");
const { makeRuntime, buildServer } = require("../../server/mcp/index.js");
const { initConsensusLoop, prepareRound, MAX_ROUNDS_DEFAULT } = require("../../core/consensus-loop.js");
const { PROMPTS } = require("../../core/prompts/index.js");
const { parseFilesArg, snapshotReviewFiles } = require("../../core/review-files.js");
const { scrubSecrets } = require("../../core/sessions.js");
const { BenchError, diffPath, gitIn, ownRepo, showCode, withCode } = require("./run.js");
const { score } = require("./score.js");
const bundledCases = require("./full-cases.json");

class EngineError extends Error {
  constructor(action, { error, detail, note }) {
    super(`${action}: ${error}`);
    this.record = { action, code: error, detail: clean(detail ?? note) };
  }
}

const clean = text => typeof text === "string" ? scrubSecrets(text) : null;
const once = list => [...new Set(list)];
const unique = list => once(list).length === list.length;

function checkCases(list) {
  const text = v => typeof v === "string" && v.trim() !== "";
  const texts = v => Array.isArray(v) && v.length > 0 && v.every(text);
  const bug = b => b && ["id", "summary", "fixedIn"].every(k => text(b[k])) && texts(b.patterns)
    && b.proof && text(b.proof.fix) && text(b.proof.test) && texts(b.proof.names);
  const stage = (s, i, all) => s && text(s.head) && Array.isArray(s.known) && s.known.every(bug) && unique(s.known.map(b => b.id))
    && (s.known.length > 0) === (i < all.length - 1);
  const valid = Array.isArray(list) && list.every(c => c && ["id", "title", "expert", "decision", "bar", "base"].every(k => text(c[k]))
    && texts(c.files) && Array.isArray(c.stages) && c.stages.length > 0 && c.stages.every(stage)) && unique(list.map(c => c.id));
  if (!valid) {
    throw new BenchError("Each case needs a unique id, title, expert, decision, bar, base, files and stages. Every stage but the last needs known bugs, each with id, summary, patterns, fixedIn and proof. The last stage has none.");
  }
  return list;
}

function loadCases(file) {
  let list;
  try {
    list = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new BenchError("Could not read the case file as JSON.");
  }
  return checkCases(list);
}

function checkCommits(cases, repo) {
  const git = gitIn(repo);
  const exists = sha => {
    try { git("cat-file", "-e", sha + "^{commit}"); return true; } catch { return false; }
  };
  const lines = cases.flatMap(({ id, base, stages, pull }) => {
    const shas = [base, ...stages.flatMap(s => [s.head, ...s.known.map(b => b.proof.fix)])];
    const missing = once(shas).filter(sha => !exists(sha));
    if (!missing.length) return [];
    const source = pull ? `${pull.remote} refs/pull/${pull.number}/head:refs/bench/pr-${pull.number}` : `<remote> ${missing.join(" ")}`;
    return [`${id} needs ${missing.join(", ")}:`, `  git fetch ${source}`];
  });
  if (lines.length) throw new BenchError(["Commits are missing. Fetch them in the repository of the cases, then run again.", ...lines].join("\n"));
}

const reviewPaths = caseDef => [diffPath, ...caseDef.files];
const openingPlan = caseDef => `Review “${caseDef.title}” using the attached files ${reviewPaths(caseDef).join(", ")}.`;

function readBlockers(opinion, stage, accepted) {
  return opinion.criticalIssues.map(issue => {
    const earlier = accepted.get(/^\s*\(?(R\d+-\d+)/.exec(issue.description)?.[1]) ?? [];
    const matched = score(stage, [issue]).caught;
    const bugs = stage.known.map(b => b.id).filter(id => matched.includes(id) || earlier.includes(id));
    return { id: issue.id, category: issue.category, description: clean(issue.description), ...(issue.condition ? { condition: true } : {}), bugs, ruling: null };
  });
}

function decide(blocker, stage, source) {
  const base = { id: blocker.id, source, category: blocker.category, description: blocker.description };
  const bugs = stage.known.filter(b => blocker.bugs.includes(b.id));
  if (!bugs.length) {
    return { ...base, action: "defer", reason: "Not settled in this round. Raise it again if it still blocks.",
      evidence: "unchecked: no test was run for it in this round" };
  }
  return { ...base, action: "accept", reason: `Confirmed: ${bugs.map(b => b.summary).join("; ")}`,
    evidence: `ran node --test ${once(bugs.map(b => b.proof.test)).join(" ")} -> fails: ${once(bugs.flatMap(b => b.proof.names)).join("; ")}` };
}

async function replay(server, caseDef, voice, cwd, git) {
  const { stages } = caseDef;
  const rounds = [];
  const caught = new Map();
  const accepted = new Map();
  const updates = [];
  let at = 0;
  let sessionId, maxRounds, spent, model, reasoningEffort;

  async function step(action, args) {
    const reply = await server.handle({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "consensus-step", arguments: { action, sessionId, ...args } },
    });
    if (reply.error || reply.result.isError) throw new EngineError(action, { error: "tool-call-failed", detail: reply.error?.message ?? reply.result.content?.[0]?.text });
    const payload = JSON.parse(reply.result.content[0].text);
    if (payload.error) throw new EngineError(action, payload);
    spent = payload.spent ?? spent;
    return payload;
  }

  const openIn = stage => [...accepted].filter(([, bugs]) => bugs.some(id => stage.known.some(b => b.id === id))).map(([id]) => id);

  async function run() {
    const files = reviewPaths(caseDef).map(path => ({ path }));
    const { decision, bar, expert } = caseDef;
    const started = await step("init", { host: "bench", mode: "advisory", prompt: openingPlan(caseDef), decision, bar, expert, cwd, voices: [voice], files });
    ({ sessionId, maxRounds } = started);
    for (let reply = started; ;) {
      if (reply.status !== "await_blind") return reply;
      await step("record_blind", { blindVerdict: "No prior assessment." });
      const review = await step("dispatch_peers", { cwd });
      if (!review.opinions) return review;

      const stage = stages[at];
      const [opinion] = review.opinions;
      const blockers = opinion.isError ? [] : readBlockers(opinion, stage, accepted);
      const record = {
        round: review.round, stage: at + 1, head: stage.head, known: stage.known.map(b => b.id), closing: review.closing,
        verdict: opinion.verdict ?? null, ...(opinion.countsAs ? { countsAs: opinion.countsAs } : {}),
        ...(opinion.isError || opinion.invalidReply ? { failure: opinion.errorKind ?? (opinion.isError ? "error" : "invalidReply"), message: clean(opinion.message) } : {}),
        blockers, notes: (opinion.notes ?? []).map(clean), needs: (opinion.needs ?? []).map(clean),
        ...(opinion.answer ? { answer: clean(opinion.answer) } : {}),
        sawFiles: opinion.sawFiles, workspaceMutated: !!opinion.workspaceMutated, ms: opinion.ms,
      };
      rounds.push(record);
      model = opinion.model ?? model;
      reasoningEffort = opinion.reasoningEffort ?? reasoningEffort;
      for (const id of blockers.flatMap(b => b.bugs)) if (!caught.has(id)) caught.set(id, record.round);
      if (review.status !== "await_adjudication") return review;

      const decisions = blockers.map(b => decide(b, stage, opinion.source));
      for (const [i, { action }] of decisions.entries()) {
        blockers[i].ruling = action;
        if (action === "accept") accepted.set(blockers[i].id, blockers[i].bugs);
      }
      const open = openIn(stage);
      const ruled = await step("submit_adjudication", { verdict: open.length ? "REQUEST_CHANGES" : "APPROVE", decisions });
      if (ruled.stalled) record.stalled = true;
      if (ruled.status !== "await_revision") return ruled;

      let left = [];
      let summary = "The code is the same.";
      const approved = opinion.verdict === "APPROVE" && !opinion.countsAs && !opinion.isError;
      const moves = at < stages.length - 1 && !record.failure && (open.length > 0 || !approved);
      if (moves) {
        showCode(cwd, { head: stages[++at].head, base: caseDef.base }, git);
        left = openIn(stages[at]);
        const fixed = open.filter(id => !left.includes(id));
        summary = `After round ${record.round}: the files and the diff show the revised code.`
          + (fixed.length ? ` Fixed: ${fixed.join(", ")}.` : "") + (left.length ? ` Not fixed yet: ${left.join(", ")}.` : "");
        updates.push(summary);
      }
      updates.push(...record.needs.map(need => `Round ${record.round} asked for “${need}”. Nothing more can be attached: judge from the files and the diff.`));
      reply = await step("submit_revision", {
        revisedPlan: [openingPlan(caseDef), ...updates].join("\n\n"),
        diffSummary: summary,
        answers: decisions.filter(d => d.action === "accept").map(({ id }) => ({
          id, change: left.includes(id) ? "Not fixed in this revision." : "Fixed in the revised code. The test named in the check passes there.",
        })),
        ...(moves ? { files } : {}),
      });
    }
  }

  let end;
  let error;
  try {
    const reply = await run();
    end = { ended: reply.status, why: reply.status === "converged" ? "agreed" : reply.stopReason ?? "closing-round" };
  } catch (e) {
    if (!(e instanceof EngineError)) throw e;
    error = e.record;
    end = { ended: "error", why: e.message };
  }

  const reviewed = new Set(rounds.filter(r => !r.failure).flatMap(r => stages[r.stage - 1].known.map(b => b.id)));
  const all = once(stages.flatMap(s => s.known.map(b => b.id)));
  const usage = spent?.voices?.find(v => v.source === voice);
  return {
    ...end, ...(error ? { error } : {}), rounds: rounds.length, maxRounds: maxRounds ?? null,
    voice: clean(voice), model: clean(model), reasoningEffort: clean(reasoningEffort),
    bugs: Object.fromEntries(all.map(id => [id, caught.get(id) ?? (reviewed.has(id) ? "missed" : "not reviewed")])),
    approvedWithKnownBugs: approvals(rounds),
    settled: end.ended === "converged" && at === stages.length - 1,
    blockersPerRound: rounds.map(r => r.blockers.length),
    forAPerson: rounds.flatMap(r => r.blockers.filter(b => !b.bugs.length)
      .map(({ bugs, ...b }) => ({ round: r.round, stage: r.stage, ...b }))),
    reviewerMs: spent?.reviewerMs ?? null, wallMs: spent?.wallMs ?? null,
    calls: usage?.calls ?? 0, failedCalls: usage?.errors ?? 0, tokens: usage?.tokens ?? null,
    log: rounds,
  };
}

/** Rounds in which the reviewer approved code that still held known bugs, and named none of them as a condition. */
function approvals(rounds) {
  return rounds.filter(r => r.known.length && r.verdict === "APPROVE" && !r.countsAs && !r.failure && !r.blockers.some(b => b.bugs.length))
    .map(({ round, stage, known }) => ({ round, stage, bugs: known }));
}

/** A run counts only when its last round has a verdict: a timeout there says nothing about the code. */
function answered({ ended, log }) {
  const last = log[log.length - 1];
  return ended !== "error" && !!last && !last.failure && !!last.verdict;
}

function report(results, cases) {
  const lines = [
    "| Case | Run | Ended | Rounds | Known bugs, by round | Approved with a known bug | Agreed on the clean code | Blockers per round | Reviewer time (ms) | Tokens |",
    "| --- | ---: | --- | ---: | --- | --- | --- | --- | ---: | ---: |",
  ];
  const wrong = [];
  const errors = [];
  const triage = [];
  for (const r of results) {
    const bugs = Object.entries(r.bugs).map(([id, round]) => `${id} ${round}`).join(", ");
    const why = r.ended === "converged" || r.ended === "error" ? "" : ` (${r.why})`;
    lines.push(`| ${r.id} | ${r.run} | ${r.ended}${why} | ${r.rounds} of ${r.maxRounds ?? "—"} | ${bugs || "—"} | ${r.approvedWithKnownBugs.length ? "YES: " + r.approvedWithKnownBugs.map(a => `round ${a.round}`).join(", ") : "no"} | ${r.settled ? "yes" : "NO"} | ${r.blockersPerRound.join(", ") || "—"} | ${r.reviewerMs ?? "—"} | ${r.tokens?.total ?? "—"} |`);
    const known = cases.find(c => c.id === r.id).stages.flatMap(s => s.known);
    for (const { round, bugs } of r.approvedWithKnownBugs) for (const id of bugs) wrong.push(`- ${r.id}, run ${r.run}, round ${round} — ${id}: ${known.find(b => b.id === id).summary}`);
    if (r.error) errors.push(`- ${r.id}, run ${r.run} — ${r.why}${r.error.detail ? `. ${r.error.detail}` : ""}`);
    for (const b of r.forAPerson) triage.push(`- ${r.id}, run ${r.run}, round ${b.round}, stage ${b.stage}, ${b.id} [${b.category}] ${b.description}`);
  }
  if (wrong.length) lines.push("", "### Approved while a known bug was in the code", "", ...wrong);
  if (errors.length) lines.push("", "### Engine errors", "", ...errors);
  if (triage.length) lines.push("", "### Blockers for a person", "", ...triage);
  return lines.join("\n");
}

async function runFull({ server, selected, voice, runs, out, repo = ownRepo }) {
  checkCommits(selected, repo);
  const results = [];
  fs.mkdirSync(path.dirname(out), { recursive: true });
  for (const caseDef of selected) {
    for (let run = 1; run <= runs; run++) {
      const first = { head: caseDef.stages[0].head, base: caseDef.base };
      const git = gitIn(repo);
      const result = await withCode(first, cwd => replay(server, caseDef, voice, cwd, git), git);
      results.push({ id: caseDef.id, run, commits: [caseDef.base, ...caseDef.stages.map(s => s.head)], ...result });
      fs.writeFileSync(out, JSON.stringify(results, null, 2) + "\n", { mode: 0o600 });
    }
  }
  const failed = results.filter(r => !answered(r)).length;
  return { table: report(results, selected), failed };
}

function material(cwd, caseDef, name) {
  const parsed = parseFilesArg(reviewPaths(caseDef).map(path => ({ path })));
  const read = parsed.error ? parsed : snapshotReviewFiles(cwd, parsed.paths);
  if (read.error) throw new BenchError(`${name}: ${read.path ?? "files"}: ${read.reason ?? read.note ?? read.error}`);
  const [diff, ...files] = read.files;
  return { diff: diff.bytes, files: files.reduce((n, f) => n + f.bytes, 0), chars: read.files.reduce((n, f) => n + f.text.length, 0) };
}

async function dryRun({ selected, runs, maxRounds, repo = ownRepo }) {
  checkCommits(selected, repo);
  const kb = bytes => (bytes / 1024).toFixed(1) + " KB";
  const cost = ({ calls, tokens }) => `${calls} call${calls === 1 ? "" : "s"}, about ${Math.round(tokens / 1000)}k prompt tokens`;
  const add = (a, b) => ({ calls: a.calls + b.calls * runs, tokens: a.tokens + b.tokens * runs });
  const lines = [];
  let least = { calls: 0, tokens: 0 };
  let most = least;
  for (const caseDef of selected) {
    const { id, base, stages, expert, decision, bar } = caseDef;
    const git = gitIn(repo);
    const sizes = await withCode({ head: stages[0].head, base }, cwd => stages.map((stage, i) => {
      if (i) showCode(cwd, { head: stage.head, base }, git);
      return material(cwd, caseDef, `${id}, stage ${i + 1}`);
    }), git);
    const state = initConsensusLoop({ mode: "advisory", plan: openingPlan(caseDef), expert, maxRounds, frame: { decision, bar } });
    const fixed = prepareRound(state).structuredPrompt.length + (PROMPTS[expert] ?? "").length;
    const tokens = sizes.map(s => Math.ceil((s.chars + fixed) / 4));
    const sum = list => ({ calls: list.length, tokens: list.reduce((a, b) => a + b, 0) });
    const low = sum(tokens.slice(0, 1));
    const high = sum(Array.from({ length: maxRounds }, (_, i) => Math.max(...tokens.slice(0, i + 1))));
    lines.push(`${id}: ${stages.length} stage${stages.length === 1 ? "" : "s"}, base ${base}`,
      ...stages.map(({ head, known }, i) => `  ${i + 1}. ${head}  known: ${known.map(b => b.id).join(", ") || "none"}  files ${kb(sizes[i].files)}, diff ${kb(sizes[i].diff)}, about ${Math.round(tokens[i] / 1000)}k tokens`),
      `  least ${cost(low)} | every bug caught when shown ${cost(sum(tokens.slice(0, maxRounds)))} | most ${cost(high)}`);
    least = add(least, low);
    most = add(most, high);
  }
  lines.push("", `Total for ${selected.length} case${selected.length === 1 ? "" : "s"}, ${runs} run${runs === 1 ? "" : "s"} each, at most ${maxRounds} rounds: least ${cost(least)} | most ${cost(most)}`,
    "Estimate: 4 characters per token, one pass over the material. A reviewer that opens the files itself resends its context with every tool call and uses more.");
  return lines.join("\n");
}

function options(args) {
  const string = { type: "string" };
  const { values } = parseArgs({ args, options: { cases: string, "cases-file": string, repo: string, voice: string, runs: string, out: string, "max-rounds": string, "dry-run": { type: "boolean" } } });
  const count = (name, fallback) => {
    if (values[name] === undefined) return fallback;
    const n = Number(values[name]);
    if (!Number.isSafeInteger(n) || n < 1) throw new BenchError(`--${name} must be a positive integer.`);
    return n;
  };
  const voice = values.voice ?? "codex";
  const cases = values["cases-file"] === undefined ? checkCases(bundledCases) : loadCases(values["cases-file"]);
  const repo = values.repo === undefined ? ownRepo : path.resolve(values.repo);
  if (!fs.statSync(repo, { throwIfNoEntry: false })?.isDirectory()) throw new BenchError("The --repo path is not a directory.");
  const selected = values.cases === undefined ? cases : values.cases.split(",").map(id => cases.find(c => c.id === id.trim()));
  if (selected.includes(undefined) || !unique(selected)) throw new BenchError("Select each case ID once and use --runs to repeat cases.");
  if (!voice.trim() || values.out === "") throw new BenchError("Expected a voice and an output path.");
  const stamp = new Date().toISOString().replace(/:/g, "-");
  return { selected, voice, repo, runs: count("runs", 1), maxRounds: count("max-rounds"), dryRun: !!values["dry-run"],
    out: values.out ?? path.join(__dirname, "results", `full-${stamp}.json`) };
}

async function main() {
  const opts = options(process.argv.slice(2));
  const { providers, getConfig, getConfigError } = makeRuntime();
  if (opts.dryRun) {
    console.log(await dryRun({ ...opts, maxRounds: opts.maxRounds ?? getConfig().consensus?.maxRounds ?? MAX_ROUNDS_DEFAULT }));
    return;
  }
  const config = () => {
    const resolved = getConfig();
    return opts.maxRounds ? { ...resolved, consensus: { ...resolved.consensus, maxRounds: opts.maxRounds } } : resolved;
  };
  // Without a sessionsDir a scripted run stays out of the user's session history.
  const { table, failed } = await runFull({ ...opts, server: buildServer({ providers, getConfig: config, getConfigError }) });
  console.log(table);
  if (failed) process.exitCode = 1;
}

if (require.main === module) {
  main().catch(error => {
    console.error(error instanceof BenchError ? error.message : "Benchmark failed. Check arguments, Git history, provider setup and output permissions.");
    process.exitCode = 1;
  });
}

module.exports = { answered, approvals, checkCases, dryRun, options, runFull };
