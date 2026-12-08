"use strict";

/**
 * `deliberation-mcp init` - first-run setup from the command line, on any host.
 *
 * 1. Detect credentials: codex (CLI + login) and agy via the providers' own stat-only health
 *    checks, plus the XAI / OpenRouter / Gemini keys (gemini's health covers GEMINI_API_KEY).
 * 2. Write the config (core/paths.js; DELIBERATION_CONFIG wins): a new file enables each
 *    provider found; an existing file only gains the missing `enabled` flags, shown as a diff.
 * 3. Ping each enabled provider with one tiny prompt; OK or FAIL with the errorKind.
 * 4. Run one short demo consensus through the normal engine (skip with --no-demo).
 * 5. Print the install line for the host.
 *
 * Key values are never printed. The only interactive prompt (apply a merge to an existing
 * config) appears only on a TTY without --yes.
 */

const fs = require("node:fs");
const path = require("node:path");
const paths = require("../../core/paths.js");
const { codexPanel } = require("../../core/codex-panel.js");
const { schemaRef } = require("../../core/schema-ref.js");

const CORE = /** @type {const} */ (["codex", "gemini", "grok", "openrouter"]);
/** @type {Record<string,string>} */
const LABEL = { codex: "GPT (codex)", gemini: "Gemini", grok: "Grok (xAI)", openrouter: "OpenRouter" };
/** @type {Record<string,string>} */
const KEY_ENV = { grok: "XAI_API_KEY", openrouter: "OPENROUTER_API_KEY" };
const PING_PROMPT = "Reply with the single word OK.";
const PING_TIMEOUT_MS = 60000;
const DEMO_PROMPT = [
  "Plan: store user passwords as bcrypt hashes (cost 12) instead of unsalted SHA-256, and rehash",
  "each old hash at the user's next successful login. Approve or request changes.",
  "Keep the whole review under 80 words.",
].join(" ");
const DEMO_WALL_MS = 180000;

const INSTALL = [
  ["Claude Code", "claude plugin marketplace add antonbabenko/agent-plugins && claude plugin install deliberation@antonbabenko"],
  ["Codex CLI", "codex plugin marketplace add antonbabenko/deliberation  (then install deliberation from /plugins)"],
  ["Gemini CLI", "gemini extensions install https://github.com/antonbabenko/deliberation"],
  ["Any MCP host", "register the server command: npx -y @antonbabenko/deliberation-mcp"],
];

/**
 * Install lines for the copy that is running. A git checkout names its own path: the published
 * lines would install another copy, whose config rules may differ. A plugin folder a host
 * installed has nothing left to install. The npm bundle gets the published lines.
 * @param {string} root  the folder that holds `server/`
 * @returns {string[][]|null} rows of [host, line]; null for an installed plugin folder
 */
function installRows(root) {
  const read = (/** @type {string} */ f) => { try { return fs.readFileSync(path.join(root, f), "utf8"); } catch { return null; } };
  const has = (/** @type {string} */ f) => { try { fs.statSync(path.join(root, f)); return true; } catch { return false; } };
  const manifest = read(path.join(".claude-plugin", "marketplace.json"));
  if (manifest == null) return INSTALL;
  if (!has(".git")) return null;
  let market = "";
  try { market = String(JSON.parse(manifest).name || ""); } catch { /* the Any MCP host line still holds */ }
  const arg = (/** @type {string} */ p) => (/\s/.test(p) ? `"${p}"` : p);
  return [
    ...(market ? [["Claude Code", `claude plugin marketplace add ${arg(root)} && claude plugin install deliberation@${market}`]] : []),
    ["Any MCP host", `register the server command: node ${arg(path.join(root, "server", "mcp", "index.js"))}`],
  ];
}

/**
 * The host this runs inside, from env vars the hosts set for their child processes.
 * Unknown hosts get the whole table.
 * @param {Record<string,string|undefined>} env
 * @returns {string|null} a key of INSTALL, or null when unknown
 */
