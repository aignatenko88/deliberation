#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const { digest, sign, verify, verifySignersChange } = require("../core/attest.js");

const commands = {
  sign: ["kind", "payload", "key"],
  verify: ["payload", "sig", "signers", "principal"],
  digest: ["payload"],
  "verify-signers-change": ["base", "new", "sig", "principal"],
};

function parse(command, args) {
  if (!Object.hasOwn(commands, command)) throw new Error("Expected a command");
  const required = commands[command];
  const options = Object.create(null);
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i], name = flag.slice(2), value = args[i + 1];
    if (!flag.startsWith("--") || !(required.includes(name) || (command === "sign" && name === "out"))) {
      throw new Error("Unknown argument " + flag);
    }
    if (name in options || !value?.trim() || value.startsWith("--")) throw new Error("Expected one value for " + flag);
    options[name] = value;
  }
  for (const name of required) if (!(name in options)) throw new Error("Missing --" + name);
  return options;
}

function read(file) {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file));
}

function readBase(file) {
  try {
    return read(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function main(command, ...args) {
  const options = parse(command, args);
  const payload = options.payload && JSON.parse(read(options.payload));
  if (command === "digest") {
    fs.writeFileSync(1, digest(payload) + "\n");
    return 0;
  }
  if (command === "sign") {
    if (payload?.kind !== options.kind) throw new Error("--kind must match the payload kind");
    const signature = sign({ payload, keyPath: options.key });
    fs.writeFileSync(options.out ?? 1, signature);
    return 0;
  }
  const signature = read(options.sig), principal = options.principal;
  const result = command === "verify"
    ? verify({ payload, signature, principal, allowedSignersText: read(options.signers) })
    : verifySignersChange({ baseSignersText: readBase(options.base), newSignersText: read(options.new), signature, principal });
  fs.writeFileSync(1, JSON.stringify(result) + "\n");
  return result.ok ? 0 : 1;
}

try {
  process.exitCode = main(...process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  console.error("Usage: node scripts/attest.js <sign|verify|digest|verify-signers-change> [options]");
  process.exitCode = 2;
}
