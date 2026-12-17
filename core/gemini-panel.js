"use strict";
// The Gemini voice init seats on request: Gemini 4 Carbon over an API key. The model thinks at
// `medium` by default, so reviews pin `high`, the effort the GPT voices run at.

// transport "api" keeps the Antigravity CLI out: under "auto" a session started without the key
// would run Gemini through agy wherever that is installed.
const GEMINI_VOICE = Object.freeze({ enabled: true, transport: "api", apiModel: "gemini-4-carbon", consensusReasoningEffort: "high" });

/** @returns {{enabled: boolean, transport: string, apiModel: string, consensusReasoningEffort: string}} a fresh copy of the providers.gemini block */
const geminiVoice = () => ({ ...GEMINI_VOICE });

module.exports = { geminiVoice, GEMINI_VOICE };