function detectHost(env) {
  if (env.CLAUDECODE === "1") return "Claude Code";
  if (env.GEMINI_CLI === "1") return "Gemini CLI";
  if (env.CODEX_SANDBOX) return "Codex CLI";
  return null;
}

/**
 * Parse init flags. Unknown flags are an error so a typo never runs a paid demo.
 * @param {string[]} argv
 * @returns {{yes:boolean, demo:(boolean|null), help:boolean, error?:string}}
 */
function parseArgs(argv) {
  /** @type {{yes:boolean, demo:(boolean|null), help:boolean, error?:string}} */
  const o = { yes: false, demo: null, help: false };
  for (const a of argv) {
    if (a === "--yes" || a === "-y") o.yes = true;
    else if (a === "--no-demo") o.demo = false;
    else if (a === "--demo") o.demo = true;
    else if (a === "--help" || a === "-h") o.help = true;
    else return { ...o, error: `unknown option: ${a}` };
  }
  return o;
}

/**
 * The config init would write. Pure: never touches the input object.
 * - No existing config, codex found: the GPT panel of core/codex-panel.js (a pinned model and
 *   a second GPT voice) is the whole panel. Every other provider is written `enabled: false`,
 *   found or not, so a credential that happens to be on the machine never seats a voice.
 * - No existing config, no codex: a minimal file enabling every provider found. No model
 *   records, so OPENROUTER_API_KEY alone gets the built-in OpenRouter panel.
 * - Existing config: only providers.<name>.enabled is added, and only where it is absent.
 *   An explicit `enabled: false` is the user's choice and is kept (reported in `kept`).
 * @param {any} existing parsed config object, or null when there is no file
 * @param {string[]} found provider names with a working credential
 * @returns {{next:any, changes:string[], kept:string[]}}
 */
function planConfig(existing, found) {
  if (existing == null) {
    const panel = found.includes("codex") ? codexPanel() : null;
    const on = panel ? ["codex"] : found;
    /** @type {Record<string, any>} */
    const providers = Object.fromEntries(on.map((n) => [n, { enabled: true }]));
    const changes = on.map((n) => `providers.${n}.enabled: true`);
    if (panel) {
      providers.codex = panel.provider;
      changes.push(`providers.codex.model: ${panel.provider.model} (effort ${panel.provider.reasoningEffort})`);
      for (const [id, m] of Object.entries(panel.models)) changes.push(`models.${id}: ${m.model} through codex (effort ${m.reasoningEffort})`);
      for (const n of CORE) {
        if (n === "codex") continue;
        providers[n] = { enabled: false };
        changes.push(`providers.${n}.enabled: false${found.includes(n) ? ` (${LABEL[n]} found; set it to true to seat it)` : ""}`);
      }
    }
    const next = { $schema: schemaRef(), version: 1, providers, ...(panel ? { models: panel.models } : {}), consensus: { arbiter: "auto" } };
    return { next, changes, kept: [] };
  }
  const next = structuredClone(existing);
  /** @type {string[]} */ const changes = [];
  /** @type {string[]} */ const kept = [];
  for (const n of found) {
    const block = next.providers && next.providers[n];
    if (block && typeof block === "object" && block.enabled !== undefined) {
      if (block.enabled === false) kept.push(`providers.${n}.enabled: false`);
      continue;
    }
    if (!next.providers || typeof next.providers !== "object") next.providers = {};
    next.providers[n] = { ...(block && typeof block === "object" ? block : {}), enabled: true };
    changes.push(`providers.${n}.enabled: true`);
  }
  return { next, changes, kept };
}

/**
 * Read the existing config. `null` when absent; `{error}` when it cannot be merged safely.
 * @param {string} file
 * @returns {{config:any}|{error:string}}
 */
