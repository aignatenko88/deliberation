"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { homedir } = require("node:os");
const { execFile } = require("node:child_process");
const readline = require("node:readline");
const { canonical, digest, probeKey, sign } = require("../core/attest.js");
const { DEFAULT_KEY, writePrivate } = require("../core/signing.js");
const { resolveSignoffDir } = require("../core/paths.js");

const titles = {
  scope: "Confirm the scope of a review",
  "unverified-acceptance": "Accept unverified claims",
  "check-evidence": "Attest a check",
  "check-run": "Allow the engine to run a check",
};
const labels = {
  decision: "Decision", bar: "Bar", outOfScope: "Out of scope", decisionClass: "Decision class",
  userRequest: "User's request", paths: "Reviewed paths", requiredChecks: "Required checks", premises: "Premises",
  items: "Items", check: "Check", evidence: "Evidence", materialHash: "Material hash",
  planVersion: "Plan version", planHash: "Plan hash", policyCommit: "Policy commit", argv: "Command", tree: "Reviewed tree",
  lineageId: "Lineage", unverifiedDigest: "Claims digest",
};

function clean(value) {
  return String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, c => {
    const escaped = JSON.stringify(c).slice(1, -1);
    return escaped === c ? "\\u" + c.codePointAt(0).toString(16).padStart(4, "0") : escaped;
  });
}

function wrap(line, width) {
  const rows = [];
  while (line.length > width) {
    const space = line.lastIndexOf(" ", width);
    const end = space > 0 ? space : width - Number(line.codePointAt(width - 1) > 0xffff);
    rows.push(line.slice(0, end));
    line = line.slice(end + Number(space > 0));
  }
  return [...rows, line].join("\n");
}

function changes(payload, previous) {
  if (!previous) return ["first request of this kind"];
  const lines = [];
  for (const [key, label] of Object.entries(labels)) {
    if (JSON.stringify(previous[key]) === JSON.stringify(payload[key])) continue;
    if (key === "paths" && Array.isArray(previous.paths)) {
      const before = new Set(previous.paths), after = new Set(payload.paths);
      for (const file of after) if (!before.has(file)) lines.push("+ " + clean(file));
      for (const file of before) if (!after.has(file)) lines.push("- " + clean(file));
    } else lines.push(label + " changed");
  }
  return lines.length ? lines : ["No listed fields changed"];
}

function summary(payload, previous, width = 80) {
  const lines = [titles[payload.kind], "Session " + clean(payload.sessionId).slice(0, 12)];
  const fields = new Set([...Object.keys(labels), ...Object.keys(payload)]);
  const show = value => clean(typeof value === "string" ? value : JSON.stringify(value));
  for (const key of fields) {
    if (!Object.hasOwn(payload, key) || ["version", "kind", "sessionId"].includes(key)) continue;
    const value = payload[key], label = Object.hasOwn(labels, key) ? labels[key] : clean(key);
    if (Array.isArray(value)) lines.push(label + " (" + value.length + ")", ...value.map(v => "  - " + show(v)));
    else lines.push(label + ": " + show(value));
  }
  lines.push("", "What changed since you last signed", ...changes(payload, previous));
  return lines.map(line => wrap(line, Math.max(10, width))).join("\n");
}

function privateFile(root, file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || fs.realpathSync(file) !== file || !file.startsWith(root + path.sep)) {
    throw new Error("Expected a regular file inside the signing directory");
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    if (stat.dev !== opened.dev || stat.ino !== opened.ino || !opened.isFile()) throw new Error("File changed");
    if ((opened.mode & 0o077) || (process.getuid && opened.uid !== process.getuid())) throw new Error("Expected owner-only permissions");
    const bytes = fs.readFileSync(fd);
    return { bytes, value: JSON.parse(bytes.toString("utf8")), mtime: opened.mtimeMs };
  } finally { fs.closeSync(fd); }
}

function request(root, file) {
  if (fs.lstatSync(file + ".sig", { throwIfNoEntry: false })) return;
  const { bytes, value, mtime } = privateFile(root, file);
  if (value?.kind === "receipt") return;
  if (!Object.hasOwn(titles, value?.kind)) throw new Error("Unsupported signing kind");
  if (!bytes.equals(Buffer.from(canonical(value)))) throw new Error("Noncanonical payload");
  const session = path.basename(path.dirname(file));
  if (value.sessionId !== undefined && value.sessionId !== session) throw new Error("Session mismatch");
  return { file, payload: value, id: digest(value), mtime, session };
}

function notify(message) {
  execFile("notify-send", ["Deliberation: " + message], { timeout: 5000 }, () => {});
}

