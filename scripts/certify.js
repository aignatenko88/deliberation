#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { parseArgs } = require("node:util");
const attest = require("../core/attest.js");
const { quote, currentReceipt } = require("../core/signing.js");
const { check, ghApi, target, currentBase, verifySignature, checkReceipt, sha256, commentBody, registrations, chain, summary, checkTarget } = require("./certification.js");

const help = `node scripts/certify.js prepare --receipt receipt.json --pr N [--repo owner/name]
node scripts/certify.js publish --receipt receipt.json --attestation attestation.json --sig attestation.sig --pr N

The host agent may prepare. Only the maintainer signs and runs publish in their own terminal.
Prepare writes attestation.json beside the receipt and prints the signing command.`;

function checkQualification(receipt) {
  check(currentReceipt(receipt), "Receipt mismatched or session qualification expired");
}

function proposal({ receipt, pr, repo = receipt.repo }, gh, retry) {
  const pull = target(repo, pr, receipt.head);
  const receiptDigest = checkReceipt(receipt, pull);
  checkQualification(receipt);
  const base = currentBase(gh, pull);
  checkTarget(receipt, base);
  const { entries, indexed } = registrations(gh, pull);
  const { next, prev } = chain(gh, pull, entries, retry);
  const attestation = { kind: "attestation", version: 1, ...pull, receiptDigest, seq: next, prev };
  return { attestation, base, entries, indexed };
}

function prepare(options, gh = ghApi) {
  return proposal(options, gh).attestation;
}

function publish({ receipt, attestation, signature, pr }, gh = ghApi) {
  const body = commentBody(receipt, attestation, signature);
  const description = sha256(body);
  const { seq, repo, head } = attestation;
  const { attestation: expected, base, entries, indexed } = proposal({ receipt, pr }, gh, { seq, head, description });
  check(attest.digest(attestation) === attest.digest(expected), "Stale or mismatched attestation");
  const principal = verifySignature(gh, repo, base.sha, attestation, signature);
  const status = `repos/${repo}/statuses/${head}`;
  const existing = entries.filter(s => s.seq === String(seq));
  check(existing.every(s => s.head === head && s.description === description), "Conflicting certification registration");
  check(JSON.stringify(entries) === JSON.stringify(registrations(gh, attestation).entries), "Certification registrations changed during publication");
  const current = currentBase(gh, attestation);
  check(current.sha === base.sha && current.ref === base.ref, "Pull request base changed");
  checkQualification(receipt);
  const context = summary(pr);
  if (!indexed) gh(`repos/${repo}/pulls/${pr}/reviews`, { event: "COMMENT", commit_id: head, body: `Tracking certifications for ${head}` });
  if (!existing.length) gh(status, { context: context + "-" + seq, state: "success", description });
  gh(status, { context, state: "pending", description: `certification ${seq} registered, verifying` });
  checkTarget(receipt, currentBase(gh, attestation));
  checkQualification(receipt);
  gh(`repos/${repo}/issues/${pr}/comments`, { body });
  return `Verified ${principal}, registered ${context}-${seq}, set ${context} pending and posted to ${repo}#${pr} for ${head}`;
}

function main([command, ...args], gh = ghApi) {
  if (command === "--help" || !command) return help;
  const names = ["receipt", "pr"];
  if (command === "publish") names.push("attestation", "sig");
  else if (command !== "prepare") throw new Error(help);
  const options = Object.fromEntries(names.map(name => [name, { type: "string" }]));
  if (command === "prepare") options.repo = { type: "string" };
  const { values } = parseArgs({ args, options });
  for (const name of names) if (!values[name]) throw new Error("Missing --" + name);
  const receipt = JSON.parse(fs.readFileSync(values.receipt, "utf8"));
  const pr = Number(values.pr);
  if (command === "publish") {
    const attestation = JSON.parse(fs.readFileSync(values.attestation, "utf8"));
    const signature = fs.readFileSync(values.sig, "utf8");
    return publish({ receipt, pr, attestation, signature }, gh);
  }
  const payload = prepare({ receipt, pr, repo: values.repo }, gh);
  const dir = path.dirname(values.receipt);
  const file = path.join(dir, "attestation.json");
  const sig = path.join(dir, "attestation.sig");
  const sign = `node scripts/attest.js sign --kind attestation --payload ${quote(file)} --key "$HOME/.deliberation-signing/deliberation_sk" --out ${quote(sig)}`;
  fs.writeFileSync(file, attest.canonical(payload), { mode: 0o600, flag: "wx" });
  return "Inspect the receipt and " + file + ". Maintainer, sign in your own terminal:\n" + sign;
}

if (require.main === module) {
  try {
    fs.writeFileSync(1, main(process.argv.slice(2)) + "\n");
  } catch (error) {
    fs.writeFileSync(2, error.message + "\n");
    process.exitCode = 1;
  }
}

module.exports = { prepare, publish, main };
