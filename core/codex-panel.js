"use strict";
// The GPT panel the starter configs share: two different models, so the voices do not repeat
// each other. Effort stays at `high`: `xhigh` doubled the wall time of a review for no more findings.

const CODEX_PROVIDER = Object.freeze({
  enabled: true,
  model: "gpt-6.2-astra",
  reasoningEffort: "high",
  consensusReasoningEffort: "high",
});

const CODEX_MODELS = Object.freeze({
  sol: Object.freeze({
    provider: "codex",
    model: "gpt-6.2-sol",
    reasoningEffort: "high",
    consensusReasoningEffort: "high",
    askAll: true,
    consensus: true,
  }),
});

/** @returns {{provider: Record<string, any>, models: Record<string, Record<string, any>>}} a fresh copy */
function codexPanel() {
  return { provider: { ...CODEX_PROVIDER }, models: Object.fromEntries(Object.entries(CODEX_MODELS).map(([id, m]) => [id, { ...m }])) };
}

module.exports = { codexPanel, CODEX_PROVIDER, CODEX_MODELS };
