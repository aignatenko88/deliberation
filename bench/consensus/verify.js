"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");
const { options, withCode } = require("./run.js");
const full = require("./full.js");

const PARALLEL = 4;
const TIMEOUT_MS = 180_000;
const REPORTER = "data:text/javascript," + encodeURIComponent(`export default async function* (events) {
  for await (const { type, data } of events) {
    if (type !== "test:pass" && type !== "test:fail") continue;
    const error = data.details?.error?.cause ?? data.details?.error;
    yield JSON.stringify({ name: data.name, ok: type === "test:pass", ran: !data.skip && !data.todo,
      error: error && { name: error.name, code: error.code, stack: String(error.stack) } }) + "\\n";
  }
}`);

function limiter(limit) {
  let free = limit;
  const waiting = [];
  return async work => {
    if (free) free--;
    else await new Promise(resolve => waiting.push(resolve));
    try {
      return await work();
    } finally {
      if (waiting.length) waiting.shift()();
      else free++;
    }
  };
}

// An old commit can reach for a real provider: with an empty home and no user tools on PATH it finds none.
async function runTests(cwd, file, scratch, signal) {
  const bin = path.join(scratch, "bin");
  const home = path.join(scratch, "home");
  const results = path.join(scratch, "results.jsonl");
  fs.mkdirSync(bin);
  fs.mkdirSync(home);
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--test-reporter", REPORTER, "--test-reporter-destination", results, file], {
      cwd, signal, timeout: TIMEOUT_MS, stdio: "ignore",
      env: { PATH: [bin, "/usr/bin", "/bin"].join(path.delimiter), HOME: home, TMPDIR: home },
    });
    child.on("error", reject);
    child.on("close", (code, killed) => killed ? reject(new Error(`${file} did not finish in ${TIMEOUT_MS / 1000} s`)) : resolve());
  });
  if (!fs.existsSync(results)) return [];
  return fs.readFileSync(results, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
}

function testAt(repo, commit, { fix, test }, signal) {
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 26 });
  return withCode({ head: commit }, async cwd => {
    let source;
    try {
      source = git("show", `${fix}:${test}`);
    } catch {
      throw new Error(`${fix} has no ${test}`);
    }
    fs.mkdirSync(path.dirname(path.join(cwd, test)), { recursive: true });
    fs.writeFileSync(path.join(cwd, test), source);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "consensus-home-"));
    try {
      return await runTests(cwd, test, scratch, signal);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }, git);
}

// The test itself met something missing, as opposed to the code under test failing.
function missingApi({ error }, test) {
  if (error?.code === "MODULE_NOT_FOUND" || error?.code === "ERR_MODULE_NOT_FOUND") return true;
  if (error?.name !== "TypeError" && error?.name !== "ReferenceError") return false;
  return !!error.stack.split("\n").find(line => /^\s+at /.test(line))?.includes(test);
}

function problemAtHead(rows, { test, names }) {
  if (!rows.some(row => names.includes(row.name))) return `${test} does not load at the head, or has no such test`;
  const fileWorks = rows.some(row => row.ok && row.ran);
  for (const name of names) {
    const found = rows.filter(row => row.name === name);
    if (!found.length) return `no test "${name}" ran at the head`;
    const failed = found.find(row => !row.ok);
    if (!failed) return `"${name}" does not fail at the head`;
    if (missingApi(failed, test)) return `"${name}" fails at the head only because what it calls does not exist there`;
    if (!fileWorks && failed.error?.name !== "AssertionError") return `no test in ${test} passes at the head, and "${name}" fails there without a failed assertion`;
  }
  return null;
}

function problemAtFix(rows, { names }) {
  const bad = names.find(name => {
    const found = rows.filter(row => row.name === name);
    return !found.length || !found.every(row => row.ok && row.ran);
  });
  return bad === undefined ? null : `"${bad}" does not pass at the fix`;
}

function wellFormed(proof) {
  return typeof proof.fix === "string" && typeof proof.test === "string"
    && Array.isArray(proof.names) && proof.names.length > 0 && proof.names.every(name => typeof name === "string");
}

function verify({ selected, repo, signal, parallel = PARALLEL }) {
  const limit = limiter(parallel);
  const runs = new Map();
  const at = (commit, proof) => {
    const key = [commit, proof.fix, proof.test].join("\0");
    if (!runs.has(key)) {
      runs.set(key, limit(() => {
        signal?.throwIfAborted();
        return testAt(repo, commit, proof, signal);
      }));
    }
    return runs.get(key);
  };
  const check = async (head, proof) => {
    if (!wellFormed(proof)) return "the proof needs fix, test and names";
    const [before, after] = await Promise.allSettled([at(head, proof), at(proof.fix, proof)]);
    if (before.status === "rejected") return before.reason.message;
    if (after.status === "rejected") return after.reason.message;
    return problemAtHead(before.value, proof) ?? problemAtFix(after.value, proof);
  };
  return selected.flatMap(({ id, head, known }) => known.map(async bug => {
    const label = `${id} ${bug.id}`;
    if (!bug.proof) return { status: "none", line: `none  ${label}: no proof` };
    const problem = await check(head, bug.proof);
    if (problem) return { status: "fail", line: `FAIL  ${label}: ${problem}` };
    const { fix, test, names } = bug.proof;
    return { status: "ok", line: `ok    ${label}: ${names.length} of ${test} fail at ${head} and pass at ${fix}` };
  }));
}

/** The stages of a whole review, each as a case of its own. */
const byStage = cases => cases.flatMap(({ id, stages }) => stages.map(({ head, known }, i) => ({ id: `${id} stage ${i + 1}`, head, known })));

async function main() {
  const args = process.argv.slice(2);
  const whole = args[0] === "--full";
  const { selected: cases, repo } = whole ? full.options(args.slice(1)) : options(args);
  const selected = whole ? byStage(cases) : cases;
  const stop = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"]) process.once(name, () => stop.abort());
  for (const result of verify({ selected, repo, signal: stop.signal })) {
    const { status, line } = await result;
    console.log(line);
    if (status === "fail") process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { byStage, verify, testAt };
