"use strict";
// Which tools the MCP servers list and answer.
//   "all"       - every tool (the code default).
//   "consensus" - the consensus loop and its helpers only; the bridges list nothing.
// The config key `surface` wins over the DELIBERATION_SURFACE env var, so a host manifest
// can set a default that one config line overrides.

const fs = require("fs");
const path = require("path");
const { resolveConfigPath } = require("./paths.js");

const SURFACES = ["all", "consensus"];
const ENV_KEY = "DELIBERATION_SURFACE";
const CONSENSUS_TOOLS = new Set([
  "consensus",
  "consensus-step",
  "codex-login",
  "panel",
  "analyze",
  "doctor",
  "ping-models",
  "session-get",
  "session-revisit",
  "session-annotate",
]);

/**
 * @param {any} value
 * @returns {value is "all"|"consensus"}
 */
function isSurface(value) {
  return SURFACES.includes(value);
}

/**
 * @param {any} config  resolved or raw config (only `surface` is read)
 * @param {Record<string, string|undefined>} [env]
 * @returns {"all"|"consensus"}
 */
function resolveSurface(config, env = process.env) {
  const fromConfig = config && config.surface;
  if (isSurface(fromConfig)) return fromConfig;
  const fromEnv = env && env[ENV_KEY];
  return isSurface(fromEnv) ? fromEnv : "all";
}

/**
 * For processes that hold no parsed config (the provider bridges, shell scripts): read
 * the key straight from the config file. A missing or broken file leaves the env to decide.
 * @param {Record<string, string|undefined>} [env]
 * @returns {"all"|"consensus"}
 */
function readSurface(env = process.env) {
  let config = null;
  try {
    config = JSON.parse(fs.readFileSync(resolveConfigPath({ env }), "utf8"));
  } catch {
    config = null;
  }
  return resolveSurface(config, env);
}

/**
 * For the setup scripts, which run outside the MCP servers: the Claude Code manifest's env
 * default stands in for an unset DELIBERATION_SURFACE.
 * @param {string} pluginRoot
 * @param {Record<string, string|undefined>} [env]
 * @returns {"all"|"consensus"}
 */
function pluginSurface(pluginRoot, env = process.env) {
  if (isSurface(env[ENV_KEY])) return readSurface(env);
  let fromManifest;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, ".claude-plugin", "plugin.json"), "utf8"));
    fromManifest = manifest.mcpServers.deliberation.env[ENV_KEY];
  } catch {
    fromManifest = undefined;
  }
  return readSurface({ ...env, [ENV_KEY]: fromManifest });
}

/**
 * @param {string} name
 * @param {"all"|"consensus"} surface
 * @returns {boolean}
 */
function isToolVisible(name, surface) {
  return surface !== "consensus" || CONSENSUS_TOOLS.has(name);
}

/**
 * @param {string} name
 * @returns {string}
 */
function hiddenToolMessage(name) {
  return `tool '${name}' is turned off: this install lists the consensus tools only. Set "surface": "all" in the Deliberation config.json and restart the MCP servers to bring it back.`;
}

module.exports = { SURFACES, ENV_KEY, CONSENSUS_TOOLS, isSurface, resolveSurface, readSurface, pluginSurface, isToolVisible, hiddenToolMessage };

// `node core/surface.js [plugin-root]` prints the surface, for the shell scripts.
if (require.main === module) {
  const pluginRoot = process.argv[2];
  process.stdout.write(`${pluginRoot ? pluginSurface(pluginRoot) : readSurface()}\n`);
}