function readExisting(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (e) {
    if (/** @type {any} */ (e).code === "ENOENT") return { config: null };
    return { error: `cannot read ${file}: ${/** @type {any} */ (e).message}` };
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { error: `${file} is not a JSON object` };
    const pv = parsed.providers;
    if (pv !== undefined && (!pv || typeof pv !== "object" || Array.isArray(pv))) return { error: `${file}: "providers" must be an object` };
    return { config: parsed };
  } catch (e) {
    return { error: `${file} is not valid JSON (${/** @type {any} */ (e).message}); fix or move it, then rerun init` };
  }
}

/**
 * Write via a temp file + rename, so a failed write never leaves a truncated config.
 * @param {string} file
 * @param {any} obj
 */
function writeConfig(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.init-${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw e;
  }
}

/**
 * True when deliberation ran here before: a config file, or a saved session or run record.
 * @param {string} configFile
 * @param {{env:Record<string,string|undefined>, home?:string}} o
 */
function priorUse(configFile, o) {
  if (fs.existsSync(configFile)) return true;
  for (const dir of [paths.resolveSessionsDir(/** @type {any} */ (o)), paths.resolveRunsDir(/** @type {any} */ (o))]) {
    try { if (fs.readdirSync(dir).some((f) => /\.jsonl?$/.test(f))) return true; } catch { /* absent */ }
  }
  return false;
}

/**
 * Ask a yes/no question on the TTY. Default yes.
 * @param {string} q
 * @returns {Promise<boolean>}
 */
function askYesNo(q) {
  const rl = require("node:readline").createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(q, (a) => { rl.close(); resolve(!/^\s*n/i.test(a)); }));
}

/**
 * Run init. Every side channel is injectable for tests.
 * @param {string[]} argv arguments after `init`
 * @param {Object} deps
 * @param {(o?:any) => {providers:any[], getConfig:() => any, sessionsDir?:string}} deps.makeRuntime
 * @param {(o:any) => {handle:(m:any)=>Promise<any>, close?:()=>void}} deps.buildServer
 * @param {(p:any[]) => Promise<{unhealthy:Map<string,string>, needsLogin:Set<string>}>} deps.probeHealth
 * @param {Record<string,string|undefined>} [deps.env]
 * @param {string} [deps.home]
 * @param {(line:string) => void} [deps.out]
 * @param {boolean} [deps.isTTY]
 * @param {(q:string) => Promise<boolean>} [deps.confirm]
 * @param {() => number} [deps.now]
 * @param {string} [deps.root]  the folder that holds `server/`; decides the install lines
 * @returns {Promise<number>} exit code
 */
