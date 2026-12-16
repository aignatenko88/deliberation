"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { createHash, generateKeyPairSync, sign: cryptoSign } = require("node:crypto");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { NAMESPACE, canonical, digest, parseAllowedSigners, sign, verify, verifySignersChange } = require("../core/attest.js");

const principal = "maintainer@example.org";
const ed = "sk-ssh-ed25519@openssh.com";
const ec = "sk-ecdsa-sha2-nistp256@openssh.com";
const firstKey = "first key must be enrolled by a pull request the maintainer merges";
const ssh = { skip: spawnSync("ssh-keygen", ["-?"], { stdio: "ignore" }).error?.code === "ENOENT" && "ssh-keygen is missing" };
const scope = {
  kind: "scope", version: 1, userRequest: "Deploy?", decisionClass: "other", paths: ["app"], decision: "café", bar: "safe", requiredChecks: ["z", "a"],
  premises: [{ nested: { b: null, a: true }, 2: 2, 10: 1 }], materialHash: "abc", lineageId: "L",
};
const payloads = [
  scope,
  { kind: "check-run", version: 1, sessionId: "S", policyCommit: "abc", check: "test", argv: ["node", "test"], tree: "def", materialHash: "abc", planVersion: 1, planHash: "a".repeat(64), nonce: "N" },
  { kind: "check-evidence", version: 1, sessionId: "S", policyCommit: "abc", check: "manual", evidence: "done", planVersion: 1, planHash: "a".repeat(64), materialHash: "abc", lineageId: "L" },
  { kind: "unverified-acceptance", version: 1, sessionId: "S", unverifiedDigest: "abc", items: [{ id: 1 }] },
  { kind: "receipt", version: 1, repo: "owner/repo", base: "a", head: "b", diffHash: "d", frameHash: "f",
    outcome: "unresolved", signedOff: false, missing: ["scope"], conditions: [], recordDigest: "r", lineageId: "L" },
  { kind: "attestation", version: 1, repo: "owner/repo", pr: 12, head: "b", receiptDigest: "r" },
  { kind: "signers-change", version: 1, oldSignersDigest: "a", newSignersDigest: "b" },
];

test("canonical sorts keys recursively, keeps array order and hashes exact UTF-8 bytes", () => {
  assert.equal(NAMESPACE, "deliberation-signoff@v1");
  const expected = '{"bar":"safe","decision":"café","decisionClass":"other","kind":"scope","lineageId":"L","materialHash":"abc","paths":["app"],"premises":[{"10":1,"2":2,"nested":{"a":true,"b":null}}],"requiredChecks":["z","a"],"userRequest":"Deploy?","version":1}';
  assert.equal(canonical(scope), expected);
  assert.equal(canonical(JSON.parse(expected)), expected);
  assert.equal(digest(scope), "efa500e01e7b0c0c7ff54194e46ed0989a60fae337e44bacb05005ed606f480e");
  assert.notEqual(digest({ ...scope, requiredChecks: ["a", "z"] }), digest(scope));
  assert.notEqual(digest({ ...scope, extra: true }), digest(scope));
});

for (const payload of payloads) {
  test(payload.kind + " requires all fields and validates their types", () => {
    assert.deepEqual(JSON.parse(canonical(payload)), payload);
    for (const field of Object.keys(payload)) {
      const copy = { ...payload };
      delete copy[field];
      assert.throws(() => canonical(copy), new RegExp(field));
      copy[field] = Array.isArray(payload[field]) || typeof payload[field] !== "string" ? "1" : null;
      assert.throws(() => canonical(copy), new RegExp(field));
    }
  });
}

test("canonical refuses unknown kinds, versions and non-JSON values", () => {
  for (const value of [null, [], "scope", new Date(), { ...scope, version: 2 }, { ...scope, kind: "__proto__" },
    { ...scope, kind: "other" }, { ...scope, premises: [undefined] }, { ...scope, extra: Infinity }]) {
    assert.throws(() => canonical(value), TypeError);
  }
});

test("allowed signers preserves principals and quoted options and ignores comments and blank lines", () => {
  const text = [
    "", "  # comment", "   ", `  a,b\t${ed} AAAA key comment`, "",
    `c namespaces="git,deliberation-signoff@v1",valid-before="20300101" ${ec} BBBB no-touch-required`,
  ].join("\r\n");
  assert.deepEqual(parseAllowedSigners(text), [
    { principal: "a,b", keyType: ed, hardware: true, key: "AAAA", options: [] },
    { principal: "c", keyType: ec, hardware: true, key: "BBBB", options: ['namespaces="git,deliberation-signoff@v1"', 'valid-before="20300101"'] },
  ]);
});