function liveLine(p, now) {
  const elapsed = Math.max(0, now - Date.parse(p.stepStartedAt));
  const seconds = Math.floor(elapsed / 1000);
  const { low, high } = p.expectedMs || {};
  const timed = Number.isFinite(low) && low >= 0 && Number.isFinite(high) && high >= low && high > 0;
  const slow = timed && elapsed > high * 1.5;
  const unit = high >= 60000 ? 60000 : 1000;
  const range = timed ? ` (usually ${Math.ceil(low / unit)}-${Math.ceil(high / unit)} ${unit === 60000 ? "min" : "s"})` : "";
  const steps = {
    framing: p.reviewer + " framing", reviewing: p.reviewer + " reviewing", fresh: p.reviewer + " reviewing (fresh)",
    processing: "Processing reviews", await_blind: "Host reviewing", await_peers: "Waiting for reviewers",
    await_fresh: "Waiting for fresh review", await_adjudication: "Host adjudicating", await_revision: "Host revising",
  };
  const step = Object.hasOwn(steps, p.step) ? steps[p.step] : p.step;
  const text = `Round ${p.round}/${p.maxRounds} · ${step} · ${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return { slow, line: clean(text) + (slow ? " (slower than usual)" : range) };
}

const ALL = "Show everything";
const POPUP_COLUMNS = 84;
/** What fits into one window: the start and the end of a long request, which has the changes. @param {string} text */
function popupText(text) {
  const lines = text.split("\n");
  if (text.length <= 2400 && lines.length <= 26) return { shown: text, long: false };
  const start = lines.slice(0, 17).join("\n").slice(0, 1800), end = lines.slice(-7).join("\n").slice(-500);
  return { shown: `${start}\n\n… shortened, press "${ALL}" …\n\n${end}`, long: true };
}

/** Zenity reads backslash escapes and takes an underscore for a shortcut mark in this kind of window. */
const entryText = text => text.replace(/[\\_]/g, c => c + c);

/** @param {string[]} args @param {AbortSignal} signal @param {string} [stdin] @returns {Promise<{code:number|string, out:string}>} */
function zenity(args, signal, stdin) {
  return new Promise(resolve => {
    const child = execFile("zenity", args, { encoding: "utf8", signal }, (error, out) => resolve({ code: error ? error.code ?? 1 : 0, out }));
    child.stdin.on("error", () => {});
    child.stdin.end(stdin ?? "");
  });
}

function createWatcher({ dir = resolveSignoffDir(), key = DEFAULT_KEY, popup, askpass, input = process.stdin,
  output = process.stdout, now = Date.now, confirm }) {
  if (!input.isTTY && !(popup && askpass)) throw new Error("A terminal is required unless using --popup with --askpass");
  const keyPath = key.startsWith("~/") ? path.join(homedir(), key.slice(2)) : key;
  const inPopup = !!popup && !askpass && !!input.isTTY;
  const seen = new Set(), declined = new Set();
  let rows = 0, pending, prompt;
  function clear() {
    if (!output.isTTY) return;
    if (rows) readline.moveCursor(output, 0, -rows);
    readline.cursorTo(output, 0);
    readline.clearScreenDown(output);
    rows = 0;
  }

  function write(line) {
    if (rows || prompt) clear();
    output.write(line + "\n");
  }

  function once(id, action) {
    if (seen.has(id)) return;
    seen.add(id);
    action();
  }

  async function ask(text) {
    if (confirm) return confirm(text);
    const usePopup = popup;
    if (usePopup) {
      const preview = text.length > 2400
        ? text.slice(0, 1800) + "\n… See the full request in the signing window …\n" + text.slice(-500) : text;
      const error = await new Promise(resolve => execFile("zenity", ["--question", "--no-markup", "--default-cancel",
        "--title=Deliberation", "--text=" + preview + "\n\nSign this?"], error => resolve(error)));
      if (!error) return true;
      if (error.code !== "ENOENT") return false;
      popup = false;
      write("zenity unavailable, falling back to the terminal.");
    }
    if (!input.isTTY) throw new Error("A terminal is required");
    clear();
    return new Promise(resolve => {
      prompt = readline.createInterface({ input, output, terminal: true });
      prompt.setPrompt("Sign this? [y/N] ");
      prompt.once("line", answer => {
        resolve(/^y(es)?$/i.test(answer.trim()));
        rows = 0;
        prompt.close();
      });
      prompt.once("close", () => { prompt = undefined; resolve(false); });
      if (usePopup || inPopup) prompt.prompt();
    });
  }

  /**
   * Discard what is typed into the terminal while a popup is open: a passphrase typed into the
   * wrong window must not be echoed or left for the shell.
   * @template T @param {(signal:AbortSignal) => Promise<T>} open @returns {Promise<T>}
   */
  async function withoutEcho(open) {
    const stop = new AbortController();
    const restore = () => { input.off("data", typed); input.setRawMode?.(false); input.pause(); };
    const typed = (/** @type {unknown} */ data) => {
      if (!String(data).includes("\x03")) return;
      restore();
      stop.abort();
      process.kill(process.pid, "SIGINT");
    };
    input.setRawMode?.(true);
    input.on("data", typed);
    input.resume();
    try { return await open(stop.signal); } finally { restore(); }
  }

  /**
   * One window with the request and the passphrase. Resolves to the signature, null for "do not sign",
   * or undefined when this way is not available and the other one has to ask. `unchanged` throws when
   * the request is no longer the one shown.
   */
  async function signInPopup(text, payload, unchanged, signal) {
    if (probeKey(keyPath).hardware) return undefined;
    const { shown, long } = popupText(text);
    for (let left = 3, hint = ""; left > 0;) {
      const { code: exit, out } = await zenity(["--entry", "--hide-text", "--title=Deliberation signature", "--width=640",
        "--ok-label=Sign", "--cancel-label=Do not sign", ...(long ? ["--extra-button=" + ALL] : []),
        "--text=" + entryText(shown + "\n\n" + hint + "Passphrase of your signing key:")], signal);
      if (exit === "ENOENT") {
        popup = false;
        write("zenity unavailable, falling back to the terminal.");
        return undefined;
      }
      const answer = out.replace(/\r?\n$/, "");
      if (long && exit !== 0 && answer === ALL) {
        await zenity(["--text-info", "--title=Deliberation request", "--width=800", "--height=700", "--ok-label=Back", "--cancel-label=Close"], signal, text);
        continue;
      }
      if (exit !== 0 || !answer) return null;
      unchanged();
      try {
        return sign({ payload, keyPath, passphrase: answer });
      } catch (error) {
        if (!error.wrongPassphrase) throw error;
        left--;
        hint = "Wrong passphrase, " + (left === 1 ? "one try" : left + " tries") + " left.\n";
      }
    }
    throw new Error("Wrong passphrase three times, nothing was signed");
  }

  async function handle(root, item) {
    const { payload, file, id, session } = item;
    const historyFile = path.join(root, ".watch-history.json");
    let history = {};
    try { history = privateFile(root, historyFile).value; }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    const shownRequest = { sessionId: session, ...payload };
    const text = summary(shownRequest, history[payload.kind], output.columns);
    write(text);
    const unchanged = (when = "before") => {
      if (request(root, file)?.id !== id) throw new Error("Request changed " + when + " signing");
    };
    let signature = inPopup && popup && !confirm
      ? await withoutEcho(signal => signInPopup(summary(shownRequest, history[payload.kind], POPUP_COLUMNS), payload, unchanged, signal)) : undefined;
    if (signature === null || (signature === undefined && !await ask(text))) {
      declined.add(id);
      return;
    }
    if (signature === undefined) {
      unchanged();
      clear();
      signature = sign({ payload, keyPath, askpass: input.isTTY ? null : askpass });
    } else clear();
    unchanged("while");
    fs.writeFileSync(file + ".sig", signature, { flag: "wx", mode: 0o600 });
    writePrivate(historyFile, JSON.stringify({ ...history, [payload.kind]: payload }));
    write("Signed " + clean(file));
  }

  function progress(root, file, lines) {
    const { value: p, mtime } = privateFile(root, file);
    const time = now();
    if (mtime < time - 7200000 || Date.parse(p.updatedAt) < time - 7200000) return;
    const session = path.basename(path.dirname(file));
    if (p.sessionId !== session) throw new Error("Session mismatch");
    if (["converged", "unresolved", "stopped"].includes(p.status)) {
      once("done:" + session, () => {
        for (const line of p.progressLines || []) write(clean(line));
        notify("review finished - " + p.status);
      });
      return;
    }
    const { slow, line } = liveLine(p, time);
    if (slow) once(session + ":" + p.round + ":" + p.step + ":" + p.stepStartedAt, () => notify("slower than usual - " + clean(p.reviewer)));
    lines.push(clean(session).slice(0, 8) + " · " + line);
  }

  function poll() {
    if (rows || prompt) clear();
    const lines = [], queue = [];
    const report = (file, error) => once(file + error.message, () => write(clean(file + ": " + error.message)));
    try {
      const root = fs.realpathSync(dir);
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        const folder = path.join(root, entry.name);
        if (entry.isSymbolicLink()) report(folder, new Error("Skipping symbolic link"));
        if (!entry.isDirectory()) continue;
        try {
          for (const name of fs.readdirSync(folder)) {
            if (!name.endsWith(".json") || name === "receipt.json") continue;
            const file = path.join(folder, name);
            try {
              if (name === "progress.json") progress(root, file, lines);
              else {
                const item = request(root, file);
                if (item && !declined.has(item.id)) queue.push(item);
              }
            } catch (error) { report(file, error); }
          }
        } catch (error) { report(folder, error); }
      }
      queue.sort((a, b) => b.mtime - a.mtime);
      for (const item of queue) once(item.id, () => notify("signature needed - " + item.payload.kind));
      if (!pending && queue.length) {
        pending = handle(root, queue[0]).catch(error => {
          declined.add(queue[0].id);
          report(queue[0].file, error);
        }).finally(() => { pending = undefined; });
      }
    } catch (error) { if (error.code !== "ENOENT") report(dir, error); }
    for (const line of lines) output.write(line.slice(0, (output.columns || 120) - 1) + "\n");
    if (output.isTTY) rows = lines.length;
    if (prompt) prompt.prompt(true);
    return pending;
  }
  return poll;
}

function watch(options) {
  const poll = createWatcher(options);
  poll();
  setInterval(poll, 2000);
}

module.exports = { watch, createWatcher, liveLine, summary };
