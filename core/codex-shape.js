"use strict";
// The closed shapes a Codex model id and reasoning effort must match before they reach
// `codex exec` argv. Side-effect free, so the config validator can share them with the provider.

// codex's own `model_reasoning_effort` values (the serde enum in codex-cli 0.160).
const CODEX_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
// A model id: no leading dash (never read as a flag), no quotes or spaces.
const CODEX_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
/** @param {unknown} v @returns {(string|undefined)} */
const codexModel = (v) => (typeof v === "string" && CODEX_MODEL_RE.test(v) ? v : undefined);
/** @param {unknown} v @returns {(string|undefined)} */
const codexEffort = (v) => (typeof v === "string" && CODEX_EFFORTS.includes(v) ? v : undefined);

module.exports = { CODEX_EFFORTS, CODEX_MODEL_RE, codexModel, codexEffort };
