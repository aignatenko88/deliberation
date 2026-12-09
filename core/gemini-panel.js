"use strict";
// The Gemini voice init seats on request: Gemini 4 Neon over an API key. The model thinks at
// `high` unless a call says otherwise, the effort the GPT voices run at, so no effort is pinned.

// transport "api" keeps the Antigravity CLI out: under "auto" a session started without the key
// would run Gemini through agy wherever that is installed.
const GEMINI_VOICE = Object.freeze({ enabled: true, transport: "api", apiModel: "gemini-4-neon" });

/** @returns {{enabled: boolean, transport: string, apiModel: string}} a fresh copy of the providers.gemini block */
const geminiVoice = () => ({ ...GEMINI_VOICE });

module.exports = { geminiVoice, GEMINI_VOICE };
