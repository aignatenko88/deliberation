"use strict";
const { callUsesGeminiApi, DEFAULT_GEMINI_API_MODEL } = require("./providers/gemini.js");
const { claudeConfig, claudeSettings } = require("./providers/claude.js");
const { STREAM_DEFAULTS } = require("./providers/openai-compatible.js");
const { codexEffort } = require("./codex-shape.js");
/** The model of a Codex voice whose config names none: the CLI picks it. No model id has this form. */
const CLI_MODEL = "CLI inherited / unknown";
/** Resolve once, before cache/dispatch/introspection. Request overrides are separate from the baseline.
 * @param {string} name @param {any} cfg @param {any} [req] @param {any} [env] */
function resolveSettings(name,cfg={},req={},env=process.env) {
  const c=cfg.providers?.[name]||{},d=cfg.openrouter?.defaults||{};
  if (name === "claude") return claudeSettings(claudeConfig(c), req);
  // Pinned delegates are named `<provider>:<alias>` (openrouter, ollama, lmstudio, bedrock, codex).
  const sep=name.indexOf(':');
  const base=sep>0?name.slice(0,sep):name;
  const alias=sep>0?cfg.openrouter?.models?.find((/** @type {any} */ m)=>m.alias===name.slice(sep+1)&&(m.provider||'openrouter')===base):null;
  const provider=cfg.providers?.[base]||{};
  // Gemini over the API key: an API model id and a per-call effort, unlike agy's fused ids.
  const geminiApi=base==='gemini'&&callUsesGeminiApi(c.transport,req,env);
  const agy=base==='gemini'&&!geminiApi;
  const stream = !agy && Object.hasOwn(STREAM_DEFAULTS, base)
    ? req.stream ?? alias?.stream ?? provider.stream ?? STREAM_DEFAULTS[base]
    : undefined;
  const preset=base==='openrouter'?(req.preset??alias?.preset??provider.preset??cfg.openrouter?.preset??d.preset):undefined;
  // Per-call defaults: OpenRouter's block for openrouter, the provider's own block (providers.bedrock.defaults) for its records.
  const dd=base==='openrouter'?d:sep>0&&base!=='codex'?(provider.defaults||{}):null;
  // A codex record inherits providers.codex efforts, less any the adapter would drop; other records use only their own.
  const own=base==='codex'?{reasoningEffort:codexEffort(provider.reasoningEffort),consensusReasoningEffort:codexEffort(provider.consensusReasoningEffort)}:c;
  const ask=alias?.reasoning_effort??(dd?dd.reasoning_effort:own.reasoningEffort)??(base==='grok'?env.GROK_REASONING_EFFORT||'high':null);
  const consensus=alias?.consensus_reasoning_effort??(dd?dd.consensus_reasoning_effort:own.consensusReasoningEffort)??ask;
  const defaultModel=cfg.openrouter?.models?.find((/** @type {any} */m)=>m.alias===cfg.openrouter?.defaultModel&&(m.provider||'openrouter')==='openrouter')?.model??cfg.openrouter?.defaultModel;
  const model=geminiApi?(c.apiModel||DEFAULT_GEMINI_API_MODEL):alias?.model??c.model??(base==='codex'?CLI_MODEL:base==='gemini'?env.GEMINI_DEFAULT_MODEL||'auto-gemini-3':base==='grok'?env.GROK_DEFAULT_MODEL||'grok-4.6':req.model||defaultModel||'');
  const fused=agy&&/^gemini-/.test(model)?model.match(/(?:^|-)(low|medium|high)(?:$|-)/)?.[1]:null;
  const effort=agy?fused:ask;
  return {model:base==='gemini'?model:alias?.model??req.model??model, preset, reasoningEffort:agy?(fused??undefined):req.reasoningEffort??(req.context==='consensus'?consensus:effort)??undefined,
    askEffort:effort??'inherited / unknown',consensusEffort:(agy?fused:consensus)??'inherited / unknown',
    effortSource:agy?(fused?'model pin':'CLI inherited / unknown'):alias||c.reasoningEffort||c.consensusReasoningEffort||base==='openrouter'?'config/default resolution':base==='grok'?'environment / built-in':geminiApi?'request / API default':'CLI inherited / unknown',
    temperature:req.temperature??alias?.temperature??dd?.temperature,
    maxTokens:req.maxTokens??alias?.maxTokens??dd?.maxTokens,
    stream,
    timeoutMs:req.timeoutMs??alias?.timeout??provider.timeout??cfg.providers?.defaults?.timeout??(base==='openrouter'?d.timeout:undefined)??(base==='codex'?600000:base==='gemini'?300000:180000)};
}
/** @param {any} cfg @param {any} startup */
function effectiveConfig(cfg,startup) {
  return {...cfg,providers:Object.fromEntries(Object.entries({...startup.providers,...cfg.providers}).map(([name,c])=>[name,{...(startup.providers?.[name]||{}),enabled:/** @type {any} */ (c)?.enabled}]))};
}
module.exports={resolveSettings,effectiveConfig,CLI_MODEL};
