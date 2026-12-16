"use strict";
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { resolveCommand, commandOnPath, shimMessage, killTree } = require("../resolve-bin.js");
const { clampToHostBudget, annotateTimeout } = require("../host-budget.js");
const { groundingNote } = require("../grounding.js");
const { repeatsKey, reviewResponseFormat, structuredReplies } = require("../review-schema.js");
const { toErrorResult } = require("../provider.js");
const { scopeFiles } = require("../file-roots.js");

/** @typedef {import("../types.js").DelegationRequest} Request */
/** @typedef {import("../types.js").FileDelivery} Delivery */
/** @typedef {{enabled?:boolean, model?:string, effort?:string, timeoutMs?:number, bin?:string}} ClaudeConfig */
/** @typedef {(files:import("../types.js").FileRef[], opts:{roots:string[]})=>{blocks:string[], fileDelivery:Delivery[]}} InlineFiles */

/** @param {ClaudeConfig} [opts] */
function claudeConfig(opts = {}) {
  return {
    enabled: opts.enabled === true,
    model: typeof opts.model === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(opts.model.trim()) ? opts.model.trim() : "claude-fable-5-2",
    effort: typeof opts.effort === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(opts.effort.trim()) ? opts.effort.trim() : "high",
    timeoutMs: opts.timeoutMs && Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 900000,
    bin: typeof opts.bin === "string" && opts.bin.trim() ? opts.bin.trim() : "claude",
  };
}

/** @param {ReturnType<typeof claudeConfig>} config @param {Partial<Request>} req */
function claudeSettings({ model, effort, timeoutMs }, req) {
  return { model, reasoningEffort: effort, askEffort: effort, consensusEffort: effort,
    effortSource: "config/default resolution", timeoutMs: req.timeoutMs && req.timeoutMs > 0 ? req.timeoutMs : timeoutMs };
}

/** @param {Record<string, {outputTokens?:number}>} models */
function servedModel(models) {
  if (!models || typeof models !== "object" || Array.isArray(models)) return null;
  let best = null;
  for (const name of Object.keys(models)) {
    if (best === null || (models[name]?.outputTokens ?? 0) > (models[best]?.outputTokens ?? 0)) best = name;
  }
  return best;
}

