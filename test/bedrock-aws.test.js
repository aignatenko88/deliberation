// test/bedrock-aws.test.js - GPT models on Amazon Bedrock without the Codex CLI: requests signed
// with AWS credentials, the Bedrock GPT panel init writes, and ask-gpt answering through it.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { signRequest, makeAwsCredentials, makeAwsSigner, awsRegion, regionOfUrl, validRegion, validProfile } = require("../core/aws-auth.js");
const { bedrockPanel, bedrockGptRecord, isOpenAiModel, MAX_TOKENS } = require("../core/bedrock-panel.js");
const { codexPanel } = require("../core/codex-panel.js");
const { makeOpenAICompatibleProvider } = require("../core/providers/openai-compatible.js");
const { validateConfig, makeConfigReader } = require("../server/openrouter/config.js");
const bridge = require("../server/openrouter/index.js");
const { buildServer, probeHealth, bedrockBridge, makeRuntime } = require("../server/mcp/index.js");
const { runInit, planConfig, parseArgs, detectBedrock } = require("../server/mcp/init.js");
const { runDoctor } = require("../server/mcp/doctor.js");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "bedrock-aws-"));
const KEYS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
const ENV_KEYS = { AWS_ACCESS_KEY_ID: KEYS.accessKeyId, AWS_SECRET_ACCESS_KEY: KEYS.secretAccessKey };
const SUITE_NOW = new Date("2015-08-30T12:36:00Z");
const signatureOf = (/** @type {Record<string,string>} */ h) => /** @type {RegExpExecArray} */ (/Signature=(\w+)/.exec(h.authorization))[1];

/** A chat/completions endpoint that records every request. */
async function mock(reply = "**Verdict**: APPROVE\nFine.") {
  /** @type {{headers: any, body: any, raw: string, url: string}[]} */ const seen = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      seen.push({ headers: req.headers, body: JSON.parse(raw), raw, url: String(req.url) });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: reply } }], usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
  return { server, seen, base: `http://127.0.0.1:${/** @type {any} */ (server.address()).port}/openai/v1` };
}

/** The Bedrock provider as the composition root builds it, over `base`. */
function bedrockOver(/** @type {string} */ base, /** @type {any} */ auth) {
  return makeOpenAICompatibleProvider({
    name: "bedrock", apiBase: base, apiKeyEnv: "BA_TEST_KEY_NEVER_SET", reasoningParam: "reasoning_effort",
    resolveModel: (r) => r.model || "", bridge: bedrockBridge(bridge), ...(auth ? { auth } : {}),
  });
}
const envSigner = (region = "us-west-2") => makeAwsSigner({ region, credentials: makeAwsCredentials({ env: ENV_KEYS }) });
const fakeVoice = (/** @type {string} */ name, /** @type {any} */ health = { ok: true }) => {
  /** @type {any[]} */ const calls = [];
  return { name, calls, capabilities: {}, health: async () => health, ask: async (/** @type {any} */ req) => { calls.push(req); return { provider: name, model: "m", text: "**Verdict**: APPROVE\nFine.", isError: false, ms: 1 }; } };
};
const callTool = async (/** @type {any} */ srv, /** @type {string} */ name, /** @type {any} */ args) =>
  JSON.parse((await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).result.content[0].text);

