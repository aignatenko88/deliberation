#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const { digest, sign, verify, verifySignersChange } = require("../core/attest.js");

const commands = {
  watch: [],
  sign: ["kind", "payload", "key"],
  verify: ["payload", "sig", "signers", "principal"],
  digest: ["payload"],
  "verify-signers-change": ["base", "new", "sig", "principal"],
};

function parse(command, args) {
  if (!Object.hasOwn(commands, command)) throw new Error("Expected a command");
  const required = commands[command];
  const options = Object.create(null);
  const allowed = command === "watch" ? ["dir", "key", "askpass"] : command === "sign" ? [...required, "out"] : required;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i], name = flag.slice(2);
    if (command === "watch" && flag === "--popup" && !options.popup) {
      options.popup = true;
      continue;
    }
    if (!flag.startsWith("--") || !allowed.includes(name)) throw new Error("Unknown argument " + flag);
    const value = args[++i];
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
  if (command === "watch") {
    require("./attest-watch.js").watch(options);
    return 0;
  }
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
  console.error("Usage: node scripts/attest.js <watch|sign|verify|digest|verify-signers-change> [options]");
  process.exitCode = 2;
}