/** @param {string} cmd @param {string[]} args @param {string} prompt @param {number} timeoutMs @param {AbortSignal} [signal] */
async function run(cmd, args, prompt, timeoutMs, signal) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("DELIBERATION_")));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "deliberation-claude-"));
  try {
    const child = spawn(cmd, args, { cwd, env, detached: process.platform !== "win32", windowsHide: true });
    let stdout = "", stderr = "", timedOut = false;
    const expire = () => { timedOut = true; killTree(child); };
    const timer = setTimeout(expire, timeoutMs);
    /** @type {() => void} */ let abort = expire;
    // The caller is gone when its signal fires, so what has been read goes out now, not when the child closes.
    const gone = new Promise(resolve => { abort = () => { expire(); resolve([1]); }; });
    signal?.addEventListener("abort", abort, { once: true });
    try {
      child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", chunk => { if (stderr.length < 500) stderr += chunk; });
      let inputError;
      child.stdin.on("error", error => { inputError = error; });
      child.stdin.end(prompt);
      const [code] = /** @type {[number]} */ (await Promise.race([once(child, "close"), gone]));
      if (inputError && !timedOut && code === 0) throw inputError;
      return { code, stdout, stderr, timedOut };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

/** @param {ClaudeConfig & {inlineFiles?:InlineFiles}} [opts] @returns {import("../types.js").Provider} */
function makeClaudeProvider(opts = {}) {
  const config = claudeConfig(opts);
  const { model, effort, bin } = config;
  const executable = /[\\/]/.test(bin) ? path.resolve(bin) : bin;
  const target = () => resolveCommand(executable);
  const name = "claude";
  return {
    name,
    structuredReplies: structuredReplies(name, {}),
    capabilities: { canImplement: false, walksFilesystem: false, multiTurn: false, fileUpload: false, fixedModelEffort: true },
    resolveSettings: req => claudeSettings(config, req),
    async health() {
      const { cmd, shim } = target();
      if (shim) return { ok: false, reason: shimMessage(bin, cmd, "providers.claude.bin") };
      const available = commandOnPath(cmd, { exists(file) {
        try {
          fs.accessSync(file, fs.constants.X_OK);
          return fs.statSync(file).isFile();
        } catch { return false; }
      } });
      return available ? { ok: true } : { ok: false, reason: `claude CLI not found or not executable (tried "${cmd}"). Install Claude Code or set providers.claude.bin.` };
    },
    async ask(req) {
      const started = Date.now();
      const fail = (/** @type {string} */ errorKind, /** @type {string} */ message) =>
        toErrorResult(name, model, started, { message }, () => ({ errorKind, retryable: errorKind === "timeout" }), { reasoningEffort: effort });
      if (req.mode !== undefined && req.mode !== "advisory") return fail("config", "Claude is read-only and refuses workspace-write.");
      if (req.signal?.aborted) return fail("timeout", "Claude call cancelled.");
      const { cmd, shim } = target();
      if (shim) return fail("not-found", shimMessage(bin, cmd, "providers.claude.bin"));
      const args = ["-p", "--model", model, "--effort", effort, "--output-format", "json",
        "--json-schema", JSON.stringify(reviewResponseFormat(req).json_schema.schema),
        "--no-session-persistence", "--tools", "", "--strict-mcp-config"];
      try {
        /** @type {string[]} */ let blocks = [];
        /** @type {Delivery[]} */ let fileDelivery = [];
        if (req.files?.length) {
          if (!opts.inlineFiles) return fail("config", "Claude requires the inline file reader for attachments.");
          ({ blocks, fileDelivery } = opts.inlineFiles(scopeFiles(req.files), { roots: [req.cwd || process.cwd()] }));
        }
        const prompt = [req.developerInstructions, groundingNote(), ...blocks, req.prompt].filter(Boolean).join("\n\n");
        const clamp = clampToHostBudget(claudeSettings(config, req).timeoutMs, process.env, req.hostBudgetRemainingMs);
        const timeoutMs = clamp.timeoutMs ?? config.timeoutMs;
        const { code, stdout, stderr, timedOut } = await run(cmd, args, prompt, timeoutMs, req.signal);
        /** @type {any} */ let reply;
        try { reply = JSON.parse(stdout); } catch { /* reported below */ }
        /** What Claude wrote, for a reader: it is no review. */
        const written = () => [typeof reply?.result === "string" && reply.result.trim(), reply?.structured_output && JSON.stringify(reply.structured_output)].filter(Boolean).join("\n");
        if (timedOut) return fail("timeout", annotateTimeout({ code: "timeout", message: `Claude timed out after ${timeoutMs} ms` }, clamp).message + (written() ? "\n" + written() : ""));
        // A cut or refused answer can come with an exit code, and its reason is only in the envelope.
        if (code !== 0 && !(reply && typeof reply === "object" && (reply.refusal || reply.stop_reason))) return fail("unknown", [`Claude exited with code ${code}.`, stderr, written()].filter(Boolean).join("\n"));
        if (reply === undefined) return fail("parse", "Claude returned invalid JSON.");
        if (!reply || typeof reply !== "object" || Array.isArray(reply)) return fail("parse", "Expected one Claude JSON object.");
        const stop = reply.refusal ? "refusal" : reply.stop_reason;
        const cut = ["max_tokens", "model_context_window_exceeded", "pause_turn"].includes(stop);
        if (code !== 0 || reply.is_error === true || reply.subtype !== "success") {
          return fail(stop === "refusal" ? "refused" : cut ? "truncated" : "unknown", [`Claude reported an error (subtype: ${reply.subtype}${stop ? `, stop_reason: ${stop}` : ""}).`, written()].filter(Boolean).join("\n"));
        }
        if (reply.structured_output == null) return fail("parse", ["Claude returned no structured_output.", written()].filter(Boolean).join("\n"));
        // A cut or refused answer is no review, even when it reads as one.
        const invalid = stop === "refusal" || cut
          || (reply.terminal_reason !== undefined && reply.terminal_reason !== "completed");
        const served = servedModel(reply.modelUsage);
        const { input_tokens, cache_creation_input_tokens = 0, cache_read_input_tokens = 0, output_tokens } = reply.usage || {};
        const promptTokens = input_tokens + cache_creation_input_tokens + cache_read_input_tokens;
        const usage = { promptTokens, cachedTokens: cache_read_input_tokens, completionTokens: output_tokens, totalTokens: promptTokens + output_tokens };
        const fileNotes = fileDelivery.filter(row => !row.delivered);
        return { provider: name, model: served ?? model, servedModel: served,
          ...(req.reviewMode === "signoff" ? { identity: served } : {}), reasoningEffort: effort,
          isError: false, ...(repeatsKey(stdout) || (invalid && (req.context === "consensus" || req.framePass || req.reviewMode === "signoff")) ? { text: req.reviewMode === "signoff" ? "" : written(), unusable: true } : { text: JSON.stringify(reply.structured_output) }), ms: Date.now() - started,
          ...(Number.isFinite(usage.totalTokens) ? { usage } : {}),
          ...(Number.isFinite(reply.total_cost_usd) ? { costUsd: reply.total_cost_usd } : {}),
          ...(fileDelivery.length ? { fileDelivery } : {}), ...(fileNotes.length ? { fileNotes } : {}) };
      } catch (error) {
        const e = /** @type {NodeJS.ErrnoException} */ (error);
        return fail(e.code === "ENOENT" || e.code === "EACCES" ? "not-found" : "config", e.message);
      }
    },
  };
}

module.exports = { makeClaudeProvider, claudeConfig, claudeSettings };