test("forbidden keys, no-touch-required and malformed entries identify the offending line", () => {
  assert.deepEqual(parseAllowedSigners("owner ssh-ed25519 AAAA"), [
    { principal: "owner", keyType: "ssh-ed25519", hardware: false, key: "AAAA", options: [] },
  ]);
  for (const type of ["ssh-rsa", "ecdsa-sha2-nistp256", "sk-unknown"]) {
    assert.throws(() => parseAllowedSigners(`# header\na ${ed} AAAA\nb ${type} AAAA ${ed} BBBB`), new RegExp("line 3.*" + type));
  }
  for (const options of ["no-touch-required", 'namespaces="git,other",no-touch-required', 'NO-TOUCH-REQUIRED,namespaces="git"']) {
    assert.throws(() => parseAllowedSigners(`\na ${options} ${ed} AAAA`), /line 2.*no-touch-required/i);
  }
  for (const line of ["a", `a ${ed}`, `a ${ed} !!!`]) assert.throws(() => parseAllowedSigners(line), /line 1/);
});

function scratch(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "attest-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setEnv(t, name, value) {
  const old = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (old === undefined) delete process.env[name];
    else process.env[name] = old;
  });
}

function withAskpass(t) {
  const dir = scratch(t);
  const askpass = write(dir, "askpass", "#!/bin/sh\necho secret\n");
  fs.chmodSync(askpass, 0o700);
  setEnv(t, "SSH_ASKPASS", askpass);
  setEnv(t, "SSH_ASKPASS_REQUIRE", "force");
  return dir;
}

function key(dir, name, passphrase = "secret") {
  const keyPath = join(dir, name);
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", passphrase, "-f", keyPath], { stdio: "ignore" });
  return { keyPath, text: principal + " " + fs.readFileSync(keyPath + ".pub", "utf8") };
}

test("sign refuses an unencrypted software key even without a public key file", ssh, t => {
  const { keyPath } = key(scratch(t), "unencrypted", "");
  fs.unlinkSync(keyPath + ".pub");
  assert.throws(() => sign({ payload: scope, keyPath }),
    { message: "the signing key has no passphrase; set one with ssh-keygen -p -f " + keyPath });
});

test("sign takes the passphrase over a pipe and tells a wrong one apart", ssh, t => {
  const dir = scratch(t), passphrase = ' pa\\s_s"w ö\'$x';
  const { keyPath, text } = key(dir, "piped", passphrase);
  const signature = sign({ payload: scope, keyPath, passphrase });
  assert.equal(verify({ payload: scope, signature, principal, allowedSignersText: text }).ok, true);
  for (const wrong of ["nope", "", passphrase.trim()]) {
    assert.throws(() => sign({ payload: scope, keyPath, passphrase: wrong }), e => e.wrongPassphrase === true && !e.message.includes(passphrase), JSON.stringify(wrong));
  }
  fs.writeFileSync(keyPath + "-broken", "no key", { mode: 0o600 });
  assert.throws(() => sign({ payload: scope, keyPath: keyPath + "-broken", passphrase }), e => e.wrongPassphrase === undefined);
});

test("sign removes SSH_AUTH_SOCK for every invocation and skips the passphrase probe for sk handles", t => {
  const dir = scratch(t);
  const sshKeygen = write(dir, "ssh-keygen", `#!/bin/sh
echo "$1 \${SSH_AUTH_SOCK-unset}" >> "$0.log"
case "$1" in
  -lf) echo "256 SHA256:abc key ($2)" ;;
  -y) exit 1 ;;
  -Y) echo signed > "$7.sig" ;;
  *) exit 2 ;;
esac
`);
  fs.chmodSync(sshKeygen, 0o700);
  setEnv(t, "SSH_AUTH_SOCK", "test-socket");
  for (const keyPath of ["ED25519", "ED25519-SK", "ECDSA-SK"]) {
    assert.equal(sign({ payload: scope, keyPath, sshKeygen }), "signed\n");
  }
  assert.equal(process.env.SSH_AUTH_SOCK, "test-socket");
  assert.deepEqual(fs.readFileSync(sshKeygen + ".log", "utf8").trim().split("\n"),
    ["-lf unset", "-y unset", "-Y unset", "-lf unset", "-Y unset", "-lf unset", "-Y unset"]);
});

