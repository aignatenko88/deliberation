"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { parseArgs } = require("node:util");
const { makeRuntime, buildServer } = require("../../server/mcp/index.js");
const { scrubSecrets } = require("../../core/sessions.js");
const { score } = require("./score.js");
const cases = require("./cases.json");

const diffPath = ".review/bench.diff";
class BenchError extends Error {}

function runGit(...args) {
  return execFileSync("git", args, { cwd: path.resolve(__dirname, "../.."), stdio: ["ignore", "pipe", "ignore"] });
}

async function withWorktree({ head, base }, review, git = runGit) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "consensus-"));
  try {
    git("worktree", "add", "--detach", cwd, head);
  } catch {
    fs.rmSync(cwd, { recursive: true, force: true });
    throw new BenchError(`Could not check out ${head}. Check that the local history includes this commit.`);
  }
  try {
    if (base) {
      fs.mkdirSync(path.join(cwd, ".review"), { recursive: true });
      const diff = git("diff", base, head);
      if (!diff.length) throw new BenchError("Git returned an empty review diff.");
      fs.writeFileSync(path.join(cwd, diffPath), diff);
    }
    return await review(cwd);
  } finally {
    git("worktree", "remove", "--force", cwd);
  }
}

async function step(server, id, action, args) {
  const reply = await server.handle({
    jsonrpc: "2.0", id, method: "tools/call",
    params: { name: "consensus-step", arguments: { action, host: "bench", ...args } },
  });
  if (reply.error || reply.result.isError) throw new BenchError(`consensus-step failed at ${action}.`);
  const payload = JSON.parse(reply.result.content[0].text);
  if (payload.error === "voices-unavailable") throw new BenchError("The requested voice is unavailable for consensus.");
  if (payload.error) throw new BenchError(`consensus-step failed at ${action}.`);
  return payload;
}

async function reviewRound(server, caseDef, voice, cwd) {
  const { title, decision, bar, expert } = caseDef;
  const paths = caseDef.base ? [diffPath, ...caseDef.files] : caseDef.files;
  const { sessionId } = await step(server, 1, "init", {
    prompt: `Review “${title}” using the attached files ${paths.join(", ")}.`,
    decision, bar, expert, cwd, voices: [voice], files: paths.map(path => ({ path })),
  });
  await step(server, 2, "record_blind", { sessionId, blindVerdict: "No prior assessment." });
  const { opinions, spent } = await step(server, 3, "dispatch_peers", { sessionId });
  const opinion = opinions?.[0];
  if (opinions?.length !== 1 || opinion.source !== voice || opinion.isError) {
    throw new BenchError(`No successful reviewer response for ${caseDef.id}.`);
  }
  const usage = spent.voices.find(v => v.source === voice);
  return {
    voice: scrubSecrets(voice), model: scrubSecrets(opinion.model ?? null),
    reasoningEffort: scrubSecrets(opinion.reasoningEffort), verdict: opinion.verdict, countsAs: opinion.countsAs,
    criticalIssues: opinion.criticalIssues.map(issue => ({ ...issue, description: scrubSecrets(issue.description) })),
    notes: (opinion.notes || []).map(scrubSecrets),
    sawFiles: opinion.sawFiles, workspaceMutated: !!opinion.workspaceMutated,
    ms: opinion.ms, wallMs: spent.wallMs, tokens: usage?.tokens ?? null,
  };
}

function report(results) {
  const lines = [
    "| Case | Run | Verdict | Known caught | Other blockers | Time (ms) | Tokens |",
    "| --- | ---: | --- | --- | ---: | ---: | ---: |",
  ];
  const triage = [];
  for (const { id, run, verdict, wallMs, tokens, score: { caught, missed, other } } of results) {
    const ids = caught.length ? ` (${caught.join(", ")})` : "";
    lines.push(`| ${id} | ${run} | ${verdict ?? "—"} | ${caught.length}/${caught.length + missed.length}${ids} | ${other.length} | ${wallMs} | ${tokens?.total ?? "—"} |`);
    for (const description of other) triage.push(`- ${id}, run ${run} — ${description}`);
  }
  if (triage.length) lines.push("", "### Other blockers for triage", "", ...triage);
  return lines.join("\n");
}

async function runBenchmark({ server, selected, voice, runs, out, worktree = withWorktree }) {
  const results = [];
  fs.mkdirSync(path.dirname(out), { recursive: true });
  for (const caseDef of selected) {
    for (let run = 1; run <= runs; run++) {
      const review = await worktree(caseDef, cwd => reviewRound(server, caseDef, voice, cwd));
      const { id, head, base } = caseDef;
      results.push({ id, head, base, run, ...review, score: score(caseDef, review.criticalIssues) });
      fs.writeFileSync(out, JSON.stringify(results, null, 2) + "\n", { mode: 0o600 });
    }
  }
  return report(results);
}

function options(args) {
  const string = { type: "string" };
  const { values } = parseArgs({ args, options: { cases: string, runs: string, voice: string, out: string } });
  const runs = Number(values.runs ?? 1);
  const voice = values.voice ?? "codex";
  const selected = values.cases === undefined ? cases : values.cases.split(",").map(id => cases.find(c => c.id === id.trim()));
  if (selected.includes(undefined) || new Set(selected).size !== selected.length) {
    throw new BenchError("Select each case ID once and use --runs to repeat cases.");
  }
  if (!Number.isSafeInteger(runs) || runs < 1 || !voice.trim() || values.out === "") {
    throw new BenchError("Expected a positive integer run count, a voice and an output path.");
  }
  const stamp = new Date().toISOString().replace(/:/g, "-");
  const out = values.out ?? path.join(__dirname, "results", stamp + ".json");
  return { selected, runs, voice, out };
}

async function main() {
  const opts = options(process.argv.slice(2));
  const server = buildServer(makeRuntime());
  console.log(await runBenchmark({ server, ...opts }));
}

if (require.main === module) {
  main().catch(error => {
    console.error(error instanceof BenchError ? error.message : "Benchmark failed. Check arguments, Git history, provider setup and output permissions.");
    process.exitCode = 1;
  });
}

module.exports = { options, runBenchmark, withWorktree };