async function runInit(argv, deps) {
  const env = deps.env || process.env;
  const out = deps.out || ((/** @type {string} */ l) => process.stdout.write(l + "\n"));
  const now = deps.now || Date.now;
  const isTTY = deps.isTTY !== undefined ? deps.isTTY : !!(process.stdin.isTTY && process.stdout.isTTY);
  const confirm = deps.confirm || askYesNo;
  const root = deps.root || path.join(__dirname, "..", "..");
  const started = now();

  const args = parseArgs(argv);
  if (args.error || args.help) {
    if (args.error) out(`init: ${args.error}`);
    out("usage: deliberation-mcp init [--yes] [--no-demo | --demo]");
    out("  --yes      apply config changes without asking (non-interactive)");
    out("  --no-demo  skip the demo consensus");
    out("  --demo     run the demo even when Deliberation was used here before");
    return args.error ? 2 : 0;
  }

  const ropts = { env, home: deps.home };
  const configFile = paths.resolveConfigPath(/** @type {any} */ (ropts));
  const returning = priorUse(configFile, ropts);
  out(returning ? "deliberation init (existing setup)" : "deliberation init");

  // 1. Detect. Health checks are stat/env only: nothing is spawned and no key is read out.
  let rt = deps.makeRuntime();
  let core = rt.providers.filter((p) => /** @type {readonly string[]} */ (CORE).includes(p.name));
  const { unhealthy, needsLogin } = await deps.probeHealth(core);
  /** @type {string[]} */ const found = [];
  /** @type {string[]} */ const notes = [];
  for (const n of CORE) {
    if (!core.some((p) => p.name === n)) continue;
    if (needsLogin.has(n)) { notes.push(`${LABEL[n]}: installed, not logged in (run: codex login)`); continue; }
    if (unhealthy.has(n)) { notes.push(`${LABEL[n]}: ${KEY_ENV[n] ? `${KEY_ENV[n]} not set` : "not found"}`); continue; }
    found.push(n);
  }
  if (env.GOOGLE_API_KEY && !env.GEMINI_API_KEY) {
    notes.push('GOOGLE_API_KEY is set; Gemini reads it only with providers.gemini.transport "api" (set GEMINI_API_KEY to use the Gemini API)');
  }
  out(`found: ${found.length ? found.map((n) => LABEL[n]).join(", ") : "none"}`);
  if (!returning) for (const n of notes) out(`  ${n}`);
  if (!found.length) {
    out("No provider credential found. Set OPENROUTER_API_KEY, GEMINI_API_KEY or XAI_API_KEY, or log in to");
    out("the codex or agy CLI, then rerun init.");
    printInstall(out, env, returning, root);
    return 1;
  }

  // 2. Config.
  const ex = readExisting(configFile);
  if ("error" in ex) { out(`config: ${ex.error}`); return 1; }
  const plan = planConfig(ex.config, found);
  for (const k of plan.kept) out(`config: keeping your ${k}`);
  if (!plan.changes.length) {
    out(`config: no changes (${configFile})`);
  } else {
    out(`config: ${ex.config ? "would update" : "writing"} ${configFile}`);
    for (const c of plan.changes) out(`  + ${c}`);
    let apply = ex.config == null || args.yes;
    if (!apply && isTTY) apply = await confirm("Apply these changes? [Y/n] ");
    if (!apply) {
      out("config: not changed (rerun with --yes to apply)");
    } else {
      try { writeConfig(configFile, plan.next); } catch (e) {
        out(`config: write failed: ${/** @type {any} */ (e).message}`);
        return 1;
      }
      out("config: saved");
      // Provider pins are read once per runtime: rebuild it so the ping and the demo run on them.
      rt = deps.makeRuntime();
      core = rt.providers.filter((p) => /** @type {readonly string[]} */ (CORE).includes(p.name));
    }
  }

  // 3. Ping. Enabled = the providers on disk now (a kept enabled:false is skipped).
  const cfg = rt.getConfig() || {};
  const enabled = found.filter((n) => !(cfg.providers && cfg.providers[n] && cfg.providers[n].enabled === false)
    && !(n === "openrouter" && cfg.openrouter && cfg.openrouter.enabled === false));
  if (!enabled.length) {
    out(`All providers found are turned off in ${configFile}.`);
    out(`Set ${found.map((n) => `providers.${n}.enabled`).join(", ")} to true to use them, then rerun init.`);
    printInstall(out, env, returning, root);
    return 1;
  }
  // Each codex record is pinged too: which model ids answer depends on the codex login.
  const codexRecords = enabled.includes("codex")
    ? ((cfg.openrouter && cfg.openrouter.models) || []).filter((/** @type {any} */ m) => m.provider === "codex")
    : [];
  /** @type {{n: string, voice?: string, model?: string, effort?: string}[]} */
  const targets = [
    ...enabled.map((n) => ({ n })),
    ...codexRecords.map((/** @type {any} */ m) => ({ n: "codex", voice: `codex:${m.alias}`, model: m.model, effort: m.reasoning_effort })),
  ];
  const pings = await Promise.all(targets.map(async ({ n, voice, model, effort }) => {
    const p = core.find((x) => x.name === n);
    // A GPT voice is pinged at its own effort: a model that rejects it would pass a `low` ping.
    const pingEffort = n === "codex" ? effort : "low";
    let r;
    try { r = await p.ask({ prompt: PING_PROMPT, timeoutMs: PING_TIMEOUT_MS, ...(pingEffort ? { reasoningEffort: pingEffort } : {}), ...(model ? { model } : {}) }); } catch (e) {
      r = { isError: true, errorKind: "internal", message: String(/** @type {any} */ (e).message || e) };
    }
    return { n, voice, model, r };
  }));
  let okCount = 0;
  for (const { n, voice, model, r } of pings) {
    if (r && !r.isError) okCount++;
    const secs = r && typeof r.ms === "number" ? ` ${(r.ms / 1000).toFixed(1)}s` : "";
    const ran = model || (n === "codex" && r && r.model && r.model !== "default" ? r.model : "");
    const label = voice ? `GPT (${voice})` : LABEL[n];
    out(`ping ${label}${ran ? ` ${ran}` : ""}: ${r && !r.isError ? "OK" : `FAIL ${(r && r.errorKind) || "unknown"}`}${secs}`);
  }
  if (!okCount) {
    out("No provider answered. Check the keys and logins above, then rerun init.");
    printInstall(out, env, returning, root);
    return 1;
  }

  // 4. Demo: one small consensus through the normal engine.
  const runDemo = args.demo === null ? !returning : args.demo;
  if (!runDemo) {
    out(returning ? "demo: skipped (already set up; --demo runs it)" : "demo: skipped");
  } else {
    out("demo: one short consensus (about a minute)...");
    const getConfig = () => {
      const c = rt.getConfig() || {};
      const cons = c.consensus || {};
      // A host arbiter needs an agent driving the loop; init has none, so fall back to auto.
      return { ...c, consensus: { ...cons, arbiter: cons.arbiter === "host" ? "auto" : (cons.arbiter || "auto"), maxWallMs: DEMO_WALL_MS } };
    };
    const srv = deps.buildServer({ providers: rt.providers, getConfig });
    const res = await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "consensus", arguments: { prompt: DEMO_PROMPT, maxRounds: 1, reasoningEffort: "low" } } });
    if (srv.close) srv.close();
    printDemo(out, res);
  }

  printInstall(out, env, returning, root);
  out(`done in ${((now() - started) / 1000).toFixed(1)}s`);
  return 0;
}