test("BA1: signRequest reproduces the signatures of the AWS Signature Version 4 test suite", () => {
  const sign = (/** @type {any} */ o) => signatureOf(signRequest({ service: "service", region: "us-east-1", credentials: KEYS, now: SUITE_NOW, ...o }));
  assert.equal(sign({ method: "GET", url: "https://example.amazonaws.com/" }), "5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
  assert.equal(sign({ method: "POST", url: "https://example.amazonaws.com/" }), "5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b");
  assert.equal(sign({ method: "GET", url: "https://example.amazonaws.com/?Param2=value2&Param1=value1" }), "b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500");
  assert.equal(sign({ method: "POST", url: "https://example.amazonaws.com/", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "Param1=value1" }),
    "ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a");
});

test("BA2: a session token is sent and signed, the scope names the service and Region, and host is not returned", () => {
  const h = signRequest({
    method: "POST", url: "https://bedrock-runtime.us-east-2.amazonaws.com/openai/v1/chat/completions", body: '{"model":"global.openai.gpt-6.2-sol"}',
    service: "bedrock", region: "us-east-2", credentials: { ...KEYS, sessionToken: "SESSIONTOKENEXAMPLE/abc+def==" }, now: SUITE_NOW,
  });
  assert.deepEqual(h, {
    "x-amz-date": "20150830T123600Z",
    "x-amz-security-token": "SESSIONTOKENEXAMPLE/abc+def==",
    authorization: "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-2/bedrock/aws4_request, SignedHeaders=host;x-amz-date;x-amz-security-token, Signature=73e93c978e471cda1ebbf8a1394b139c814b8a214daafe33a9703921054844af",
  });
  // A ":" in the path is percent-encoded in the canonical request, as AWS computes it.
  assert.equal(signatureOf(signRequest({ method: "GET", url: "https://example.amazonaws.com/foundation-models/openai.gpt-oss-120b-1:0", service: "service", region: "us-east-1", credentials: KEYS, now: SUITE_NOW })),
    "f49f4df6e4a00f1b65f25faa6b38e8a15d7753902f87f4b4ffd76b22b6f81a4e");
});

test("BA3: Region and profile values are shape-checked before they reach a host name or argv", () => {
  assert.equal(validRegion("eu-west-1"), "eu-west-1");
  assert.equal(validRegion("us-gov-west-1"), "us-gov-west-1");
  for (const bad of ["", "evil.example/x#", "us-east-1.attacker.net", "US-EAST-1", undefined, 5]) assert.equal(validRegion(bad), undefined, String(bad));
  assert.equal(validProfile("work-sso_1"), "work-sso_1");
  for (const bad of ["", "--endpoint-url", "a b", "x;y", undefined]) assert.equal(validProfile(bad), undefined, String(bad));
  assert.equal(awsRegion("eu-west-1", { AWS_REGION: "us-west-2" }), "eu-west-1");
  assert.equal(awsRegion("not a region", { AWS_REGION: "us-west-2", AWS_DEFAULT_REGION: "eu-north-1" }), "us-west-2");
  assert.equal(awsRegion(undefined, { AWS_REGION: "x.evil", AWS_DEFAULT_REGION: "eu-north-1" }), "eu-north-1");
  assert.equal(awsRegion(undefined, {}), "us-east-1");
  assert.equal(regionOfUrl("https://bedrock-runtime.ap-southeast-2.amazonaws.com/openai/v1"), "ap-southeast-2");
  assert.equal(regionOfUrl("https://bedrock-mantle.us-east-1.api.aws/openai/v1"), "us-east-1");
  assert.equal(regionOfUrl("http://127.0.0.1:8080/openai/v1"), undefined);
  assert.equal(regionOfUrl("not a url"), undefined);
});

test("BA4: the environment's access key is used as is, and a named profile goes to the AWS CLI instead", async () => {
  /** @type {string[][]} */ const runs = [];
  const run = async (/** @type {string[]} */ args) => { runs.push(args); return { code: 0, stdout: JSON.stringify({ Version: 1, AccessKeyId: "FROMCLI", SecretAccessKey: "s" }), stderr: "" }; };
  const env = { ...ENV_KEYS, AWS_SESSION_TOKEN: "tok" };
  const plain = makeAwsCredentials({ env, run });
  assert.deepEqual(await plain.get(), { ...KEYS, sessionToken: "tok" });
  assert.deepEqual(runs, [], "no CLI run while the environment holds a key");
  assert.equal(plain.source(), "environment");
  assert.deepEqual(plain.available(), { ok: true });
  const named = makeAwsCredentials({ env, run, profile: "work" });
  assert.equal((await named.get()).accessKeyId, "FROMCLI");
  assert.deepEqual(runs, [["configure", "export-credentials", "--format", "process", "--profile", "work"]]);
  assert.equal(named.source(), "AWS CLI profile work");
});

test("BA5: CLI credentials are cached until five minutes before they expire, and one run serves parallel calls", async () => {
  let clock = Date.parse("2026-01-01T00:00:00Z");
  let n = 0;
  const run = async () => {
    n += 1;
    await new Promise((r) => setTimeout(r, 5));
    return { code: 0, stdout: JSON.stringify({ AccessKeyId: `K${n}`, SecretAccessKey: "s", SessionToken: "t", Expiration: new Date(clock + 60 * 60 * 1000).toISOString() }), stderr: "" };
  };
  const creds = makeAwsCredentials({ env: {}, run, now: () => clock });
  const [a, b] = await Promise.all([creds.get(), creds.get()]);
  assert.equal(a.accessKeyId, "K1");
  assert.equal(b.accessKeyId, "K1");
  assert.equal(n, 1);
  clock += 54 * 60 * 1000;
  assert.equal((await creds.get()).accessKeyId, "K1");
  clock += 2 * 60 * 1000;
  assert.deepEqual(await creds.get(), { accessKeyId: "K2", secretAccessKey: "s", sessionToken: "t" });
  assert.equal(n, 2);
});

test("BA6: a CLI that cannot produce credentials fails as an auth error carrying the CLI's own reason", async () => {
  const failing = makeAwsCredentials({ env: {}, profile: "sso", run: async () => ({ code: 255, stdout: "", stderr: "\nError loading SSO Token: Token for sso does not exist\n" }) });
  await assert.rejects(failing.get(), (/** @type {any} */ e) => e.code === "missing-auth" && /profile sso\): Error loading SSO Token/.test(e.message));
  const missing = makeAwsCredentials({ env: {}, run: async () => ({ code: null, stdout: "", stderr: "", error: "the AWS CLI (aws) is not on PATH" }) });
  await assert.rejects(missing.get(), (/** @type {any} */ e) => e.code === "missing-auth" && /not on PATH/.test(e.message));
  const garbage = makeAwsCredentials({ env: {}, run: async () => ({ code: 0, stdout: "not json", stderr: "" }) });
  await assert.rejects(garbage.get(), (/** @type {any} */ e) => e.code === "missing-auth" && /returned no access key/.test(e.message));
  assert.deepEqual(makeAwsCredentials({ env: { PATH: "/nonexistent-dir" } }).available(), { ok: false, reason: "no AWS credentials: AWS_ACCESS_KEY_ID is unset and the AWS CLI (aws) is not on PATH" });
  assert.equal(makeAwsCredentials({ env: { PATH: "/nonexistent-dir" }, profile: "p" }).available().reason, "the AWS CLI (aws) is not on PATH");
});

test("BA7: the real spawn path reads credentials and the profile's Region from an `aws` on PATH", { skip: process.platform === "win32" }, async () => {
  const dir = tmp();
  const log = path.join(dir, "args.log");
  fs.writeFileSync(path.join(dir, "aws"), [
    "#!/bin/sh",
    `echo "$@" >> "${log}"`,
    'if [ "$2" = "get" ]; then echo eu-west-1; exit 0; fi',
    'echo \'{"Version":1,"AccessKeyId":"AKIAFAKECLI","SecretAccessKey":"fake-secret","SessionToken":"fake-token","Expiration":"2099-01-01T00:00:00Z"}\'',
  ].join("\n"), { mode: 0o755 });
  const creds = makeAwsCredentials({ env: { PATH: `${dir}${path.delimiter}/usr/bin${path.delimiter}/bin` }, profile: "work" });
  assert.deepEqual(creds.available(), { ok: true });
  assert.deepEqual(await creds.get(), { accessKeyId: "AKIAFAKECLI", secretAccessKey: "fake-secret", sessionToken: "fake-token" });
  assert.equal(await creds.region(), "eu-west-1");
  assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n"), ["configure export-credentials --format process --profile work", "configure get region --profile work"]);
});

test("BA8: with auth, the Bedrock provider signs the exact body it sends and sends no Bearer key", async () => {
  const { server, seen, base } = await mock("signed and answered");
  try {
    const signer = makeAwsSigner({ region: "us-west-2", credentials: makeAwsCredentials({ env: { ...ENV_KEYS, AWS_SESSION_TOKEN: "session-token" } }) });
    const provider = bedrockOver(base, signer);
    assert.deepEqual(await provider.health(), { ok: true });
    const res = await provider.ask({ prompt: "héllo", model: "global.openai.gpt-6.3-astra", reasoningEffort: "high", maxTokens: 4096 });
    assert.equal(res.isError, false, res.message);
    assert.equal(res.text, "signed and answered");
    const [{ headers, raw, body, url }] = seen;
    assert.equal(url, "/openai/v1/chat/completions");
    assert.equal(body.model, "global.openai.gpt-6.3-astra");
    assert.equal(body.reasoning_effort, "high");
    assert.equal(body.max_completion_tokens, 4096);
    assert.equal(headers["x-amz-security-token"], "session-token");
    assert.match(headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-west-2\/bedrock\/aws4_request, SignedHeaders=host;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/);
    // Recomputed from what arrived on the wire: the signature covers the received host and body.
    const d = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(headers["x-amz-date"]);
    assert.ok(d);
    const again = signRequest({
      method: "POST", url: `http://${headers.host}${url}`, body: raw, service: "bedrock", region: "us-west-2",
      credentials: { ...KEYS, sessionToken: "session-token" }, now: new Date(`${d[1]}-${d[2]}-${d[3]}T${d[4]}:${d[5]}:${d[6]}Z`),
    });
    assert.equal(headers.authorization, again.authorization);
  } finally {
    server.close();
  }
});

