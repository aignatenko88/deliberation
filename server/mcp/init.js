"use strict";

/**
 * `deliberation-mcp init` - first-run setup from the command line, on any host.
 *
 * 1. Detect credentials: codex (CLI + login) and agy via the providers' own stat-only health
 *    checks, plus the XAI / OpenRouter / Gemini keys (gemini's health covers GEMINI_API_KEY),
 *    and Amazon Bedrock (its API key, or AWS credentials when --bedrock asks for them).
 * 2. Write the config (core/paths.js; DELIBERATION_CONFIG wins): a new file enables each
 *    provider found; an existing file only gains the missing `enabled` flags, shown as a diff.
 * 3. Ping each enabled provider and GPT voice with one tiny prompt; OK or FAIL with the errorKind.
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
const { bedrockPanel, isOpenAiModel } = require("../../core/bedrock-panel.js");
const { geminiVoice } = require("../../core/gemini-panel.js");
const { geminiApiKey, useGeminiApi } = require("../../core/providers/gemini.js");
const { makeAwsCredentials, validProfile, validRegion, DEFAULT_REGION } = require("../../core/aws-auth.js");
const { schemaRef } = require("../../core/schema-ref.js");

const CORE = /** @type {const} */ (["codex", "gemini", "grok", "openrouter"]);
/** @type {Record<string,string>} */
const LABEL = { codex: "GPT (codex)", gemini: "Gemini", grok: "Grok (xAI)", openrouter: "OpenRouter", bedrock: "Amazon Bedrock" };
const BEDROCK_KEY_ENV = "AWS_BEARER_TOKEN_BEDROCK";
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
 * @typedef {Object} InitArgs
 * @property {boolean} yes
 * @property {boolean|null} demo
 * @property {boolean} help
 * @property {boolean} [bedrock]  seat GPT models on Amazon Bedrock
 * @property {string} [awsProfile]
 * @property {string} [awsRegion]
 * @property {boolean} [gemini]  seat Gemini 4 Carbon over the Gemini API key
 * @property {string} [error]
 */

/**
 * Parse init flags. Unknown flags are an error so a typo never runs a paid demo.
 * @param {string[]} argv
 * @returns {InitArgs}
 */
function parseArgs(argv) {
  /** @type {InitArgs} */
  const o = { yes: false, demo: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (a === "--yes" || a === "-y") o.yes = true;
    else if (a === "--no-demo") o.demo = false;
    else if (a === "--demo") o.demo = true;
    else if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--bedrock") o.bedrock = true;
    else if (a === "--gemini") o.gemini = true;
    else if (flag === "--aws-profile" || flag === "--aws-region") {
      const raw = eq > 0 ? a.slice(eq + 1) : argv[++i];
      const value = flag === "--aws-profile" ? validProfile(raw) : validRegion(raw);
      if (!value) return { ...o, error: `${flag} needs ${flag === "--aws-profile" ? "an AWS CLI profile name" : "an AWS Region such as us-east-1"}` };
      o.bedrock = true;
      if (flag === "--aws-profile") o.awsProfile = value; else o.awsRegion = value;
    } else return { ...o, error: `unknown option: ${a}` };
  }
  return o;
}

/**
 * @typedef {Object} BedrockFound
 * @property {boolean} on  a working way to reach Bedrock was found
 * @property {("api-key"|"aws")} [auth]
 * @property {string} [region]
 * @property {string} [profile]
 * @property {boolean} [explicit]  asked for with --bedrock
 * @property {string} [note]  why it is off, or how to turn it on
 * @property {boolean} [hint]  the note is a suggestion, not a failure
 */

/**
 * How this machine reaches Amazon Bedrock. The API key variable is a Bedrock credential, so it
 * counts on its own; AWS credentials are used only on request (--bedrock, or a saved auth "aws").
 * @param {InitArgs} args
 * @param {any} existing  parsed config, or null
 * @param {Record<string,string|undefined>} env
 * @param {typeof makeAwsCredentials} make
 * @returns {Promise<BedrockFound>}
 */