test("OpenSSH round trip binds the principal, namespace and every payload byte", ssh, t => {
  const { keyPath, text } = key(withAskpass(t), "test key");
  const signature = sign({ payload: scope, keyPath });
  assert.match(signature, /^-----BEGIN SSH SIGNATURE-----/);
  const testArgs = { payload: scope, signature, allowedSignersText: securityKey().text + text, principal };
  const result = verify(testArgs);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.principal, principal);
  assert.equal(result.keyType, "ssh-ed25519");
  assert.equal(result.hardware, false);
  assert.match(result.keyFingerprint, /^SHA256:/);
  assert.equal(verify({ ...testArgs, payload: { ...scope, materialHash: "abd" } }).ok, false);
  assert.equal(verify({ ...testArgs, principal: "someone-else" }).ok, false);
  const file = keyPath + ".payload";
  fs.writeFileSync(file, canonical(scope));
  execFileSync("ssh-keygen", ["-Y", "sign", "-f", keyPath, "-n", "other", file], { stdio: "ignore" });
  const other = fs.readFileSync(file + ".sig", "utf8");
  assert.equal(verify({ ...testArgs, signature: other }).ok, false);
  assert.equal(verify({ ...testArgs, allowedSignersText: text.replace(principal, principal + " no-touch-required") }).ok, false);
  assert.equal(verify({ ...testArgs, sshKeygen: join(keyPath, "missing") }).ok, false);
});

const sha256 = data => createHash("sha256").update(data).digest();

function change(base, next) {
  return { kind: "signers-change", version: 1, oldSignersDigest: sha256(base).toString("hex"), newSignersDigest: sha256(next).toString("hex") };
}

test("only the base key can authorize rotation, including exact whitespace in both files", ssh, t => {
  const dir = withAskpass(t);
  const old = key(dir, "old"), next = key(dir, "next");
  const payload = change(old.text, next.text);
  const args = { baseSignersText: old.text, newSignersText: next.text, principal, signature: sign({ payload, keyPath: old.keyPath }) };
  assert.equal(verifySignersChange(args).ok, true);
  assert.equal(verifySignersChange({ ...args, signature: sign({ payload, keyPath: next.keyPath }) }).ok, false);
  assert.equal(verifySignersChange({ ...args, newSignersText: next.text.trimEnd() }).ok, false);
  assert.equal(verifySignersChange({ ...args, baseSignersText: "\n" + old.text }).ok, false);
  assert.equal(verifySignersChange(args).hardware, false);
});

test("missing, empty and comment-only bases require human enrolment", () => {
  for (const baseSignersText of [undefined, null, "", " \t\n", "# none\n"]) {
    assert.deepEqual(verifySignersChange({ baseSignersText, newSignersText: "", signature: "", principal }),
      { ok: false, principal, error: firstKey });
  }
});

function cli(...args) {
  return spawnSync(process.execPath, [join(__dirname, "../scripts/attest.js"), ...args], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
}

function write(dir, name, text) {
  const file = join(dir, name);
  fs.writeFileSync(file, text);
  return file;
}

test("CLI reports usage errors and digests JSON", t => {
  const file = write(scratch(t), "payload", JSON.stringify(scope, null, 2));
  for (const args of [[], ["unknown"], ["verify"], ["digest", "--payload"], ["sign", "--kind", "receipt", "--payload", file, "--key", "k"]]) {
    assert.equal(cli(...args).status, 2);
  }
  const result = cli("digest", "--payload", file);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, digest(scope) + "\n");
});

