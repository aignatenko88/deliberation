#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const { parseArgs } = require("node:util");
const { currentReceipt } = require("../core/signing.js");
const { gitDiff } = require("../core/review-material.js");
const { check, InvalidCertification, ghApi, target, currentBase, verifySignature, registrations, chain, checkTarget } = require("./certification.js");

function verifyCerts({ repo, pr, head, baseSha, baseRef, mergeBase, cwd = process.cwd() }, gh = ghApi) {
  try {
    const pull = target(repo, pr, head);
    const base = currentBase(gh, pull);
    check(baseRef && base.sha === baseSha && base.ref === baseRef, "Pull request base changed");
    const { entries: before, indexed } = registrations(gh, pull);
    const { latest } = chain(gh, pull, before);
    check(latest, "No maintainer certification found");
    const { attestation, receipt, signature, hash } = latest;
    check(attestation.head === head, "Latest certification is for a different head");
    checkTarget(receipt, base);
    check(indexed && before.some(s => s.head === head && s.description === hash), "Latest certification is not registered");
    verifySignature(gh, repo, baseSha, attestation, signature);
    const { refs } = gitDiff(cwd, { target: baseSha, head });
    check(receipt.base === refs.base && (mergeBase === undefined || refs.base === mergeBase), "Receipt merge base mismatch");
    check(receipt.diffHash === refs.sha256, "Receipt diffHash mismatch");
    check(JSON.stringify(before) === JSON.stringify(registrations(gh, pull).entries), "Certification registrations changed during verification");
    check(currentReceipt(receipt) !== false, "Local session qualification expired");
    const current = currentBase(gh, pull);
    check(current.sha === baseSha && current.ref === baseRef, "Pull request base changed");
    return { ok: true, state: "success", description: `Verified certification ${attestation.seq} for ${head.slice(0, 7)}` };
  } catch (error) {
    if (error instanceof InvalidCertification) return { ok: false, state: "failure", description: error.message };
    return { ok: false, state: "error", description: "Could not verify certification. Check GitHub access, base signers and local Git history." };
  }
}

function main(args, env, gh = ghApi) {
  const names = ["repo", "pr", "head", "base-sha", "base-ref", "merge-base"];
  const options = Object.fromEntries(names.map(name => [name, { type: "string" }]));
  const { values } = parseArgs({ args, options });
  return verifyCerts({
    repo: values.repo ?? env.REPO, pr: Number(values.pr ?? env.PR), head: values.head ?? env.HEAD_SHA,
    baseSha: values["base-sha"] ?? env.BASE_SHA, baseRef: values["base-ref"] ?? env.BASE_REF,
    mergeBase: values["merge-base"] ?? env.MERGE_BASE,
  }, gh);
}

if (require.main === module) {
  let result;
  try {
    result = main(process.argv.slice(2), process.env);
  } catch {
    result = { ok: false, state: "error", description: "Invalid verifier arguments" };
  }
  fs.writeFileSync(1, JSON.stringify(result) + "\n");
  process.exitCode = result.ok ? 0 : 1;
}

module.exports = { verifyCerts, main };
