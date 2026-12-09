"use strict";
// The GPT panel of core/codex-panel.js for a machine without the Codex CLI: the same two models,
// called on Amazon Bedrock. `global.` profiles answer from most Regions; `us.` ones stay in US Regions.

const { CODEX_PROVIDER, CODEX_MODELS } = require("./codex-panel.js");

const OPENAI_ON_BEDROCK_RE = /(^|\.)openai\./;
// Bedrock holds a request's whole output limit against the account's token quota while it runs.
const MAX_TOKENS = 32768;

/** @param {string} id @param {{model: string, reasoningEffort: string, consensusReasoningEffort: string}} from */
const record = (id, from) => [id, {
  provider: "bedrock",
  model: `global.openai.${from.model}`,
  reasoningEffort: from.reasoningEffort,
  consensusReasoningEffort: from.consensusReasoningEffort,
  maxTokens: MAX_TOKENS,
  askAll: true,
  consensus: true,
}];

/**
 * @param {{auth?: string, region?: string, profile?: string}} [o]  how this machine reaches Bedrock
 * @returns {{provider: Record<string, any>, models: Record<string, Record<string, any>>}} a fresh copy
 */
function bedrockPanel(o = {}) {
  return {
    provider: { enabled: true, ...(o.auth === "aws" ? { auth: "aws" } : {}), ...(o.region ? { region: o.region } : {}), ...(o.profile ? { profile: o.profile } : {}) },
    models: Object.fromEntries([
      record("astra", /** @type {any} */ (CODEX_PROVIDER)),
      ...Object.entries(CODEX_MODELS).map(([id, m]) => record(id, /** @type {any} */ (m))),
    ]),
  };
}

/** @param {unknown} model  a Bedrock model or inference profile ID */
const isOpenAiModel = (model) => typeof model === "string" && OPENAI_ON_BEDROCK_RE.test(model);

/**
 * The first Bedrock record that names an OpenAI model: the voice `ask-gpt` uses without Codex.
 * @param {any} config  resolved config
 * @returns {any|undefined}
 */
function bedrockGptRecord(config) {
  const models = (config && config.openrouter && config.openrouter.models) || [];
  return models.find((/** @type {any} */ m) => m && m.provider === "bedrock" && isOpenAiModel(m.model));
}

module.exports = { bedrockPanel, bedrockGptRecord, isOpenAiModel, MAX_TOKENS };