async function detectBedrock(args, existing, env, make) {
  const saved = (existing && existing.providers && typeof existing.providers.bedrock === "object" && existing.providers.bedrock) || {};
  const keyEnv = typeof saved.apiKeyEnv === "string" && saved.apiKeyEnv.trim() ? saved.apiKeyEnv.trim() : BEDROCK_KEY_ENV;
  const explicit = !!args.bedrock;
  if (saved.enabled === false && !explicit) return { on: false };
  const profile = args.awsProfile || validProfile(saved.profile);
  const aws = !!args.awsProfile || saved.auth === "aws" || (explicit && !env[keyEnv]);
  if (!aws && env[keyEnv]) return { on: true, auth: "api-key", explicit, ...(args.awsRegion ? { region: args.awsRegion } : {}) };
  const creds = make({ profile, env });
  if (!aws) {
    return { on: false, ...(creds.available().ok ? { hint: true, note: "Amazon Bedrock: AWS credentials found; rerun with --bedrock to run GPT models through Bedrock (billed to that AWS account)" } : {}) };
  }
  try { await creds.get(); } catch (e) {
    return { on: false, explicit, note: `Amazon Bedrock: ${String(/** @type {any} */ (e).message || e)}` };
  }
  const region = args.awsRegion || validRegion(saved.region) || validRegion(env.AWS_REGION) || validRegion(env.AWS_DEFAULT_REGION)
    || (await creds.region().catch(() => undefined)) || DEFAULT_REGION;
  return { on: true, auth: "aws", explicit, region, ...(profile ? { profile } : {}) };
}

/** @param {any} config  a config file's content */
const hasBedrockGpt = (config) => Object.values((config && typeof config.models === "object" && config.models) || {})
  .some((/** @type {any} */ m) => m && m.provider === "bedrock" && isOpenAiModel(m.model));

/**
 * The config init would write. Pure: never touches the input object.
 * - No existing config, codex found: the GPT panel of core/codex-panel.js (a pinned model and
 *   a second GPT voice) is the whole panel. Every other provider is written `enabled: false`,
 *   found or not, so a credential that happens to be on the machine never seats a voice.
 * - No existing config, Bedrock found and either no codex or --bedrock: the same two GPT models
 *   as Bedrock model records (core/bedrock-panel.js), with codex and the rest `enabled: false`.
 * - No existing config, neither: a minimal file enabling every provider found. No model
 *   records, so OPENROUTER_API_KEY alone gets the built-in OpenRouter panel.
 * - Existing config: only providers.<name>.enabled is added, and only where it is absent.
 *   An explicit `enabled: false` is the user's choice and is kept (reported in `kept`).
 *   --bedrock is a request, so providers.bedrock is made to match the connection that was
 *   checked (changed values are shown as `old -> new`), and the GPT records are added when the
 *   file has no Bedrock GPT record. A model record is never replaced.
 * - --gemini, any file: providers.gemini becomes the voice of core/gemini-panel.js next to
 *   whatever else is seated. On an existing file an `apiModel` or a thinking level already there
 *   is kept, and another model gets no thinking level.
 * @param {any} existing parsed config object, or null when there is no file
 * @param {string[]} found provider names with a working credential
 * @param {BedrockFound} [bedrock]
 * @param {boolean} [seatGemini]  --gemini was given and a Gemini API key is set
 * @returns {{next:any, changes:string[], kept:string[]}}
 */
