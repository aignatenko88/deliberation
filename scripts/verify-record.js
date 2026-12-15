#!/usr/bin/env node
"use strict";

const { readFileSync } = require("node:fs");
const { signatureVerifier } = require("../core/signing.js");
const { repeatsKey } = require("../core/review-schema.js");
const { verifyRecord } = require("../core/verify-record.js");

const [file, flag, arg] = process.argv.slice(2);
const signers = flag === "--signers" ? arg : flag;
if (!file || !signers) {
  console.error("Usage: node scripts/verify-record.js <record.json> --signers <allowed_signers>");
  process.exitCode = 2;
} else {
  try {
    const text = readFileSync(file, "utf8");
    const record = JSON.parse(text);
    if (repeatsKey(text)) throw new Error("Duplicate record key");
    const result = verifyRecord(record, { verifySignature: signatureVerifier(readFileSync(signers, "utf8")) });
    console.log(JSON.stringify(result));
    process.exitCode = result.signedOff ? 0 : 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
