"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { makeRegistry } = require("../../core/registry.js");
const { selectFresh, DEFAULT_EXPERT } = require("../../core/signoff.js");
const { parseAllowedSigners, probeKey } = require("../../core/attest.js");
const signing = require("../../core/signing.js");
const checks = require("../../core/checks.js");

/** @typedef {import("./doctor.js").Finding} Finding */
/** @typedef {import("../../core/types.js").Provider} Provider */
/** @typedef {Awaited<ReturnType<typeof import("./index.js").probeHealth>>} Health */

/** @param {string} cwd @param {any} cc @returns {Finding[]} */
function policyLines(cwd, cc) {
  const result = signing.defaultBranch(cwd, cc.policyRemote);
  const { policy } = result;
  if (!policy) {
    const fix = result.remotes ? 'Choose a trusted remote and set "policyRemote": ' + JSON.stringify(result.remotes[0]) + ' under "consensus".'
      : result.detail.split(". Run ")[1] || "Open the project checkout and configure its trusted Git remote.";
    return [
      { check: "policy", status: "fail", message: result.error + ": " + result.detail, fix },
      { check: "signers", status: "warn", message: "No policy commit is available to check allowed signers.", fix },
      { check: "checks", status: "warn", message: "No policy commit is available to check repository commands.", fix },
    ];
  }
  /** @type {Finding[]} */
  const lines = [{ check: "policy", status: "ok", message: `Using ${policy.remote} at ${policy.ref} (${policy.commit}).` }];
  try {
    const pin = cc.signersFallback ? signing.pinSigners(cwd, policy, cc.signersFallback) : {};
    if (pin.error) throw new Error(pin.detail);
    const source = pin.signersPolicy || policy;
    const count = new Set(parseAllowedSigners(signing.signerList(pin.signersRoot || cwd, source)).map(e => e.key)).size;
    const where = pin.signersPolicy ? "consensus.signersFallback " + source.ref : "policy " + source.ref;
    lines.push(count
      ? { check: "signers", status: "ok", message: `Allowed signers at ${where} (${source.commit}) include ${count} ${count === 1 ? "key" : "keys"}.` }
      : { check: "signers", status: "warn", message: `Allowed signers at ${where} — none: sign-off will stay advisory.`, fix: "Enroll a public key in " + signing.SIGNERS_PATH + " on the trusted default branch." });
  } catch (e) {
    lines.push({ check: "signers", status: "fail", message: String(e), fix: "Correct allowed_signers or consensus.signersFallback and run doctor again." });
  }
  try {
    const file = checks.load(cwd, policy);
    lines.push({ check: "checks", status: "ok", message: file?.size ? "Repository checks at " + policy.ref + " include " + [...file.keys()].join(", ") + "."
      : "No repository checks are defined at " + policy.ref + ", so use manual checks only." });
  } catch (e) {
    lines.push({ check: "checks", status: "fail", message: "Invalid checks file at " + policy.ref + " (" + String(e) + ").", fix: "Correct .github/consensus/checks.json on the trusted default branch." });
  }
  return lines;
}

/** @param {string} key @param {string} home @param {NodeJS.ProcessEnv} env @returns {Finding} */
function keyLine(key, home, env) {
  const check = "signing-key";
  const file = key.startsWith("~/") ? path.join(home, key.slice(2)) : path.resolve(key);
  const fix = "Set consensus.signingKey to a dedicated hardware key or passphrase-protected Ed25519 key outside ~/.ssh.";
  try {
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return { check, status: "fail", message: "No signing key file at " + file + ".", fix };
    const ssh = path.join(home, ".ssh");
    const under = (/** @type {string} */ dir, /** @type {string} */ name) => name.startsWith(dir + path.sep);
    if (under(ssh, file) || fs.existsSync(ssh) && under(fs.realpathSync(ssh), fs.realpathSync(file))) {
      return { check, status: "warn", message: "The signing key is under ~/.ssh at " + file + ".", fix };
    }
    const { hardware, fingerprint } = probeKey(file);
    if (env.SSH_AUTH_SOCK && fingerprint) {
      const keys = spawnSync("ssh-add", ["-l"], { env: { ...env, SSH_ASKPASS_REQUIRE: "never" }, timeout: 2000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      if (keys.status === 0 && keys.stdout.split("\n").some(row => row.split(/\s+/)[1] === fingerprint)) {
        return { check, status: "warn", message: "The SSH agent lists the signing key at " + file + ".", fix: "Remove this key from the agent with ssh-add -d " + signing.quote(file) + "." };
      }
    }
    return { check, status: "ok", message: file + (hardware ? " is a hardware key." : " is passphrase-protected.") };
  } catch (e) {
    return { check, status: "fail", message: file + " failed the signing key check (" + String(e) + ").", fix };
  }
}

/** @param {any} config @param {Provider[]} providers @param {Health|undefined} health @param {Finding[]} findings @returns {Finding[]} */
function reviewers(config, providers, health, findings) {
  const check = "reviewers";
  try {
    if (!health) throw new Error("Provider probes failed");
    const { providers: main, unavailable } = makeRegistry(providers).selectForConsensus({ config, expert: DEFAULT_EXPERT, unhealthy: health.unhealthy, signoff: true });
    const names = main.map(p => p.name);
    const { freshVoice } = selectFresh(names, main.filter(p => p.structuredReplies).map(p => p.name), config.consensus?.freshVoice);
    /** @type {Finding[]} */
    const lines = main.map(({ name, structuredReplies }) => {
      const base = name.split(":")[0];
      const info = findings.find(f => f.check === "provider:" + base);
      const login = health.needsLogin.has(base);
      const role = name === freshVoice ? "Main and fresh reviewer " : "Main reviewer ";
      const detail = info?.message || (login ? "login needed" : "provider available");
      if (structuredReplies === false) return { check, status: "warn", message: role + name + " lacks structured replies (" + detail + ").",
        fix: "Use a reviewer that can return valid JSON for sign-off." };
      return { check, status: login ? "warn" : "ok", message: role + name + " — " + detail + ".",
        ...(login ? { fix: info?.fix || "Log in to " + base + " and restart the server." } : {}) };
    });
    for (const p of unavailable) lines.push({ check, status: "warn", message: p.name + " cannot join the panel (" + p.reason + ").",
      fix: findings.find(f => f.check === "provider:" + p.name.split(":")[0])?.fix || "Check the provider credentials." });
    if (!freshVoice) lines.push({ check, status: "fail", message: (names.length ? "No fresh reviewer is available" : "No main or fresh reviewer is available") + (config.consensus?.freshVoice ? " for " + config.consensus.freshVoice : "") + ".", fix: "Enable a reviewer with structured replies and check consensus.freshVoice." });
    return lines;
  } catch {
    return [{ check, status: "fail", message: "Doctor could not select reviewers.", fix: "Correct the provider settings and rerun doctor." }];
  }
}

/** @param {string} cwd @param {any} config @param {string} home @param {NodeJS.ProcessEnv} env @param {Provider[]} providers @param {Health|undefined} health @param {Finding[]} findings */
function preflight(cwd, config, home, env, providers, health, findings) {
  const cc = config.consensus || {};
  return [...policyLines(cwd, cc), keyLine(cc.signingKey || signing.DEFAULT_KEY, home, env), ...reviewers(config, providers, health, findings)];
}

module.exports = { preflight };
