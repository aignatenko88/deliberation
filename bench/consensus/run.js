"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { parseArgs } = require("node:util");
const { makeRuntime, buildServer } = require("../../server/mcp/index.js");
const { scrubSecrets } = require("../../core/sessions.js");
const { score } = require("./score.js");
const bundledCases = require("./cases.json");

const diffPath = ".review/change.diff";
const ownRepo = path.resolve(__dirname, "../..");
class BenchError extends Error {}
class ReviewerError extends BenchError {}

function gitIn(repo) {
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 2 ** 28 });
  return Object.assign(git, { repo });
}

function loadCases(file) {
  let list;
  try {
    list = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new BenchError("Could not read the case file as JSON.");
  }
  const valid = Array.isArray(list) && list.every(c => c && typeof c.id === "string" && typeof c.head === "string"
    && (c.base == null || typeof c.base === "string") && Array.isArray(c.files) && c.files.every(f => typeof f === "string")
    && ["title", "decision", "bar", "expert"].every(k => typeof c[k] === "string") && Array.isArray(c.known));
  if (!valid || new Set(list.map(c => c.id)).size !== list.length) {
    throw new BenchError("Each case needs a unique id, head, files, title, decision, bar, expert and a known array.");
  }
  return list;
}

/** Fills cwd with one commit's files and a history of just that state, so that a reviewer cannot look up a later fix. */
function showCode(cwd, { head, base, history = true }, git) {
  const diff = base ? git("diff", base, head) : null;
  if (diff && !diff.length) throw new BenchError("Git returned an empty review diff.");
  for (const name of fs.readdirSync(cwd)) fs.rmSync(path.join(cwd, name), { recursive: true, force: true });
  const index = cwd + ".index";
  const copy = (...args) => execFileSync("git", args, { cwd: git.repo, env: { ...process.env, GIT_INDEX_FILE: index }, stdio: "ignore" });
  try {
    copy("read-tree", head);
    copy("checkout-index", "--all", `--prefix=${cwd}${path.sep}`);
  } finally {
    fs.rmSync(index, { force: true });
  }
  if (!history) return;
  const own = (...args) => gitIn(cwd)("-c", "user.name=bench", "-c", "user.email=bench@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args);
  own("init", "--quiet");
  own("add", "--all", "--force");
  own("commit", "--quiet", "--no-verify", "--message", "Code under review");
  if (diff) {
    fs.mkdirSync(path.join(cwd, ".review"), { recursive: true });
    fs.writeFileSync(path.join(cwd, diffPath), diff);
  }
}

async function withCode(commits, review, git = gitIn(ownRepo)) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "consensus-"));
  try {
    try {
      git("cat-file", "-e", commits.head + "^{commit}");
    } catch {
      throw new BenchError(`Could not check out ${commits.head}. Check that the local history includes this commit.`);
    }
    showCode(cwd, commits, git);
    return await review(cwd);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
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
  if (opinions?.length !== 1 || opinion.source !== voice || opinion.isError || opinion.invalidReply || !opinion.verdict) {
    throw new ReviewerError(`No successful reviewer response for ${caseDef.id}.`);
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
  const errors = [];
  for (const { id, run, verdict, wallMs, tokens, error, score: result } of results) {
    if (error) {
      lines.push(`| ${id} | ${run} | ERROR | — | — | — | — |`);
      errors.push(`- ${id}, run ${run} — ${error}`);
      continue;
    }
    const { caught, missed, other, unscored = [] } = result;
    const ids = caught.length ? ` (${caught.join(", ")})` : "";
    const byHand = unscored.length ? ` +${unscored.length} by hand` : "";
    lines.push(`| ${id} | ${run} | ${verdict ?? "—"} | ${caught.length}/${caught.length + missed.length}${ids}${byHand} | ${other.length} | ${wallMs} | ${tokens?.total ?? "—"} |`);
    for (const description of other) triage.push(`- ${id}, run ${run} — ${description}`);
  }
  if (errors.length) lines.push("", "### Runs without a reviewer response", "", ...errors);
  if (triage.length) lines.push("", "### Other blockers for triage", "", ...triage);
  return lines.join("\n");
}

async function runBenchmark({ server, selected, voice, runs, out, repo = ownRepo, checkout = (c, review) => withCode(c, review, gitIn(repo)) }) {
  const results = [];
  fs.mkdirSync(path.dirname(out), { recursive: true });
  for (const caseDef of selected) {
    for (let run = 1; run <= runs; run++) {
      const { id, head, base } = caseDef;
      try {
        const review = await checkout(caseDef, cwd => reviewRound(server, caseDef, voice, cwd));
        results.push({ id, head, base, run, question: `${caseDef.decision}\n${caseDef.bar}`, ...review, score: score(caseDef, review.criticalIssues) });
      } catch (error) {
        if (!(error instanceof ReviewerError)) throw error;
        results.push({ id, head, base, run, error: error.message });
      }
      fs.writeFileSync(out, JSON.stringify(results, null, 2) + "\n", { mode: 0o600 });
    }
  }
  return { table: report(results), failed: results.filter(r => r.error).length };
}

function options(args) {
  const string = { type: "string" };
  const { values } = parseArgs({ args, options: { cases: string, runs: string, voice: string, out: string, "cases-file": string, repo: string } });
  const runs = Number(values.runs ?? 1);
  const voice = values.voice ?? "codex";
  const cases = values["cases-file"] === undefined ? bundledCases : loadCases(values["cases-file"]);
  const repo = values.repo === undefined ? ownRepo : path.resolve(values.repo);
  if (!fs.statSync(repo, { throwIfNoEntry: false })?.isDirectory()) throw new BenchError("The --repo path is not a directory.");
  const selected = values.cases === undefined ? cases : values.cases.split(",").map(id => cases.find(c => c.id === id.trim()));
  if (selected.includes(undefined) || new Set(selected).size !== selected.length) {
    throw new BenchError("Select each case ID once and use --runs to repeat cases.");
  }
  if (!Number.isSafeInteger(runs) || runs < 1 || !voice.trim() || values.out === "") {
    throw new BenchError("Expected a positive integer run count, a voice and an output path.");
  }
  const stamp = new Date().toISOString().replace(/:/g, "-");
  const out = values.out ?? path.join(__dirname, "results", stamp + ".json");
  return { selected, runs, voice, out, repo };
}

async function main() {
  const opts = options(process.argv.slice(2));
  const server = buildServer(makeRuntime());
  const { table, failed } = await runBenchmark({ server, ...opts });
  console.log(table);
  if (failed) process.exitCode = 1;
}

if (require.main === module) {
  main().catch(error => {
    console.error(error instanceof BenchError ? error.message : "Benchmark failed. Check arguments, Git history, provider setup and output permissions.");
    process.exitCode = 1;
  });
}

module.exports = { BenchError, diffPath, gitIn, options, ownRepo, runBenchmark, showCode, withCode };
