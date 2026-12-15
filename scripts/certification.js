"use strict";

const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const attest = require("../core/attest.js");
const { SIGNERS_PATH } = require("../core/signing.js");

const marker = /^consensus-cert: v1 seq=([1-9]\d*) head=([a-f0-9]{40})$/;
const maintainers = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const sha256 = text => createHash("sha256").update(text).digest("hex");
const encode = payload => Buffer.from(attest.canonical(payload)).toString("base64");

class InvalidCertification extends Error {}

function check(valid, message) {
  if (!valid) throw new InvalidCertification(message);
}

function ghApi(endpoint, body) {
  const args = ["api", endpoint];
  if (body) {
    args.push("-X", "POST");
    for (const [key, value] of Object.entries(body)) args.push("-f", key + "=" + value);
  }
  const result = execFileSync("gh", args, {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 30000,
  });
  return JSON.parse(result);
}

function list(gh, endpoint) {
  const items = [];
  for (let page = 1; ; page++) {
    const batch = gh(`${endpoint}?per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error("Expected a GitHub list");
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

function target(repo, pr, head) {
  check(typeof repo === "string" && /^[\w-]+\/[\w.-]+$/.test(repo) && !/\/\.{1,2}$/.test(repo), "Expected owner/name");
  check(Number.isSafeInteger(pr) && pr > 0, "Invalid pull request number");
  check(typeof head === "string" && /^[a-f0-9]{40}$/.test(head), "Invalid head SHA");
  return { repo, pr, head };
}

function currentBase(gh, { repo, pr, head }) {
  const pull = gh(`repos/${repo}/pulls/${pr}`);
  check(pull.head.sha === head, "Pull request head does not match the reviewed head");
  check(/^[a-f0-9]{40}$/.test(pull.base.sha), "Invalid base SHA");
  check(typeof pull.base.ref === "string" && pull.base.ref.length, "Invalid base ref");
  return { sha: pull.base.sha, ref: pull.base.ref };
}

function checkTarget(receipt, base) {
  check(receipt.targetRef === base.ref, "Receipt target ref mismatch");
}

function verifySignature(gh, repo, baseSha, payload, signature) {
  const file = gh(`repos/${repo}/contents/${SIGNERS_PATH}?ref=${baseSha}`);
  check(file.encoding === "base64" && typeof file.content === "string", "Missing base signer list");
  const allowedSignersText = Buffer.from(file.content, "base64").toString("utf8");
  const entries = attest.parseAllowedSigners(allowedSignersText);
  for (const { principal } of entries) {
    const result = attest.verify({ payload, signature, allowedSignersText, principal });
    if (result.ok && result.keyFingerprint) return principal;
  }
  throw new InvalidCertification("Attestation signature does not verify against base signers");
}

function checkReceipt(receipt, { repo, head }) {
  check(receipt?.kind === "receipt" && receipt.repo === repo && receipt.head === head, "Receipt repository or head mismatch");
  check(receipt.outcome === "converged" && receipt.signedOff === true && Array.isArray(receipt.missing) && !receipt.missing.length, "Receipt is not signed off");
  return attest.digest(receipt);
}

function commentBody(receipt, attestation, signature) {
  return [
    `consensus-cert: v1 seq=${attestation.seq} head=${attestation.head}`,
    "receipt: " + encode(receipt),
    "attestation: " + encode(attestation),
    "signature:",
    signature.trimEnd(),
  ].join("\n");
}

function decode(line, kind) {
  const prefix = kind + ": ";
  try {
    const data = line.slice(prefix.length);
    const payload = JSON.parse(Buffer.from(data, "base64").toString("utf8"));
    if (line.startsWith(prefix) && payload.kind === kind && encode(payload) === data) return payload;
  } catch {
    throw new InvalidCertification("Invalid " + kind);
  }
  throw new InvalidCertification("Expected canonical " + kind);
}

const summary = pr => `consensus-cert-pr-${pr}`;

function registrations(gh, { repo, pr, head }) {
  // Submitted reviews retain their commit_id across force pushes and comment deletions.
  const heads = new Set(list(gh, `repos/${repo}/pulls/${pr}/reviews`)
    .filter(r => r.state !== "PENDING").map(r => r.commit_id));
  const indexed = heads.has(head);
  heads.add(head);
  const prefix = summary(pr) + "-";
  const entries = [];
  for (const sha of heads) {
    check(/^[a-f0-9]{40}$/.test(sha), "Invalid review commit");
    for (const { context, description, id, state } of list(gh, `repos/${repo}/commits/${sha}/statuses`)) {
      if (!context.startsWith(prefix)) continue;
      const seq = context.slice(prefix.length);
      if (/^[1-9]\d*$/.test(seq)) entries.push({ head: sha, seq, description, id, state });
    }
  }
  return { indexed, entries: entries.sort((a, b) => a.id - b.id) };
}

function chain(gh, { repo, pr }, registered, retry) {
  const comments = [];
  for (const { body, author_association } of list(gh, `repos/${repo}/issues/${pr}/comments`)) {
    if (!maintainers.has(author_association)) continue;
    const match = marker.exec(body.split(/\r?\n/, 1)[0]);
    if (match) comments.push({ body, hash: sha256(body), seq: Number(match[1]), head: match[2] });
  }
  const visible = new Map(comments.map(c => [c.hash, c]));
  for (const { seq, description, head } of registered) {
    const comment = visible.get(description);
    if (!comment && retry?.description === description && retry.head === head && String(retry.seq) === seq) continue;
    check(comment?.head === head && String(comment.seq) === seq, `certification ${seq} registered but missing or changed`);
  }
  let latest, prev = "", next = 1;
  for (const { body, seq, head, hash } of comments.sort((a, b) => a.seq - b.seq)) {
    check(seq === next, "Certification sequence gap or duplicate at " + next);
    const [, receiptLine, attestationLine, label, ...armor] = body.split(/\r?\n/);
    const signature = armor.join("\n");
    check(label === "signature:" && /^-----BEGIN SSH SIGNATURE-----\n[A-Za-z0-9+/=\n]+\n-----END SSH SIGNATURE-----\n?$/.test(signature),
      "Invalid certification format");
    const receipt = decode(receiptLine, "receipt");
    const attestation = decode(attestationLine, "attestation");
    check(attestation.seq === seq && attestation.head === head, "Certification marker mismatch");
    check(attestation.repo === repo && attestation.pr === pr, "Attestation repository or PR mismatch");
    check(attestation.prev === prev, "Wrong prev for certification " + seq);
    check(attestation.receiptDigest === checkReceipt(receipt, { repo, head }), "Receipt digest mismatch");
    latest = { receipt, attestation, signature, hash };
    prev = attest.digest(attestation);
    next++;
  }
  return { latest, next, prev };
}

module.exports = { InvalidCertification, check, ghApi, target, currentBase, verifySignature, checkReceipt,
  sha256, commentBody, registrations, chain, checkTarget, summary };