test("BA9: missing AWS credentials make the voice unhealthy, and a call that still happens fails as auth without a request", async () => {
  const { server, seen, base } = await mock();
  try {
    const credentials = makeAwsCredentials({ env: { PATH: "/nonexistent-dir" }, run: async () => ({ code: 255, stdout: "", stderr: "Unable to locate credentials. You can configure credentials by running \"aws configure\".\n" }) });
    const provider = bedrockOver(base, makeAwsSigner({ region: "us-east-1", credentials }));
    assert.equal((await provider.health()).ok, false);
    const res = await provider.ask({ prompt: "x", model: "global.openai.gpt-6.2-sol" });
    assert.equal(res.isError, true);
    assert.equal(res.errorKind, "auth");
    assert.match(res.message, /Unable to locate credentials/);
    assert.equal(seen.length, 0);
  } finally {
    server.close();
  }
});

test("BA10: providers.bedrock auth, region and profile survive config resolution and reach the runtime", async () => {
  const { server, seen, base } = await mock();
  const { resolved } = validateConfig({ version: 1, providers: { bedrock: { auth: "aws", region: "eu-west-1", profile: "work" } } });
  assert.deepEqual(resolved.providers.bedrock, { enabled: true, auth: "aws", region: "eu-west-1", profile: "work" });
  const file = path.join(tmp(), "config.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1, providers: { bedrock: { auth: "aws", region: "eu-west-1", apiBase: base } }, models: bedrockPanel().models }));
  const names = ["DELIBERATION_CONFIG", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_BEARER_TOKEN_BEDROCK"];
  const saved = Object.fromEntries(names.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { DELIBERATION_CONFIG: file, ...ENV_KEYS });
  delete process.env.AWS_SESSION_TOKEN;
  // A Bedrock API key in the environment must not win over auth "aws".
  process.env.AWS_BEARER_TOKEN_BEDROCK = "bedrock-api-key-should-not-be-sent";
  try {
    const bedrock = makeRuntime().providers.find((p) => p.name === "bedrock");
    assert.ok(bedrock);
    assert.deepEqual(await bedrock.health(), { ok: true });
    const res = await bedrock.ask({ prompt: "q", model: "global.openai.gpt-6.2-sol" });
    assert.equal(res.isError, false, /** @type {any} */ (res).message);
    assert.match(seen[0].headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-west-1\/bedrock\/aws4_request/);
  } finally {
    for (const k of names) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    server.close();
  }
});

test("BA11: the Bedrock panel is the Codex panel's two models as valid Bedrock records", () => {
  const codex = codexPanel();
  const panel = bedrockPanel({ auth: "aws", region: "us-east-2", profile: "work" });
  assert.deepEqual(panel.provider, { enabled: true, auth: "aws", region: "us-east-2", profile: "work" });
  assert.deepEqual(bedrockPanel().provider, { enabled: true });
  assert.deepEqual(Object.keys(panel.models), ["astra", "sol"]);
  assert.equal(panel.models.astra.model, `global.openai.${codex.provider.model}`);
  assert.equal(panel.models.sol.model, `global.openai.${codex.models.sol.model}`);
  for (const m of Object.values(panel.models)) {
    assert.equal(m.provider, "bedrock");
    assert.equal(m.maxTokens, MAX_TOKENS);
    assert.equal(m.reasoningEffort, "high");
  }
  const { ok, resolved } = validateConfig({ version: 1, providers: { bedrock: panel.provider }, models: panel.models });
  assert.equal(ok, true);
  assert.deepEqual(resolved.openrouter.invalidModels, []);
  assert.deepEqual(resolved.openrouter.modelsWarnings || [], []);
  assert.deepEqual(resolved.openrouter.models.map((/** @type {any} */ m) => `${m.provider}:${m.alias}`), ["bedrock:astra", "bedrock:sol"]);
  assert.equal(bedrockGptRecord(resolved).alias, "astra");
  assert.equal(bedrockGptRecord({ openrouter: { models: [{ alias: "ergo", provider: "bedrock", model: "global.amazon.ergo-1.0" }, { alias: "oss", provider: "bedrock", model: "openai.gpt-oss-120b-1:0" }] } }).alias, "oss");
  assert.equal(bedrockGptRecord({ openrouter: { models: [{ alias: "or", provider: "openrouter", model: "openai/gpt-6.1-sol" }] } }), undefined);
  assert.deepEqual(["openai.gpt-oss-120b-1:0", "us.openai.gpt-6.2-sol", "global.amazon.ergo-1.0", "myopenai.x", undefined].map(isOpenAiModel), [true, true, false, false, false]);
});

test("BA12: parseArgs takes --bedrock, and a profile or Region implies it", () => {
  assert.deepEqual(parseArgs(["--bedrock"]), { yes: false, demo: null, help: false, bedrock: true });
  assert.deepEqual(parseArgs(["--aws-profile", "work", "--aws-region=eu-west-1", "--yes"]), { yes: true, demo: null, help: false, bedrock: true, awsProfile: "work", awsRegion: "eu-west-1" });
  assert.match(String(parseArgs(["--aws-region", "nowhere"]).error), /--aws-region needs an AWS Region/);
  assert.match(String(parseArgs(["--aws-profile"]).error), /--aws-profile needs an AWS CLI profile name/);
  assert.match(String(parseArgs(["--aws-profile", "--yes"]).error), /--aws-profile needs/);
});

test("BA13: Bedrock counts as found by its API key, and by AWS credentials only when asked", async () => {
  const good = () => /** @type {any} */ ({ available: () => ({ ok: true }), get: async () => KEYS, region: async () => "eu-west-1", source: () => "x" });
  const bad = () => /** @type {any} */ ({ available: () => ({ ok: false }), get: async () => { throw new Error("AWS credentials: Unable to locate credentials"); }, region: async () => undefined, source: () => "x" });
  const args = (/** @type {string[]} */ a) => parseArgs(a);
  assert.deepEqual(await detectBedrock(args([]), null, { AWS_BEARER_TOKEN_BEDROCK: "k" }, good), { on: true, auth: "api-key", explicit: false });
  assert.deepEqual(await detectBedrock(args([]), { providers: { bedrock: { apiKeyEnv: "MY_KEY" } } }, { MY_KEY: "k" }, good), { on: true, auth: "api-key", explicit: false });
  // AWS credentials on the machine are a suggestion, never a seat.
  const hint = await detectBedrock(args([]), null, {}, good);
  assert.equal(hint.on, false);
  assert.equal(hint.hint, true);
  assert.match(String(hint.note), /rerun with --bedrock/);
  assert.deepEqual(await detectBedrock(args([]), null, {}, bad), { on: false });
  assert.deepEqual(await detectBedrock(args(["--bedrock"]), null, {}, good), { on: true, auth: "aws", explicit: true, region: "eu-west-1" });
  assert.deepEqual(await detectBedrock(args(["--bedrock"]), null, { AWS_REGION: "us-west-2" }, good), { on: true, auth: "aws", explicit: true, region: "us-west-2" });
  assert.deepEqual(await detectBedrock(args(["--aws-profile", "work", "--aws-region", "ap-south-1"]), null, { AWS_REGION: "us-west-2", AWS_BEARER_TOKEN_BEDROCK: "k" }, good),
    { on: true, auth: "aws", explicit: true, region: "ap-south-1", profile: "work" });
  // With the flag and an API key, the key is the credential.
  assert.deepEqual(await detectBedrock(args(["--bedrock"]), null, { AWS_BEARER_TOKEN_BEDROCK: "k" }, good), { on: true, auth: "api-key", explicit: true });
  assert.deepEqual(await detectBedrock(args([]), { providers: { bedrock: { auth: "aws", region: "us-east-2", profile: "saved" } } }, {}, good), { on: true, auth: "aws", explicit: false, region: "us-east-2", profile: "saved" });
  const failed = await detectBedrock(args(["--bedrock"]), null, {}, bad);
  assert.equal(failed.on, false);
  assert.equal(failed.hint, undefined);
  assert.match(String(failed.note), /^Amazon Bedrock: AWS credentials: Unable to locate credentials/);
  const noRegion = () => ({ ...good(), region: async () => undefined });
  assert.equal((await detectBedrock(args(["--bedrock"]), null, {}, noRegion)).region, "us-east-1");
  // Turned off in the file: the AWS CLI is not run, unless the flag asks for Bedrock again.
  const off = { providers: { bedrock: { enabled: false, auth: "aws" } } };
  const never = () => { throw new Error("credentials must not be resolved"); };
  assert.deepEqual(await detectBedrock(args([]), off, { AWS_BEARER_TOKEN_BEDROCK: "k" }, never), { on: false });
  assert.equal((await detectBedrock(args(["--bedrock"]), off, {}, good)).on, true);
});

test("BA14: a new config seats GPT on Bedrock when there is no codex, or when --bedrock asks for it", () => {
  const viaKey = { on: true, auth: /** @type {const} */ ("api-key"), explicit: false };
  const viaAws = { on: true, auth: /** @type {const} */ ("aws"), explicit: true, region: "eu-west-1", profile: "work" };
  const off = { enabled: false };

  const noCodex = planConfig(null, ["openrouter"], viaKey);
  assert.deepEqual(noCodex.next.providers, { bedrock: { enabled: true }, codex: off, gemini: off, grok: off, openrouter: off });
  assert.deepEqual(noCodex.next.models, bedrockPanel().models);
  assert.deepEqual(noCodex.changes, [
    "providers.bedrock.enabled: true",
    "providers.bedrock: the Bedrock API key in AWS_BEARER_TOKEN_BEDROCK",
    "models.astra: global.openai.gpt-6.3-astra through bedrock (effort high)",
    "models.sol: global.openai.gpt-6.2-sol through bedrock (effort high)",
    "providers.codex.enabled: false",
    "providers.gemini.enabled: false",
    "providers.grok.enabled: false",
    "providers.openrouter.enabled: false (OpenRouter found; set it to true to seat it)",
  ]);

  // Codex is on the machine: it keeps the panel unless Bedrock was asked for.
  const withCodex = planConfig(null, ["codex"], viaKey);
  assert.deepEqual(withCodex.next.providers.codex, codexPanel().provider);
  assert.equal(withCodex.next.providers.bedrock, undefined);
  assert.deepEqual(withCodex.next.models, codexPanel().models);

  const asked = planConfig(null, ["codex"], viaAws);
  assert.deepEqual(asked.next.providers.bedrock, { enabled: true, auth: "aws", region: "eu-west-1", profile: "work" });
  assert.deepEqual(asked.next.providers.codex, off);
  assert.ok(asked.changes.includes("providers.bedrock: AWS credentials of profile work, region eu-west-1"));
  assert.ok(asked.changes.includes("providers.codex.enabled: false (GPT (codex) found; set it to true to seat it)"));

  assert.deepEqual(planConfig(null, ["openrouter"], { on: false }).next.providers, { openrouter: { enabled: true } });
  assert.deepEqual(planConfig(null, ["openrouter"]).next.providers, { openrouter: { enabled: true } });
  assert.equal(validateConfig(asked.next).ok, true);
});

test("BA15: on an existing config --bedrock makes providers.bedrock match the flags, replaces no record, and is idempotent", () => {
  const existing = {
    version: 1,
    providers: { bedrock: { region: "us-west-2" }, openrouter: { enabled: true } },
    models: { sol: { provider: "openrouter", model: "openai/gpt-6.1-sol" } },
  };
  const snapshot = JSON.stringify(existing);
  const viaAws = { on: true, auth: /** @type {const} */ ("aws"), explicit: true, region: "eu-west-1", profile: "work" };
  const { next, changes, kept } = planConfig(existing, ["openrouter"], viaAws);
  assert.equal(JSON.stringify(existing), snapshot);
  assert.deepEqual(next.providers.bedrock, { region: "eu-west-1", enabled: true, auth: "aws", profile: "work" });
  assert.deepEqual(next.providers.codex, { enabled: false });
  assert.deepEqual(next.models.sol, existing.models.sol);
  assert.deepEqual(next.models.astra, bedrockPanel().models.astra);
  assert.deepEqual(next.models["sol-bedrock"], bedrockPanel().models.sol);
  assert.deepEqual(changes, [
    "providers.bedrock.enabled: true",
    "providers.bedrock.auth: aws",
    "providers.bedrock.region: us-west-2 -> eu-west-1",
    "providers.bedrock.profile: work",
    "models.astra: global.openai.gpt-6.3-astra through bedrock (effort high)",
    "models.sol-bedrock: global.openai.gpt-6.2-sol through bedrock (effort high)",
    "providers.codex.enabled: false (no codex CLI here; ask-gpt answers through Bedrock)",
  ]);
  assert.deepEqual(kept, []);
  assert.equal(validateConfig(next).ok, true);
  assert.deepEqual(planConfig(next, ["openrouter"], viaAws).changes, []);
  // Without the flag an existing file gains no Bedrock keys.
  assert.deepEqual(planConfig(existing, ["openrouter"], { ...viaAws, explicit: false }).changes, []);
  // A codex the user has on the machine is never turned off in their file.
  assert.equal(planConfig(existing, ["openrouter", "codex"], viaAws).next.providers.codex.enabled, true);

  // Bedrock saved as off with an API key, and a record of another vendor: the flag turns it on,
  // switches to the credentials that were checked, and still adds the GPT voices.
  const ergoOnly = { version: 1, providers: { bedrock: { enabled: false, auth: "api-key" } }, models: { ergo: { provider: "bedrock", model: "global.amazon.ergo-1.0" } } };
  const turnedOn = planConfig(ergoOnly, [], viaAws);
  assert.deepEqual(turnedOn.changes.slice(0, 2), ["providers.bedrock.enabled: false -> true", "providers.bedrock.auth: api-key -> aws"]);
  assert.deepEqual(Object.keys(turnedOn.next.models), ["ergo", "astra", "sol"]);
  // A GPT record the user already has is their panel: nothing is added next to it.
  const ownGpt = { version: 1, models: { mine: { provider: "bedrock", model: "us.openai.gpt-6.2-sol" } } };
  assert.deepEqual(Object.keys(planConfig(ownGpt, [], viaAws).next.models), ["mine"]);
  // Both ids of a voice in use: reported, and codex is left alone because no GPT route exists.
  const taken = { version: 1, models: Object.fromEntries(["astra", "astra-bedrock", "sol", "sol-bedrock"].map((id) => [id, { provider: "openrouter", model: "a/b" }])) };
  const none = planConfig(taken, [], viaAws);
  assert.equal(none.kept.length, 2);
  assert.equal(none.next.providers.codex, undefined);
});

test("BA16: init --bedrock on a machine without codex writes the panel, pings both GPT voices signed, and runs the demo on them", async () => {
  const { server, seen, base } = await mock();
  const home = tmp();
  const env = { HOME: home };
  const file = path.join(home, ".config", "deliberation", "config.json");
  const reader = makeConfigReader(file, env);
  /** @type {string[]} */ const lines = [];
  /** @type {any[]} */ const credentialOpts = [];
  const deps = {
    env, home, isTTY: false, root: home,
    out: (/** @type {string} */ l) => lines.push(l),
    // Like the real composition root: the auth mode and Region are read when the runtime is built.
    makeRuntime: () => {
      const b = ((reader.get().resolved || {}).providers || {}).bedrock || {};
      return { providers: [fakeVoice("codex", { ok: false, reason: "codex CLI not found" }), bedrockOver(base, b.auth === "aws" ? envSigner(b.region) : undefined)], getConfig: () => reader.get().resolved };
    },
    buildServer, probeHealth,
    awsCredentials: (/** @type {any} */ o) => { credentialOpts.push(o); return /** @type {any} */ ({ available: () => ({ ok: true }), get: async () => KEYS, region: async () => "eu-west-1", source: () => "AWS CLI profile work" }); },
  };
  try {
    assert.equal(await runInit(["--bedrock", "--aws-profile", "work"], deps), 0);
    const text = lines.join("\n");
    const panel = bedrockPanel({ auth: "aws", region: "eu-west-1", profile: "work" });
    const written = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(written.providers, { bedrock: panel.provider, codex: { enabled: false }, gemini: { enabled: false }, grok: { enabled: false }, openrouter: { enabled: false } });
    assert.deepEqual(written.models, panel.models);
    assert.equal(credentialOpts[0].profile, "work");
    assert.match(text, /found: Amazon Bedrock/);
    assert.match(text, /\+ providers\.bedrock: AWS credentials of profile work, region eu-west-1/);
    assert.match(text, /ping GPT \(bedrock:astra\) global\.openai\.gpt-6\.3-astra: OK/);
    assert.match(text, /ping GPT \(bedrock:sol\) global\.openai\.gpt-6\.2-sol: OK/);
    assert.match(text, /demo verdict: APPROVE/);
    assert.match(text, /arbiter: bedrock:astra\n\s+voices: bedrock:sol APPROVE/);
    // The pings come first, at each voice's own effort and output limit, signed for the saved Region.
    const pings = seen.slice(0, 2);
    assert.deepEqual(pings.map((r) => r.body.model).sort(), ["global.openai.gpt-6.2-sol", "global.openai.gpt-6.3-astra"]);
    for (const r of pings) {
      assert.equal(r.body.reasoning_effort, "high");
      assert.equal(r.body.max_completion_tokens, MAX_TOKENS);
    }
    for (const r of seen) assert.match(r.headers.authorization, /\/eu-west-1\/bedrock\/aws4_request/);

    // A later run needs no flag: the saved auth mode is found again, and nothing changes.
    const bytes = fs.readFileSync(file, "utf8");
    lines.length = 0;
    assert.equal(await runInit(["--no-demo"], deps), 0);
    assert.match(lines.join("\n"), /found: Amazon Bedrock/);
    assert.match(lines.join("\n"), /config: no changes/);
    assert.match(lines.join("\n"), /ping GPT \(bedrock:sol\) global\.openai\.gpt-6\.2-sol: OK/);
    assert.equal(fs.readFileSync(file, "utf8"), bytes);

    // A record without its own values is pinged with providers.bedrock.defaults, as a real call is.
    const edited = JSON.parse(bytes);
    delete edited.models.sol.reasoningEffort;
    delete edited.models.sol.maxTokens;
    edited.providers.bedrock.defaults = { reasoningEffort: "medium", maxTokens: 4321 };
    fs.writeFileSync(file, JSON.stringify(edited));
    seen.length = 0;
    await runInit(["--no-demo"], deps);
    const sol = seen.find((r) => r.body.model === "global.openai.gpt-6.2-sol");
    assert.deepEqual([sol.body.reasoning_effort, sol.body.max_completion_tokens], ["medium", 4321]);
  } finally {
    server.close();
  }
});

test("BA17: init says why --bedrock found nothing, and prints AWS's reason when a ping is refused", async () => {
  const home = tmp();
  /** @type {string[]} */ const lines = [];
  const reader = makeConfigReader(path.join(home, ".config", "deliberation", "config.json"), { HOME: home });
  const refused = { name: "bedrock", capabilities: {}, health: async () => ({ ok: true }), ask: async () => ({ provider: "bedrock", model: "m", isError: true, errorKind: "auth", retryable: false, ms: 3, message: "Bedrock API error 403: Model access is denied for this account." }) };
  const deps = {
    env: { HOME: home }, home, isTTY: false, root: home, out: (/** @type {string} */ l) => lines.push(l),
    makeRuntime: () => ({ providers: [fakeVoice("codex", { ok: false, reason: "missing" }), refused], getConfig: () => reader.get().resolved }),
    buildServer, probeHealth,
    awsCredentials: () => /** @type {any} */ ({ available: () => ({ ok: false }), get: async () => { throw new Error("AWS credentials: the AWS CLI (aws) is not on PATH"); }, region: async () => undefined, source: () => "AWS CLI" }),
  };
  assert.equal(await runInit(["--bedrock"], deps), 1);
  assert.match(lines.join("\n"), /found: none\n\s+GPT \(codex\): not found\n\s+Amazon Bedrock: AWS credentials: the AWS CLI \(aws\) is not on PATH/);
  assert.match(lines.join("\n"), /Amazon Bedrock was asked for and cannot be used, so nothing was written/);
  lines.length = 0;
  assert.equal(await runInit([], deps), 1);
  assert.match(lines.join("\n"), /`init --bedrock` runs GPT models on Amazon Bedrock/);

  lines.length = 0;
  deps.awsCredentials = () => /** @type {any} */ ({ available: () => ({ ok: true }), get: async () => KEYS, region: async () => undefined, source: () => "AWS CLI" });
  assert.equal(await runInit(["--bedrock", "--no-demo"], deps), 1);
  assert.match(lines.join("\n"), /ping GPT \(bedrock:astra\) global\.openai\.gpt-6\.3-astra: FAIL auth 0\.0s\n\s+Bedrock API error 403: Model access is denied for this account\./);
  assert.match(lines.join("\n"), /No provider answered/);
});

test("BA18: ask-gpt answers through the Bedrock GPT record when codex is off or not installed, and only then", async () => {
  const { server, seen, base } = await mock("answer from bedrock");
  try {
    const panel = bedrockPanel({ auth: "aws", region: "us-west-2" });
    const config = (/** @type {any} */ providers, models = panel.models) => validateConfig({ version: 1, providers, models }).resolved;
    const ask = async (/** @type {any} */ codex, /** @type {any} */ cfg) =>
      (await callTool(buildServer({ providers: [codex, bedrockOver(base, envSigner())], getConfig: () => cfg }), "ask-gpt", { prompt: "second opinion?" })).result;

    const off = fakeVoice("codex");
    const viaBedrock = await ask(off, config({ codex: { enabled: false }, bedrock: panel.provider }));
    assert.equal(viaBedrock.isError, false, viaBedrock.message);
    assert.equal(viaBedrock.provider, "bedrock:astra");
    assert.equal(viaBedrock.model, "global.openai.gpt-6.3-astra");
    assert.equal(viaBedrock.text, "answer from bedrock");
    assert.equal(viaBedrock.reasoningEffort, "high");
    assert.deepEqual(off.calls, []);
    assert.equal(seen[0].body.max_completion_tokens, MAX_TOKENS);

    const missing = fakeVoice("codex", { ok: false, reason: "codex CLI not found" });
    assert.equal((await ask(missing, config({ bedrock: panel.provider }))).provider, "bedrock:astra");

    const present = fakeVoice("codex");
    assert.equal((await ask(present, config({ bedrock: panel.provider }))).provider, "codex");
    assert.equal(present.calls.length, 1);

    // A codex that only lacks a login keeps the call: it starts the device login itself.
    const loggedOut = fakeVoice("codex", { ok: true, needsLogin: true });
    assert.equal((await ask(loggedOut, config({ bedrock: panel.provider }))).provider, "codex");

    const noRecord = await ask(fakeVoice("codex"), config({ codex: { enabled: false } }, {}));
    assert.equal(noRecord.errorKind, "disabled");
    assert.equal(noRecord.provider, "codex");
    const bedrockOff = await ask(fakeVoice("codex"), config({ codex: { enabled: false }, bedrock: { enabled: false } }));
    assert.equal(bedrockOff.errorKind, "disabled");
    assert.equal(bedrockOff.provider, "codex");
    assert.equal(seen.length, 2);
  } finally {
    server.close();
  }
});

test("BA19: the panel, ask-one and a consensus run all reach the Bedrock GPT voices", async () => {
  const { server, seen, base } = await mock();
  try {
    const panel = bedrockPanel({ auth: "aws", region: "us-west-2" });
    const cfg = validateConfig({ version: 1, providers: { codex: { enabled: false }, bedrock: panel.provider }, models: panel.models, consensus: { arbiter: "auto" } }).resolved;
    const srv = buildServer({ providers: [fakeVoice("codex"), bedrockOver(base, envSigner())], getConfig: () => cfg });
    assert.deepEqual((await callTool(srv, "panel", { prompt: "x" })).providers, ["bedrock:astra", "bedrock:sol"]);
    const one = (await callTool(srv, "ask-one", { provider: "bedrock:sol", prompt: "review" })).result;
    assert.equal(one.provider, "bedrock:sol");
    assert.equal(one.model, "global.openai.gpt-6.2-sol");
    const consensus = await callTool(srv, "consensus", { prompt: "ship it?", maxRounds: 1 });
    assert.equal(consensus.verdict, "APPROVE");
    assert.equal(consensus.arbiter.provider, "bedrock:astra");
    assert.ok(seen.every((r) => /^AWS4-HMAC-SHA256 /.test(r.headers.authorization)));
  } finally {
    server.close();
  }
});

test("BA20: doctor reports the AWS-credential mode, its fix, and where ask-gpt goes", async () => {
  const dir = tmp();
  const configPath = path.join(dir, "config.json");
  const panel = bedrockPanel({ auth: "aws", region: "us-west-2", profile: "work" });
  fs.writeFileSync(configPath, JSON.stringify({ version: 1, providers: { codex: { enabled: false }, bedrock: panel.provider }, models: panel.models }));
  const find = async (/** @type {any} */ health) => (await runDoctor({ providers: /** @type {any} */ ([fakeVoice("codex"), fakeVoice("bedrock", health)]), configPath, sessionsDir: path.join(dir, "sessions"), env: {} }))
    .findings.filter((/** @type {any} */ f) => f.check === "provider:bedrock" || f.check === "config");
  const [config, ok, route] = await find({ ok: true });
  assert.equal(config.status, "ok", config.message);
  assert.equal(ok.status, "ok");
  assert.match(ok.message, /^Bedrock signs requests with AWS credentials \(profile work\), 2 model record\(s\) configured/);
  assert.deepEqual(route, { check: "provider:bedrock", status: "info", message: "ask-gpt answers through bedrock:astra (global.openai.gpt-6.3-astra): codex is turned off in config" });
  // A named profile is read through the CLI only, so environment keys are not offered as the fix.
  const [, warn] = await find({ ok: false, reason: "the AWS CLI (aws) is not on PATH" });
  assert.equal(warn.status, "warn");
  assert.equal(warn.fix, 'install the AWS CLI (providers.bedrock.profile "work" is read through it), or remove the bedrock model records');
  const noProfile = bedrockPanel({ auth: "aws" });
  fs.writeFileSync(configPath, JSON.stringify({ version: 1, providers: { bedrock: noProfile.provider }, models: noProfile.models }));
  const [, warnEnv] = await find({ ok: false, reason: "no AWS credentials" });
  assert.match(warnEnv.fix, /^install the AWS CLI or set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY/);
});

test("BA21: with only the Bedrock API key, init pings the records a config already has and adds nothing", async () => {
  const home = tmp();
  const file = path.join(home, ".config", "deliberation", "config.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, models: { ergo: { provider: "bedrock", model: "global.amazon.ergo-1.0", maxTokens: 16384 }, oss: { provider: "bedrock", model: "openai.gpt-oss-120b-1:0" } } }));
  const bytes = fs.readFileSync(file, "utf8");
  const env = { HOME: home, AWS_BEARER_TOKEN_BEDROCK: "bedrock-api-key" };
  const reader = makeConfigReader(file, env);
  const bedrock = fakeVoice("bedrock");
  /** @type {string[]} */ const lines = [];
  const code = await runInit(["--no-demo"], {
    env, home, isTTY: false, root: home, out: (/** @type {string} */ l) => lines.push(l),
    makeRuntime: () => ({ providers: [fakeVoice("codex", { ok: false, reason: "missing" }), bedrock], getConfig: () => reader.get().resolved }),
    buildServer, probeHealth,
    awsCredentials: () => { throw new Error("AWS credentials must not be looked up without --bedrock"); },
  });
  const text = lines.join("\n");
  assert.equal(code, 0, text);
  assert.match(text, /found: Amazon Bedrock/);
  assert.match(text, /config: no changes/);
  assert.match(text, /ping Bedrock \(bedrock:ergo\) global\.amazon\.ergo-1\.0: OK/);
  assert.match(text, /ping GPT \(bedrock:oss\) openai\.gpt-oss-120b-1:0: OK/);
  assert.deepEqual(bedrock.calls.map((c) => [c.model, c.maxTokens]), [["global.amazon.ergo-1.0", 16384], ["openai.gpt-oss-120b-1:0", undefined]]);
  assert.equal(fs.readFileSync(file, "utf8"), bytes);
});

test("BA22: a failed --bedrock stops init before another provider is written, pinged or billed", async () => {
  const home = tmp();
  const file = path.join(home, ".config", "deliberation", "config.json");
  const openrouter = fakeVoice("openrouter");
  /** @type {string[]} */ const lines = [];
  const code = await runInit(["--aws-profile", "work", "--yes"], {
    env: { HOME: home, OPENROUTER_API_KEY: "k" }, home, isTTY: false, root: home, out: (/** @type {string} */ l) => lines.push(l),
    makeRuntime: () => ({ providers: [fakeVoice("codex", { ok: false, reason: "missing" }), openrouter], getConfig: () => ({}) }),
    buildServer, probeHealth,
    awsCredentials: () => /** @type {any} */ ({ available: () => ({ ok: true }), get: async () => { throw new Error("AWS credentials (profile work): Error loading SSO Token: Token for work does not exist"); }, region: async () => undefined, source: () => "x" }),
  });
  assert.equal(code, 1);
  assert.match(lines.join("\n"), /found: OpenRouter\n(.*\n)*\s+Amazon Bedrock: AWS credentials \(profile work\): Error loading SSO Token/);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(openrouter.calls, []);
});

test("BA23: init stops when --bedrock cannot add a GPT record, and leaves the file as it was", async () => {
  const home = tmp();
  const file = path.join(home, ".config", "deliberation", "config.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, models: Object.fromEntries(["astra", "astra-bedrock", "sol", "sol-bedrock"].map((id) => [id, { provider: "bedrock", model: "global.amazon.ergo-1.0" }])) }));
  const bytes = fs.readFileSync(file, "utf8");
  const bedrock = fakeVoice("bedrock");
  /** @type {string[]} */ const lines = [];
  const code = await runInit(["--bedrock", "--yes"], {
    env: { HOME: home }, home, isTTY: false, root: home, out: (/** @type {string} */ l) => lines.push(l),
    makeRuntime: () => ({ providers: [fakeVoice("codex", { ok: false, reason: "missing" }), bedrock], getConfig: () => ({}) }),
    buildServer, probeHealth,
    awsCredentials: () => /** @type {any} */ ({ available: () => ({ ok: true }), get: async () => KEYS, region: async () => undefined, source: () => "x" }),
  });
  assert.equal(code, 1);
  assert.match(lines.join("\n"), /config: no GPT record could be added/);
  assert.equal(fs.readFileSync(file, "utf8"), bytes);
  assert.deepEqual(bedrock.calls, []);
});

test("BA24: credential errors never carry a key or token, and malformed credentials are refused before a header is built", async () => {
  // Assembled at run time: secret scanners report a literal in either shape.
  const token = `IQoJb3JpZ2luX2Vj${"Ab0/".repeat(12)}`;
  const keyId = `ASIA${"Q".repeat(16)}`;
  const leaky = makeAwsCredentials({ env: {}, run: async () => ({ code: 1, stdout: "", stderr: `first line\nhelper failed: SessionToken=${token} for ${keyId}\n` }) });
  await assert.rejects(leaky.get(), (/** @type {any} */ e) => e.code === "missing-auth" && !e.message.includes(token) && !/ASIA[A-Z0-9]{8}/.test(e.message) && /helper failed: \[redacted\] for \[redacted\]/.test(e.message));
  for (const bad of [{ AWS_SESSION_TOKEN: "tok\nInjected: 1" }, { AWS_SECRET_ACCESS_KEY: "se cret" }, { AWS_ACCESS_KEY_ID: "AKID/../x" }]) {
    const creds = makeAwsCredentials({ env: { ...ENV_KEYS, ...bad } });
    await assert.rejects(creds.get(), (/** @type {any} */ e) => e.code === "missing-auth" && /not in the expected format/.test(e.message) && !e.message.includes("Injected") && !e.message.includes("se cret"));
  }
  const fromCli = makeAwsCredentials({ env: {}, run: async () => ({ code: 0, stdout: JSON.stringify({ AccessKeyId: "AKIDEXAMPLE", SecretAccessKey: "s", SessionToken: "a\r\nb" }), stderr: "" }) });
  await assert.rejects(fromCli.get(), /not in the expected format/);
});

test("BA25: a signed request needs https, except to this machine", async () => {
  /** @type {string[]} */ const asked = [];
  const credentials = /** @type {any} */ ({ available: () => ({ ok: true }), get: async () => { asked.push("get"); return KEYS; } });
  const signer = makeAwsSigner({ region: "us-east-1", credentials });
  await assert.rejects(signer.sign({ method: "POST", url: "http://proxy.internal:8080/openai/v1/chat/completions", body: "{}" }),
    (/** @type {any} */ e) => e.code === "missing-auth" && /need an https endpoint \(got http:\/\/proxy\.internal:8080\)/.test(e.message));
  assert.deepEqual(asked, [], "credentials are not resolved for an endpoint that would expose them");
  for (const url of ["https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/chat/completions", "http://127.0.0.1:9/x", "http://localhost:9/x", "http://[::1]:9/x"]) {
    assert.match((await signer.sign({ method: "POST", url, body: "{}" })).authorization, /^AWS4-HMAC-SHA256 /);
  }
});

test("BA26: signing runs under the call's deadline, and an echoed session token is masked in the error", async () => {
  const slow = { health: () => ({ ok: true }), sign: () => new Promise((r) => setTimeout(() => r({}), 5000).unref()) };
  const started = Date.now();
  const late = await bedrockOver("http://127.0.0.1:9/openai/v1", slow).ask({ prompt: "x", model: "global.openai.gpt-6.2-sol", timeoutMs: 150 });
  assert.equal(late.isError, true);
  assert.equal(late.errorKind, "timeout");
  assert.ok(Date.now() - started < 3000, "the call returned on its own deadline, not the signer's");

  const token = "FwoGZXIvYXdzEXAMPLETOKEN0123456789abcdefghijklmnopqrstuvwxyz";
  const server = http.createServer((req, res) => {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: `The Canonical String for this request should have been 'POST\n/openai/v1/chat/completions\n\nhost:x\nx-amz-security-token:${req.headers["x-amz-security-token"]}\n'` }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
  try {
    const signer = makeAwsSigner({ region: "us-east-1", credentials: makeAwsCredentials({ env: { ...ENV_KEYS, AWS_SESSION_TOKEN: token } }) });
    const res = await bedrockOver(`http://127.0.0.1:${/** @type {any} */ (server.address()).port}/openai/v1`, signer).ask({ prompt: "x", model: "global.openai.gpt-6.2-sol" });
    assert.equal(res.isError, true);
    assert.match(res.message, /Bedrock API error 403: .*x-amz-security-token:\[redacted\]/s);
    assert.equal(res.message.includes(token), false);
  } finally {
    server.close();
  }
});

test("BA27: when Bedrock answers the pings and then denies the models, the demo is reported as failed with AWS's reason", async () => {
  const home = tmp();
  const reader = makeConfigReader(path.join(home, ".config", "deliberation", "config.json"), { HOME: home });
  const denial = 'Bedrock API error 403: {"message":"Model access is denied due to This offer is not available to accept in this country, or it is not targeted to the caller account.\nYour AWS Marketplace subscription for this model cannot be completed at this time."}';
  let calls = 0;
  const bedrock = {
    name: "bedrock", capabilities: {}, health: async () => ({ ok: true }),
    ask: async (/** @type {any} */ req) => (++calls <= 2
      ? { provider: "bedrock", model: req.model, text: "OK", isError: false, ms: 5 }
      : { provider: "bedrock", model: req.model, isError: true, errorKind: "auth", retryable: false, ms: 5, message: denial }),
  };
  /** @type {string[]} */ const lines = [];
  const code = await runInit(["--bedrock"], {
    env: { HOME: home }, home, isTTY: false, root: home, out: (/** @type {string} */ l) => lines.push(l),
    makeRuntime: () => ({ providers: [fakeVoice("codex", { ok: false, reason: "missing" }), bedrock], getConfig: () => reader.get().resolved }),
    buildServer, probeHealth,
    awsCredentials: () => /** @type {any} */ ({ available: () => ({ ok: true }), get: async () => KEYS, region: async () => "eu-west-1", source: () => "x" }),
  });
  const text = lines.join("\n");
  assert.equal(code, 0, text);
  assert.match(text, /ping GPT \(bedrock:astra\) global\.openai\.gpt-6\.3-astra: OK/);
  assert.match(text, /demo: FAIL, no voice answered \(arbiter-revision-failed\)\n\s+arbiter: bedrock:astra\n\s+voices: bedrock:sol \(FAIL auth\)/);
  assert.doesNotMatch(text, /demo verdict:/);
  assert.match(text, /\n {2}global\.openai\.gpt-6\.2-sol: Bedrock API error 403: \{"message":"Model access is denied due to This offer is not available to accept in this country, or it is not targeted to the caller account\. Your AWS Marketplace subscription/);
  assert.match(text, /\n {2}global\.openai\.gpt-6\.3-astra: Bedrock API error 403/);
});