function planConfig(existing, found, bedrock, seatGemini) {
  const viaBedrock = bedrock && bedrock.on ? bedrock : null;
  /** @param {Record<string, any>} block */
  const describeBedrock = (block) => (block.auth === "aws"
    ? `AWS credentials${block.profile ? ` of profile ${block.profile}` : ""}, region ${block.region}`
    : `the Bedrock API key in ${BEDROCK_KEY_ENV}${block.region ? `, region ${block.region}` : ""}`);
  if (existing == null) {
    const seat = viaBedrock && (viaBedrock.explicit || !found.includes("codex")) ? "bedrock" : found.includes("codex") ? "codex" : null;
    const panel = seat === "bedrock" ? bedrockPanel(/** @type {BedrockFound} */ (viaBedrock)) : seat === "codex" ? codexPanel() : null;
    const plain = (panel ? [] : found).filter((n) => !(seatGemini && n === "gemini"));
    /** @type {Record<string, any>} */
    const providers = Object.fromEntries(plain.map((n) => [n, { enabled: true }]));
    const changes = plain.map((n) => `providers.${n}.enabled: true`);
    if (panel && seat) {
      providers[seat] = panel.provider;
      changes.push(`providers.${seat}.enabled: true`);
      changes.push(seat === "codex"
        ? `providers.codex.model: ${panel.provider.model} (effort ${panel.provider.reasoningEffort})`
        : `providers.bedrock: ${describeBedrock(panel.provider)}`);
      for (const [id, m] of Object.entries(panel.models)) changes.push(`models.${id}: ${m.model} through ${seat} (effort ${m.reasoningEffort})`);
      for (const n of CORE) {
        if (n === seat || (seatGemini && n === "gemini")) continue;
        providers[n] = { enabled: false };
        changes.push(`providers.${n}.enabled: false${found.includes(n) ? ` (${LABEL[n]} found; set it to true to seat it)` : ""}`);
      }
    }
    if (seatGemini) {
      providers.gemini = geminiVoice();
      changes.push(`providers.gemini: ${providers.gemini.apiModel} over the Gemini API key (reviews at effort ${providers.gemini.consensusReasoningEffort})`);
    }
    const next = { $schema: schemaRef(), version: 1, providers, ...(panel ? { models: panel.models } : {}), consensus: { arbiter: "auto" } };
    return { next, changes, kept: [] };
  }
  const next = structuredClone(existing);
  /** @type {string[]} */ const changes = [];
  /** @type {string[]} */ const kept = [];
  if (viaBedrock && viaBedrock.explicit) {
    const panel = bedrockPanel(viaBedrock);
    if (!next.providers || typeof next.providers !== "object") next.providers = {};
    const block = next.providers.bedrock && typeof next.providers.bedrock === "object" ? { ...next.providers.bedrock } : {};
    for (const [k, v] of Object.entries(panel.provider)) {
      if (block[k] === v) continue;
      changes.push(`providers.bedrock.${k}: ${block[k] === undefined ? v : `${block[k]} -> ${v}`}`);
      block[k] = v;
    }
    next.providers.bedrock = block;
    if (!hasBedrockGpt(next)) {
      const models = next.models && typeof next.models === "object" ? { ...next.models } : {};
      for (const [id, m] of Object.entries(panel.models)) {
        // An id in use belongs to another voice (the Codex panel's `sol`): the record gets its own.
        const free = [id, `${id}-bedrock`].find((x) => models[x] === undefined);
        if (!free) { kept.push(`models.${id} and models.${id}-bedrock (no Bedrock record added for ${m.model})`); continue; }
        models[free] = m;
        changes.push(`models.${free}: ${m.model} through bedrock (effort ${m.reasoningEffort})`);
      }
      next.models = models;
    }
    const codex = next.providers.codex;
    if (hasBedrockGpt(next) && !found.includes("codex") && !(codex && typeof codex === "object" && codex.enabled !== undefined)) {
      next.providers.codex = { ...(codex && typeof codex === "object" ? codex : {}), enabled: false };
      changes.push("providers.codex.enabled: false (no codex CLI here; ask-gpt answers through Bedrock)");
    }
  }
  if (seatGemini) {
    if (!next.providers || typeof next.providers !== "object") next.providers = {};
    const block = next.providers.gemini && typeof next.providers.gemini === "object" ? { ...next.providers.gemini } : {};
    const voice = geminiVoice();
    const level = ["consensusReasoningEffort", "reasoningEffort"]
      .flatMap((k) => [["gemini", block], ["defaults", next.providers.defaults]].filter(([, b]) => b?.[k] !== undefined).map(([at, b]) => `providers.${at}.${k}: ${b[k]}`))[0];
    for (const [k, v] of Object.entries(voice)) {
      if (block[k] === v) continue;
      if (k === "consensusReasoningEffort" && (level || block.apiModel !== voice.apiModel)) { if (level) kept.push(level); continue; }
      if (k === "apiModel" && block[k] !== undefined) { kept.push(`providers.gemini.apiModel: ${block[k]}`); continue; }
      changes.push(`providers.gemini.${k}: ${block[k] === undefined ? v : `${block[k]} -> ${v}`}`);
      block[k] = v;
    }
    next.providers.gemini = block;
  }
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
 * @param {typeof makeAwsCredentials} [deps.awsCredentials]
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
    out("usage: deliberation-mcp init [--yes] [--no-demo | --demo] [--gemini] [--bedrock] [--aws-profile NAME] [--aws-region REGION]");
    out("  --yes      apply config changes without asking (non-interactive)");
    out("  --no-demo  skip the demo consensus");
    out("  --demo     run the demo even when Deliberation was used here before");
    out("  --gemini   seat Gemini 4 Carbon over your Gemini API key, GEMINI_API_KEY (billed to that key's Google project)");
    out("  --bedrock  run GPT models on Amazon Bedrock with your AWS credentials (billed to that AWS account)");
    out("  --aws-profile NAME, --aws-region REGION  the AWS CLI profile and Region to use; both imply --bedrock");
    return args.error ? 2 : 0;
  }

  const ropts = { env, home: deps.home };
  const configFile = paths.resolveConfigPath(/** @type {any} */ (ropts));
  const returning = priorUse(configFile, ropts);
  out(returning ? "deliberation init (existing setup)" : "deliberation init");

  // 1. Detect. Health checks are stat/env only: nothing is spawned and no key is read out.
  // The one exception is asked for: AWS credentials for Bedrock are resolved through the AWS CLI.
  let rt = deps.makeRuntime();
  let core = rt.providers.filter((p) => /** @type {readonly string[]} */ (CORE).includes(p.name));
  const { unhealthy, needsLogin } = await deps.probeHealth(core);
  /** @type {string[]} */ const found = [];
  /** @type {string[]} */ const notes = [];
  const geminiKey = !!geminiApiKey(env);
  for (const n of CORE) {
    if (!core.some((p) => p.name === n)) continue;
    // --gemini writes the API key transport, so the key decides, not the saved transport's health.
    if (n === "gemini" && args.gemini) { if (geminiKey) found.push(n); continue; }
    if (needsLogin.has(n)) { notes.push(`${LABEL[n]}: installed, not logged in (run: codex login)`); continue; }
    if (unhealthy.has(n)) { notes.push(`${LABEL[n]}: ${KEY_ENV[n] ? `${KEY_ENV[n]} not set` : "not found"}`); continue; }
    found.push(n);
  }
  if (env.GOOGLE_API_KEY && !env.GEMINI_API_KEY) {
    notes.push('GOOGLE_API_KEY is set; Gemini reads it only with providers.gemini.transport "api" (set GEMINI_API_KEY to use the Gemini API)');
  }
  const ex = readExisting(configFile);
  const bedrock = await detectBedrock(args, "config" in ex ? ex.config : null, env, deps.awsCredentials || makeAwsCredentials);
  const foundLabels = [...found.map((n) => LABEL[n]), ...(bedrock.on ? [LABEL.bedrock] : [])];
  out(`found: ${foundLabels.length ? foundLabels.join(", ") : "none"}`);
  if (!returning) for (const n of notes) out(`  ${n}`);
  // A failure is said on every run; the suggestion only on a first run that has no codex.
  if (bedrock.note && (!bedrock.hint || (!returning && !found.includes("codex")))) out(`  ${bedrock.note}`);
  if (bedrock.explicit && !bedrock.on) {
    out("Amazon Bedrock was asked for and cannot be used, so nothing was written. Fix the line above, then rerun init.");
    printInstall(out, env, returning, root);
    return 1;
  }
  if (args.gemini && !geminiKey) {
    out("Gemini was asked for and GEMINI_API_KEY is not set, so nothing was written.");
    out("Create a key at https://aistudio.google.com/apikey, export GEMINI_API_KEY, then rerun init.");
    printInstall(out, env, returning, root);
    return 1;
  }
  if (!foundLabels.length) {
    out("No provider credential found. Set OPENROUTER_API_KEY, GEMINI_API_KEY or XAI_API_KEY, or log in to");
    out("the codex or agy CLI, then rerun init. With an AWS account, `init --bedrock` runs GPT models on Amazon Bedrock.");
    printInstall(out, env, returning, root);
    return 1;
  }

  // 2. Config.
  if ("error" in ex) { out(`config: ${ex.error}`); return 1; }
  const plan = planConfig(ex.config, found, bedrock, !!args.gemini);
  for (const k of plan.kept) out(`config: keeping your ${k}`);
  if (bedrock.explicit && !hasBedrockGpt(plan.next)) {
    out(`config: no GPT record could be added to ${configFile}, so nothing was written.`);
    out('Add a model record with provider "bedrock" and a model such as global.openai.gpt-6.3-astra under a free id, then rerun init.');
    printInstall(out, env, returning, root);
    return 1;
  }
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
      // A server that is already running keeps the provider settings it started with.
      if (ex.config) out("  restart your host to apply it: a running Deliberation server reads provider settings once, at start");
      // Provider pins are read once per runtime: rebuild it so the ping and the demo run on them.
      rt = deps.makeRuntime();
      core = rt.providers.filter((p) => /** @type {readonly string[]} */ (CORE).includes(p.name));
    }
  }

  // 3. Ping. Enabled = the providers on disk now (a kept enabled:false is skipped).
  const cfg = rt.getConfig() || {};
  const enabled = found.filter((n) => !(cfg.providers && cfg.providers[n] && cfg.providers[n].enabled === false)
    && !(n === "openrouter" && cfg.openrouter && cfg.openrouter.enabled === false));
  const records = (/** @type {string} */ prov) => ((cfg.openrouter && cfg.openrouter.models) || []).filter((/** @type {any} */ m) => m.provider === prov);
  const bedrockOn = bedrock.on && !(cfg.providers && cfg.providers.bedrock && cfg.providers.bedrock.enabled === false);
  const bedrockRecords = bedrockOn ? records("bedrock") : [];
  if (!enabled.length && !bedrockRecords.length) {
    if (found.length) {
      out(`All providers found are turned off in ${configFile}.`);
      out(`Set ${found.map((n) => `providers.${n}.enabled`).join(", ")} to true to use them, then rerun init.`);
    } else {
      out(bedrockOn
        ? `Amazon Bedrock is reachable, but no model record in ${configFile} uses it. Rerun with --bedrock to add the GPT panel.`
        : `Amazon Bedrock is turned off in ${configFile}. Set providers.bedrock.enabled to true, then rerun init.`);
    }
    printInstall(out, env, returning, root);
    return 1;
  }
  // Each codex record is pinged too: which model ids answer depends on the codex login.
  const codexRecords = enabled.includes("codex") ? records("codex") : [];
  const bedrockDefaults = cfg.providers?.bedrock?.defaults || {};
  /** @type {{n: string, voice?: string, model?: string, effort?: string, maxTokens?: number, stream?: boolean}[]} */
  const targets = [
    ...enabled.map((n) => ({ n })),
    ...codexRecords.map((/** @type {any} */ m) => ({ n: "codex", voice: `codex:${m.alias}`, model: m.model, effort: m.reasoning_effort })),
    ...bedrockRecords.map((/** @type {any} */ m) => ({ n: "bedrock", voice: `bedrock:${m.alias}`, model: m.model, effort: m.reasoning_effort ?? bedrockDefaults.reasoning_effort, maxTokens: m.maxTokens ?? bedrockDefaults.maxTokens, stream: m.stream })),
  ];
  const pings = await Promise.all(targets.map(async ({ n, voice, model, effort, maxTokens, stream }) => {
    const p = rt.providers.find((x) => x.name === n);
    // A GPT voice is pinged at its own effort: a model that rejects it would pass a `low` ping.
    const pingEffort = n === "codex" || n === "bedrock" ? effort : "low";
    let r;
    try { r = await p.ask({ prompt: PING_PROMPT, timeoutMs: PING_TIMEOUT_MS, ...(pingEffort ? { reasoningEffort: pingEffort } : {}), ...(model ? { model } : {}), ...(maxTokens ? { maxTokens } : {}), ...(stream !== undefined ? { stream } : {}) }); } catch (e) {
      r = { isError: true, errorKind: "internal", message: String(/** @type {any} */ (e).message || e) };
    }
    return { n, voice, model, r };
  }));
  let okCount = 0;
  for (const { n, voice, model, r } of pings) {
    if (r && !r.isError) okCount++;
    const secs = r && typeof r.ms === "number" ? ` ${(r.ms / 1000).toFixed(1)}s` : "";
    const overApi = n === "gemini" && useGeminiApi(cfg.providers && cfg.providers.gemini && cfg.providers.gemini.transport, env);
    const ran = model || ((n === "codex" || overApi) && r && r.model && r.model !== "default" ? r.model : "");
    const label = voice ? `${n === "bedrock" && !isOpenAiModel(model) ? "Bedrock" : "GPT"} (${voice})` : LABEL[n];
    out(`ping ${label}${ran ? ` ${ran}` : ""}: ${r && !r.isError ? "OK" : `FAIL ${(r && r.errorKind) || "unknown"}`}${secs}`);
    // The provider's own words say what is missing: access, a model agreement, a Region, billing.
    if ((n === "bedrock" || overApi) && r && r.isError && r.message) out(`  ${String(r.message).slice(0, 300)}`);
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
    // The engine's result names a failed voice's errorKind only; AWS's own words say what to
    // fix, and Bedrock can answer a first call and deny the next (a model with no agreement).
    /** @type {Map<string,string>} */ const refused = new Map();
    const providers = rt.providers.map((p) => {
      if (p.name !== "bedrock") return p;
      const watched = Object.create(p);
      watched.ask = async (/** @type {any} */ req) => {
        const r = await p.ask(req);
        if (r && r.isError && r.message) refused.set(String(req.model || p.name), String(r.message));
        return r;
      };
      return watched;
    });
    const srv = deps.buildServer({ providers, getConfig });
    const res = await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "consensus", arguments: { prompt: DEMO_PROMPT, maxRounds: 1, reasoningEffort: "low" } } });
    if (srv.close) srv.close();
    printDemo(out, res);
    for (const [model, why] of refused) out(`  ${model}: ${why.replace(/\s+/g, " ").slice(0, 300)}`);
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
  if (p.error === "insufficient-peers") { out("demo: skipped, it needs two models. /consensus works with one, because Claude takes part in it"); return; }
  if (p.error) { out(`demo: FAIL ${p.error}`); return; }
  const arb = p.arbiter && p.arbiter.provider;
  const opinions = p.opinions || [];
  const voices = opinions.map((/** @type {any} */ o) => `${o.source}${o.isError ? ` (FAIL ${o.errorKind || "error"})` : o.invalidReply ? " (invalid JSON)" : o.verdict ? ` ${o.verdict}${o.structured === false ? " (text)" : ""}` : ""}`);
  // A run the engine stopped with every voice failed still carries a verdict field; it is not a review.
  if (p.stopReason && opinions.length && opinions.every((/** @type {any} */ o) => o.isError)) out(`demo: FAIL, no voice answered (${p.stopReason})`);
  else out(`demo verdict: ${p.verdict || "none"}${p.converged ? " (converged)" : p.converged === false ? " (not converged in 1 round)" : ""}`);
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

module.exports = { runInit, planConfig, parseArgs, detectBedrock, detectHost, installRows, readExisting, INSTALL, DEMO_PROMPT };
