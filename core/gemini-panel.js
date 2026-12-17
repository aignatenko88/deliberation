"use strict";
// The Gemini voice init seats on request: Gemini 4 Carbon over an API key. No effort is pinned:
// the model's own default, `medium`, reviews in a fraction of the time and cost of `high`.

// transport "api" keeps the Antigravity CLI out: under "auto" a session started without the key
// would run Gemini through agy wherever that is installed.
const GEMINI_VOICE = Object.freeze({ enabled: true, transport: "api", apiModel: "gemini-4-carbon" });

/** @returns {{enabled: boolean, transport: string, apiModel: string}} a fresh copy of the providers.gemini block */
const geminiVoice = () => ({ ...GEMINI_VOICE });

module.exports = { geminiVoice, GEMINI_VOICE };
