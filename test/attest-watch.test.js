"use strict";

const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { PassThrough } = require("node:stream");
const { spawnSync, spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { setTimeout: delay } = require("node:timers/promises");
const { canonical } = require("../core/attest.js");
const { createWatcher, summary, liveLine } = require("../scripts/attest-watch.js");

const sessionId = "abcdef123456789";
const scope = { kind: "scope", version: 1, sessionId, userRequest: "Review the rollout", decision: "Release?",
  bar: "Safe", outOfScope: "Cost", decisionClass: "other", requiredChecks: ["manual"], paths: ["a", "b"],
  premises: ["Ready"], materialHash: "hash", lineageId: "lineage" };
const check = { kind: "check-evidence", version: 1, sessionId, policyCommit: "c", check: "manual", evidence: "passed", planVersion: 1, planHash: "a".repeat(64), materialHash: "h", lineageId: "l" };
const claims = { kind: "unverified-acceptance", version: 1, sessionId, unverifiedDigest: "d", items: ["claim"] };
let dir, folder, input, output, log, history, cache;
const put = (name, value, mode = 0o600) => {
  const file = path.join(folder, name);
  fs.writeFileSync(file, typeof value === "string" ? value : canonical(value), { mode });
  return file;
};
const watcher = options => createWatcher({ input, output, ...options });
const read = file => fs.readFileSync(file, "utf8");
const calls = () => read(path.join(cache, "calls"));

beforeEach(t => {
  cache = fs.mkdtempSync(path.join(os.tmpdir(), "watch-"));
  dir = path.join(cache, "deliberation", "signoff");
  folder = path.join(dir, sessionId);
  history = path.join(dir, ".watch-history.json");
  fs.mkdirSync(folder, { recursive: true });
  const env = { PATH: cache, XDG_CACHE_HOME: cache, SSH_ASKPASS: "inherited", SSH_ASKPASS_REQUIRE: "force", SSH_AUTH_SOCK: "agent" };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  t.after(() => fs.rmSync(cache, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  fs.writeFileSync(path.join(cache, "calls"), "");
  function stub(name, script) {
    fs.writeFileSync(path.join(cache, name), '#!/bin/sh\nprintf "%s\\n" "' + name + ' $*" >> "$PATH/calls"\n' + script, { mode: 0o700 });
  }
  stub("ssh-keygen", `case "$1" in
    -lf) if test -f "$PATH/hardware"; then echo "256 SHA256:x fake (ED25519-SK)"; else echo "256 SHA256:x fake (ED25519)"; fi ;;
    -y) exit 1 ;;
    -Y) if test -n "$SSH_ASKPASS" && test -x "$SSH_ASKPASS"; then
          echo "got [$("$SSH_ASKPASS" prompt)]" > "$PATH/got"
          if test -f "$PATH/wrong"; then echo "incorrect passphrase supplied to decrypt private key" >&2; exit 255; fi
        fi
        echo "ask=$SSH_ASKPASS require=$SSH_ASKPASS_REQUIRE agent=$SSH_AUTH_SOCK" >> "$PATH/calls"
        /bin/cat "$7" > "$7.sig"
        if test -f "$PATH/replace"; then echo "{}" > "$PATH/deliberation/signoff/abcdef123456789/scope.json"; fi ;;
    *) exit 2 ;;
  esac`);
  stub("zenity", `test ! -f "$PATH/cancel" || exit 1
    if test -f "$PATH/change"; then echo "{}" > "$PATH/deliberation/signoff/abcdef123456789/scope.json"; fi
    case "$1" in --entry) ;; --text-info) /bin/cat > "$PATH/viewer"; exit 0 ;; *) exit 0 ;; esac
    if test -s "$PATH/answers"; then
      IFS= read -r answer < "$PATH/answers"; /bin/sed -i 1d "$PATH/answers"
    else answer="the passphrase"; fi
    echo "$answer"
    case "$answer $*" in "Show everything "*--extra-button=*) exit 1 ;; esac`);
  stub("notify-send", "exit 0");
  input = new PassThrough();
  input.isTTY = true;
  log = "";
  output = Object.assign(new PassThrough(), { isTTY: true, columns: 100 });
  output.on("data", chunk => { log += chunk; });
});

test("newest first, refusal sticks by digest and changed bytes need a new decision", async () => {
  const old = put("scope.json", scope);
  fs.utimesSync(old, 1, 1);
  const file = put("check-evidence-123.json", check);
  const prompts = [];
  const poll = watcher({ confirm: text => { prompts.push(text); return false; } });
  await poll();
  await poll();
  await poll();
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /Attest a check.*Check: manual.*Evidence: passed/s);
  assert.match(prompts[1], /Confirm the scope.*first request of this kind/s);
  assert.ok(!fs.existsSync(history) && !fs.existsSync(file + ".sig"));
  put("scope.json", { ...scope, decision: "Deploy?" });
  await poll();
  assert.match(prompts[2], /Deploy\?/);
  await delay(50);
  assert.equal(calls().match(/signature needed - check-evidence/g).length, 1);
  assert.doesNotMatch(calls(), /ssh-keygen/);
});

test("terminal shows the scope, defaults to no, signs exact bytes and remembers each kind privately", async () => {
  const file = put("scope.json", scope);
  const poll = watcher();
  const pending = poll();
  assert.match(log, /Sign this\? \[y\/N\]/);
  input.write("y\n");
  await pending;
  assert.equal(read(file + ".sig"), canonical(scope));
  assert.equal(fs.statSync(history).mode & 0o777, 0o600);
  assert.ok(calls().includes(path.join(os.homedir(), ".deliberation-signing/deliberation_sk")));
  assert.match(calls(), /ask= require=never agent=\n/);
  const second = put("claims.json", claims);
  const no = poll();
  input.write("\n");
  await no;
  assert.ok(!fs.existsSync(second + ".sig"));
  await watcher({ confirm: () => true })();
  assert.deepEqual(JSON.parse(read(history)), { scope, "unverified-acceptance": claims });
  assert.match(log, /Accept unverified claims.*claim/s);
});

test("wrapped summary escapes terminal controls and compares all scope fields", () => {
  const text = summary({ ...scope, userRequest: "x".repeat(90) + "\x1b[2J", paths: ["b", "c"] },
    { ...scope, decision: "other", bar: "other", decisionClass: "other2", requiredChecks: [], premises: [] }, 40);
  for (const label of ["Decision", "Bar", "Decision class", "User's request", "Required checks", "Premises"]) {
    assert.ok(text.includes(label + " changed"));
  }
  assert.match(text, /Out of scope: Cost.*Reviewed paths \(2\).*\+ c\n- a/s);
  assert.ok(!text.includes("\x1b") && text.split("\n").every(line => line.length <= 40));
});

test("a check-run request names the command, tree, plan and policy before the engine may run it", () => {
  const run = { kind: "check-run", version: 1, sessionId, policyCommit: "c1", check: "test", argv: ["npm", "run", "check"],
    tree: "t1", materialHash: "h", planVersion: 2, planHash: "b".repeat(64), nonce: "n" };
  assert.doesNotThrow(() => canonical(run));
  const text = summary(run, undefined, 100);
  assert.match(text, /^Allow the engine to run a check\n/);
  assert.match(text, /Check: test.*Command \(3\)\n  - npm\n  - run\n  - check/s);
  for (const line of ["Policy commit: c1", "Reviewed tree: t1", "Plan version: 2", "Plan hash: " + "b".repeat(64)]) assert.ok(text.includes(line), line);
});

test("invalid files are reported once and links, receipts and existing signatures never reach the prompt", async () => {
  const other = path.join(cache, "outside");
  fs.writeFileSync(other, canonical(scope), { mode: 0o600 });
  fs.symlinkSync(other, path.join(folder, "link.json"));
  fs.symlinkSync(cache, path.join(dir, "escape"));
  fs.mkdirSync(path.join(folder, "dir.json"));
  put("public.json", scope, 0o644);
  put("broken.json", "{");
  put("space.json", canonical(scope) + "\n");
  put("unexpected.json", '{"kind":"attestation"}');
  put("mismatch.json", { ...scope, sessionId: "other" });
  put("receipt.json", '{"kind":"receipt"}');
  put("signed.json", scope);
  put("signed.json.sig", "signature");
  let asked = false;
  const poll = watcher({ confirm: () => { asked = true; return true; } });
  await poll();
  await poll();
  for (const name of ["link", "escape", "dir.json", "public", "broken", "space", "unexpected", "mismatch"]) {
    assert.equal(log.split("/" + name).length, 2, log);
  }
  assert.equal(asked, false);
  assert.doesNotMatch(log, /receipt|signed/);
  assert.equal(calls(), "");
});

test("replacing the payload during confirmation cancels signing", async () => {
  const file = put("scope.json", scope);
  await watcher({ confirm: () => { put("scope.json", { ...scope, paths: [] }); return true; } })();
  assert.match(log, /changed before signing/);
  assert.doesNotMatch(calls(), /ssh-keygen/);
  assert.equal(fs.existsSync(file + ".sig"), false);
});

test("replacement during ssh-keygen cannot receive a signature or update history", async () => {
  fs.writeFileSync(path.join(cache, "replace"), "");
  const file = put("scope.json", scope);
  await watcher({ confirm: () => true })();
  assert.match(calls(), /ssh-keygen -Y sign/);
  assert.ok(!fs.existsSync(file + ".sig") && !fs.existsSync(history));
});

test("popup truncates long evidence while the terminal retains the full text", async () => {
  const evidence = "e".repeat(3000) + "FINAL";
  put("check.json", { ...check, evidence });
  await watcher({ popup: true })();
  assert.ok(log.replaceAll("\n", "").includes(evidence));
  assert.match(calls(), /zenity --entry.*--extra-button=Show everything.*shortened.*What changed/s);
  assert.doesNotMatch(calls(), /e{2000}/);
});

test("popup cancellation and missing zenity fall back safely", async () => {
  const file = put("scope.json", scope);
  fs.writeFileSync(path.join(cache, "cancel"), "");
  await watcher({ popup: true })();
  assert.match(calls(), /zenity --entry --hide-text.*Session abcdef/s);
  assert.equal(fs.existsSync(file + ".sig"), false);
  fs.unlinkSync(path.join(cache, "zenity"));
  const pending = watcher({ popup: true })();
  await delay(50);
  assert.match(log, /zenity unavailable.*Sign this/s);
  input.write("y\n");
  await pending;
  assert.equal(read(file + ".sig"), canonical(scope));
});

const answers = (...lines) => fs.writeFileSync(path.join(cache, "answers"), lines.join("\n") + "\n");
const flag = name => fs.writeFileSync(path.join(cache, name), "");

test("one popup shows the request and takes the passphrase, which goes to ssh-keygen over a pipe only", async () => {
  const file = put("scope.json", { ...scope, userRequest: "my_table <b>x</b> \\n" });
  answers(" pa ss\\_w ");
  await watcher({ popup: true })();
  assert.equal(read(file + ".sig"), canonical({ ...scope, userRequest: "my_table <b>x</b> \\n" }));
  assert.equal(read(path.join(cache, "got")), "got [ pa ss\\_w ]\n");
  assert.ok(!calls().includes("pa ss") && !log.includes("pa ss"));
  assert.ok(calls().includes("my__table <b>x</b> \\\\n"), "marks that Zenity would read are doubled");
  assert.doesNotMatch(calls(), /zenity --question/);
  assert.match(calls(), /ask=\S*askpass-stdin\.sh require=force agent=\n/);
});

test("the popup asks again after a wrong passphrase and gives up after three", async () => {
  const file = put("scope.json", scope);
  flag("wrong");
  await watcher({ popup: true })();
  assert.equal(calls().match(/zenity --entry/g).length, 3);
  assert.match(calls(), /Wrong passphrase, 2 tries left.*Wrong passphrase, one try left/s);
  assert.match(log, /Wrong passphrase three times, nothing was signed/);
  assert.ok(!fs.existsSync(file + ".sig") && !fs.existsSync(history));
});

test("a request that changes while the popup is open is not signed", async () => {
  const file = put("scope.json", scope);
  flag("change");
  await watcher({ popup: true })();
  assert.match(log, /Unsupported signing kind|changed before signing/);
  assert.doesNotMatch(calls(), /-Y sign/, "ssh-keygen is never asked to sign");
  assert.ok(!fs.existsSync(file + ".sig") && !fs.existsSync(history));
});

test("what is typed into the terminal while the popup is open is dropped, and Ctrl-C still works", async t => {
  put("scope.json", scope);
  answers("secret");
  const modes = [];
  input.setRawMode = on => { modes.push(on); if (on) input.write("typed here"); };
  t.after(() => { delete input.setRawMode; });
  await watcher({ popup: true })();
  assert.deepEqual(modes, [true, false]);
  assert.equal(input.read(), null, "nothing is left for the next prompt");
  assert.equal(input.listenerCount("data"), 0);

  put("other.json", { ...scope, decision: "other" });
  let stopped = 0;
  const stop = () => { stopped++; };
  process.once("SIGINT", stop);
  t.after(() => process.off("SIGINT", stop));
  input.setRawMode = on => { if (on) input.write("\x03"); };
  await watcher({ popup: true })();
  await delay(50);
  assert.equal(stopped, 1);
  assert.ok(!fs.existsSync(path.join(path.dirname(history), scope.sessionId, "other.json.sig")));
});

test("an empty passphrase signs nothing and is not asked again", async () => {
  const file = put("scope.json", scope);
  answers("");
  const poll = watcher({ popup: true });
  await poll();
  await poll();
  assert.equal(calls().match(/zenity --entry/g).length, 1);
  assert.doesNotMatch(calls(), /-Y sign/);
  assert.equal(fs.existsSync(file + ".sig"), false);
});

test("Show everything opens the whole request and comes back to the question", async () => {
  const file = put("scope.json", { ...scope, paths: Array.from({ length: 60 }, (_, i) => "src/" + i) });
  answers("Show everything", "secret");
  await watcher({ popup: true })();
  assert.match(calls(), /zenity --entry.*shortened.*zenity --text-info.*zenity --entry/s);
  assert.doesNotMatch(calls(), /src\/40/);
  assert.match(read(path.join(cache, "viewer")), /Reviewed paths \(60\)[^]*src\/40\n[^]*What changed since you last signed/);
  assert.equal(read(path.join(cache, "got")), "got [secret]\n");
  assert.ok(fs.existsSync(file + ".sig"));
});

test("a short request has no Show everything, so a passphrase with these words is a passphrase", async () => {
  const file = put("scope.json", scope);
  answers("Show everything");
  await watcher({ popup: true })();
  assert.doesNotMatch(calls(), /extra-button|text-info/);
  assert.equal(read(path.join(cache, "got")), "got [Show everything]\n");
  assert.ok(fs.existsSync(file + ".sig"));
});

test("a hardware key keeps the yes or no popup and is asked for by ssh-keygen itself", async () => {
  const file = put("scope.json", scope);
  flag("hardware");
  await watcher({ popup: true })();
  assert.match(calls(), /zenity --question --no-markup/);
  assert.doesNotMatch(calls(), /zenity --entry/);
  assert.match(calls(), /ask= require=never agent=\n/);
  assert.ok(fs.existsSync(file + ".sig"));
});

test("a request that changes while ssh-keygen signs for the popup gets no signature", async () => {
  const file = put("scope.json", scope);
  flag("replace");
  await watcher({ popup: true })();
  assert.match(log, /Request changed while signing|Unsupported signing kind/);
  assert.ok(!fs.existsSync(file + ".sig") && !fs.existsSync(history));
});

test("watch CLI refuses piped consent and only uses explicit popup askpass without a TTY", async t => {
  const file = put("scope.json", scope);
  const args = ["scripts/attest.js", "watch", "--dir", dir, "--key", "my key", "--popup"];
  const stderr = path.join(cache, "stderr");
  const fd = fs.openSync(stderr, "w");
  const consent = path.join(cache, "consent");
  fs.writeFileSync(consent, "y\n");
  const stdin = fs.openSync(consent, "r");
  const no = spawnSync(process.execPath, args, { stdio: [stdin, "ignore", fd], timeout: 2000 });
  fs.closeSync(stdin);
  fs.closeSync(fd);
  assert.ifError(no.error);
  assert.equal(no.status, 2);
  assert.match(read(stderr), /terminal is required/);
  const child = spawn(process.execPath, [...args, "--askpass", "/my/askpass"], { stdio: "ignore" });
  t.after(() => child.kill());
  for (let n = 0; n < 100 && !fs.existsSync(history); n++) await delay(20);
  if (child.exitCode === null) {
    child.kill();
    await once(child, "exit");
  }
  assert.equal(read(file + ".sig"), canonical(scope));
  assert.match(calls(), /-lf my key.*ask=\/my\/askpass require=force agent=\n/s);
});

test("live rows expire, redraw, alert once per slow step and report each terminal outcome once", async () => {
  let time = Date.now();
  const p = { sessionId, status: "await_peers", step: "reviewing", round: 1, maxRounds: 5, reviewer: "GPT",
    expectedMs: { low: 60000, high: 600000 }, updatedAt: new Date(time), stepStartedAt: new Date(time - 378000) };
  const poll = watcher({ now: () => time });
  const file = put("progress.json", JSON.stringify(p));
  assert.equal(liveLine(p, time).line, "Round 1/5 · GPT reviewing · 6m 18s (usually 1-10 min)");
  await poll();
  time += 522000;
  await poll();
  assert.doesNotMatch(log, /slower/);
  time += 1000;
  await poll();
  await poll();
  assert.match(log, /\x1b\[1A.*slower than usual/s);
  fs.utimesSync(file, 1, 1);
  log = "";
  await poll();
  assert.doesNotMatch(log, /Round/);
  for (const status of ["converged", "unresolved", "stopped"]) {
    const session = path.join(dir, status);
    fs.mkdirSync(session);
    fs.writeFileSync(path.join(session, "progress.json"), JSON.stringify({ ...p, sessionId: status, status,
      progressLines: ["Final " + status, "Done"] }), { mode: 0o600 });
  }
  await poll();
  await poll();
  await delay(50);
  assert.equal(calls().match(/slower than usual/g).length, 1);
  for (const status of ["converged", "unresolved", "stopped"]) {
    assert.equal(log.split("Final " + status + "\nDone").length, 2);
    assert.equal(calls().split("review finished - " + status).length, 2);
  }
});

test("a revised scope keeps the old signature separately and prompts with the saved path diff", async () => {
  const { request } = require("../core/signing.js");
  const file = request(sessionId, scope, {}).payloadPath;
  const poll = watcher({ confirm: () => true });
  await poll();
  request(sessionId, scope, {});
  assert.equal(read(file + ".sig"), canonical(scope));
  const next = { ...scope, paths: ["a", "c"] };
  request(sessionId, next, {});
  await poll();
  assert.match(log, /\+ c\n- b/);
  assert.equal(read(file + ".sig"), canonical(next));
  const archived = fs.readdirSync(folder).find(name => name.startsWith("scope.json.sig."));
  assert.equal(read(path.join(folder, archived)), canonical(scope));
});

test("ongoing confirmation leaves multiple sessions live and missing notifications are harmless", async () => {
  fs.unlinkSync(path.join(cache, "notify-send"));
  const time = Date.now();
  const p = { sessionId, status: "await_peers", step: "reviewing", round: 1, maxRounds: 5, reviewer: "GPT",
    updatedAt: new Date(time), stepStartedAt: new Date(time) };
  put("progress.json", JSON.stringify(p));
  fs.mkdirSync(path.join(dir, "second"));
  fs.writeFileSync(path.join(dir, "second", "progress.json"), JSON.stringify({ ...p, sessionId: "second" }), { mode: 0o600 });
  put("scope.json", scope);
  const poll = watcher();
  const pending = poll();
  log = "";
  poll();
  assert.match(log, /\x1b\[2A.*abcdef12 · Round.*second · Round.*Sign this/s);
  input.write("n\n");
  await pending;
  assert.equal(fs.existsSync(history), false);
});