test("CLI signs, verifies software signatures and rejects test flags", ssh, t => {
  const dir = withAskpass(t);
  const { keyPath, text } = key(dir, "key");
  const file = write(dir, "payload", JSON.stringify(scope));
  const sig = join(dir, "sig");
  const signArgs = ["sign", "--kind", "scope", "--payload", file, "--key", keyPath];
  const signed = cli(...signArgs, "--out", sig);
  assert.equal(signed.status, 0, signed.stderr);
  assert.equal(cli(...signArgs).stdout, fs.readFileSync(sig, "utf8"));
  const signers = write(dir, "signers", text);
  const args = ["--sig", sig, "--principal", principal];
  for (const command of [["verify", "--payload", file, "--signers", signers], ["verify-signers-change", "--base", signers, "--new", signers]]) {
    const result = cli(...command, ...args);
    assert.equal(result.stdout.trim().split("\n").length, 1);
    if (command[0] === "verify") {
      assert.equal(result.status, 0);
      assert.equal(JSON.parse(result.stdout).hardware, false);
    } else {
      assert.equal(result.status, 1);
      assert.ok(JSON.parse(result.stdout).error);
    }
    for (const flag of ["--allowSoftwareKeysForTest", "--allow-software-keys-for-test"]) {
      assert.equal(cli(...command, ...args, flag, "true").status, 2);
    }
  }
  const missing = cli("verify-signers-change", "--base", join(dir, "absent"), "--new", signers, ...args);
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(missing.stdout).error, firstKey);
});

function uint32(value) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function field(value) {
  const bytes = Buffer.from(value);
  return Buffer.concat([uint32(bytes.length), bytes]);
}

// Synthetic OpenSSH PROTOCOL.u2f fixtures exercise signed presence flags without a physical token.
function securityKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  const pub = Buffer.concat([field(ed), field(raw), field("ssh:")]);
  const text = `${principal} ${ed} ${pub.toString("base64")}\n`;
  function signature(payload, flags) {
    const magic = Buffer.from("SSHSIG");
    const metadata = Buffer.concat([field(NAMESPACE), field(""), field("sha256")]);
    const message = Buffer.concat([magic, metadata, field(sha256(canonical(payload)))]);
    const presence = Buffer.concat([Buffer.from([flags]), uint32(1)]);
    const data = Buffer.concat([sha256("ssh:"), presence, sha256(message)]);
    const signed = Buffer.concat([field(ed), field(cryptoSign(null, data, privateKey)), presence]);
    const blob = Buffer.concat([magic, uint32(1), field(pub), metadata, field(signed)]);
    return `-----BEGIN SSH SIGNATURE-----\n${blob.toString("base64")}\n-----END SSH SIGNATURE-----\n`;
  }
  return { text, signature };
}

test("verification requires signed user presence even on an enrolled sk key", ssh, () => {
  const sk = securityKey();
  const args = { payload: scope, allowedSignersText: sk.text, principal };
  const good = verify({ ...args, signature: sk.signature(scope, 1) });
  assert.equal(good.ok, true, good.error);
  assert.equal(good.hardware, true);
  assert.equal(good.keyType, ed);
  const absent = verify({ ...args, signature: sk.signature(scope, 0) });
  assert.equal(absent.ok, false);
  assert.match(absent.error, /user presence/);
});

test("an enrolled key cannot authorize an unsafe signer entry", ssh, () => {
  const sk = securityKey();
  for (const next of [principal + " ssh-rsa AAAA", sk.text.replace(principal, principal + " no-touch-required")]) {
    const signature = sk.signature(change(sk.text, next), 1);
    const result = verifySignersChange({ baseSignersText: sk.text, newSignersText: next, signature, principal });
    assert.equal(result.ok, false);
    assert.match(result.error, /line 1/);
  }
});

test("CLI verifies a rotation using the old sk key and rejects a new key signing itself in", ssh, t => {
  const dir = scratch(t);
  const old = securityKey(), next = securityKey();
  const payload = change(old.text, next.text);
  const base = write(dir, "base", old.text), proposed = write(dir, "proposed", next.text);
  const args = ["verify-signers-change", "--base", base, "--new", proposed, "--principal", principal, "--sig"];
  const oldSig = write(dir, "old.sig", old.signature(payload, 1));
  const result = cli(...args, oldSig);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(JSON.parse(result.stdout).ok, true);
  assert.equal(cli(...args, write(dir, "new.sig", next.signature(payload, 1))).status, 1);
  const file = write(dir, "payload", JSON.stringify(payload));
  assert.equal(cli("verify", "--payload", file, "--sig", oldSig, "--signers", base, "--principal", principal).status, 0);
});

test("allowed signers refuse certificate authorities", () => {
  const key = "sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29t";
  assert.throws(() => parseAllowedSigners(`ops@example.org cert-authority ${key}`), /cert-authority is forbidden/);
  assert.equal(parseAllowedSigners(`ops@example.org ${key}`).length, 1);
});