/**
 * @param {(l:string)=>void} out
 * @param {any} res JSON-RPC response from the consensus tool
 */
function printDemo(out, res) {
  let p;
  try { p = JSON.parse(res.result.content[0].text); } catch { out("demo: no result"); return; }
  if (p.error) { out(`demo: FAIL ${p.error}`); return; }
  const arb = p.arbiter && p.arbiter.provider;
  const voices = (p.opinions || []).map((/** @type {any} */ o) => `${o.source}${o.isError ? ` (FAIL ${o.errorKind || "error"})` : o.verdict ? ` ${o.verdict}` : ""}`);
  out(`demo verdict: ${p.verdict || "none"}${p.converged ? " (converged)" : p.converged === false ? " (not converged in 1 round)" : ""}`);
  out(`  arbiter: ${arb || "none"}`);
  out(`  voices: ${voices.length ? voices.join(", ") : "none"}`);
}

/**
 * @param {(l:string)=>void} out
 * @param {Record<string,string|undefined>} env
 * @param {boolean} short
 * @param {string} root
 */
function printInstall(out, env, short, root) {
  const rows = installRows(root);
  if (!rows) { out(`install: nothing to do, this is an installed plugin (${root})`); return; }
  const host = detectHost(env);
  const row = host && rows.find((r) => r[0] === host);
  if (row) { out(`install (${row[0]}): ${row[1]}`); return; }
  if (short) { out(rows === INSTALL ? "install: see https://github.com/antonbabenko/deliberation#install" : `install: ${rows[rows.length - 1][1]}`); return; }
  out("install for your host:");
  for (const [h, line] of rows) out(`  ${h.padEnd(12)} ${line}`);
}

module.exports = { runInit, planConfig, parseArgs, detectHost, installRows, readExisting, INSTALL, DEMO_PROMPT };
