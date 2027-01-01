// review.js - the review itself, before the capture that shows how it ran: what happens now and
// for how long, the signature the user owes, each finding with what became of it, and why a run
// is not signed off. The words are those of the band and the chat. `reviewFacts` is pure, so
// node tests import it.

import { h, put, num, fmtMs, voiceLabels } from "./dom.js";

const many = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const list = (v) => (Array.isArray(v) ? v : []);
const start = (text) => text.charAt(0).toUpperCase() + text.slice(1);

/** What the reviewers look at in this round. */
const reading = ({ round, findings }) => round > 1 && findings.some((f) => f.action === "accept" && f.round < round) ? ["check", "the changes"] : ["read", `the plan${round > 1 ? " again" : ""}`];

/** Each step as one sentence. `who` reads, `host` decides, `verb` gets its ending from how many read. */
const STEPS = {
  framing: ({ who, verb }) => `${who} ${verb("frame")} the question`,
  reviewing: (p) => { const [does, what] = reading(p); return `${p.who} ${p.verb(does)} ${what}`; },
  fresh: ({ who, verb }) => `${who} ${verb("make")} a fresh review`,
  processing: ({ host }) => `${host} reads the replies`,
  checking: () => "A required check runs",
  await_blind: ({ host }) => `${host} writes its own assessment`,
  await_peers: ({ host, who }) => `${host} sends the plan to ${who}`,
  await_adjudication: ({ host, unruled }) => (unruled ? `${host} checks ${many(unruled, "problem")}` : `${host} checks the replies`),
  await_revision: ({ host, fixes, round }) => (fixes ? `${host} makes ${fixes} fix${fixes === 1 ? "" : "es"}` : `${host} prepares round ${round + 1}`),
  await_fresh: () => "A fresh review comes next",
  converged: ({ conditions }) => (conditions ? `Agreed with ${many(conditions, "condition")}` : "Agreed"),
  unresolved: ({ open }) => (open ? `${many(open, "point")} open` : "No agreement"),
  stopped: ({ open }) => (open ? `${many(open, "point")} open` : "No agreement"),
};
const SIGNATURES = {
  scope: "Confirm the scope",
  "unverified-acceptance": "Accept the unverified claims",
  "check-run": "Allow a check to run",
  "check-evidence": "Confirm a check that you did",
};
const RULINGS = { accept: "accepted", dismiss: "rejected", defer: "postponed", condition: "condition" };
const ENDED = new Set(["converged", "unresolved", "stopped"]);

const peersOf = (run) => Object.values(run.calls || {}).filter((c) => c.role === "peer");
/** A name for everybody who found something or was asked. */
const namesOf = (run, findings) => voiceLabels([...findings.map((f) => f.source), ...peersOf(run).map((c) => c.provider)].filter((id) => id && id !== "host").map(String));

/** Who failed in the last round that was asked. A later try that worked counts. */
function missingOf(run, names) {
  const peers = peersOf(run), round = Math.max(0, ...peers.map((c) => c.round || 1));
  const last = new Map(peers.filter((c) => (c.round || 1) === round).map((c) => [c.provider, c]));
  return [...last.values()].filter((c) => c.isError).map((c) => `${names.get(c.provider)} did not reply in round ${round}${c.errorKind ? ` (${c.errorKind})` : ""}.`);
}

/** What happens now, or how it ended, as one sentence. */
function stepOf(p, findings, host) {
  if (!Object.hasOwn(STEPS, p.step)) return String(p.step || "");
  const count = (is) => findings.filter(is).length;
  return STEPS[p.step]({
    who: p.reviewer ? start(p.reviewer) : "The reviewer", verb: (word) => (p.reviewers > 1 ? word : `${word}s`), host, round: num(p.round) ?? 1, findings,
    open: count((f) => f.open), conditions: count((f) => f.action === "condition"), unruled: count((f) => !f.action), fixes: count((f) => f.open && f.action === "accept"),
  });
}

/** Since when something runs, or how long it took. Null when nobody knows. */
const since = (from, to) => (num(from) === null ? null : Math.max(0, to - from));

function timesOf(run, p, now, isOver) {
  const step = isOver ? null : since(p.stepStartedAt, now), total = since(run.startedAt, isOver ? num(run.endedAt) ?? num(run.lastAt) ?? now : now);
  return [`Round ${num(p.round) ?? 1}${p.mode === "signoff" ? ", sign-off" : ""}`, step !== null && `Step ${fmtMs(step)}`, total !== null && `Total ${fmtMs(total)}`].filter(Boolean).join(" · ");
}

/** Only a step that takes much longer than before is worth a word. */
function slowOf(p, now, isOver) {
  const { low, high } = p.usualMs || {};
  if (isOver || !(num(high) > 0) || !(since(p.stepStartedAt, now) > high * 1.5)) return null;
  return `Slower than usual (${low === high ? "" : `${fmtMs(low)} to `}${fmtMs(high)})`;
}

/** Open points first, then what became of the others. */
function countsOf(findings) {
  if (!findings.length) return null;
  const settled = Object.entries(RULINGS).map(([action, word]) => [findings.filter((f) => !f.open && f.action === action).length, word]).filter(([n]) => n);
  return [`${findings.filter((f) => f.open).length} open`, ...settled.map(([n, word]) => (word === "condition" ? many(n, word) : `${n} ${word}`))].join(" · ");
}

function rulingOf(f, host, ended) {
  if (!f.action) return ended ? "No decision" : `Waits for ${host}`;
  return start(RULINGS[f.action] || f.action) + (f.unconfirmed ? ", reviewer has not confirmed" : f.open && ended ? ", still open" : "");
}

/**
 * The panel's content for one run, or null when the run recorded none (an older run, or not
 * a step-by-step consensus run).
 * @param {any} run @param {number} now
 */
export function reviewFacts(run, now) {
  const p = run && run.progress;
  if (!p) return null;
  const ended = ENDED.has(p.step);
  // A run whose server is gone has no current step and can take no signature. run_end does not
  // say so: an agreed sign-off still waits for signatures, and a late finding can reopen it.
  const gone = run.live === false || run.status === "abandoned", isOver = ended || gone;
  const raw = list(p.findings), names = namesOf(run, raw), host = p.host || "Claude";
  const findings = raw.map((f) => ({ ...f, who: f.source === "host" ? host : names.get(f.source) || "A reviewer", ruling: rulingOf(f, host, ended) }));
  return {
    step: gone && !ended ? "The review was interrupted" : stepOf(p, raw, host),
    times: timesOf(run, p, now, isOver),
    slow: slowOf(p, now, isOver),
    missing: missingOf(run, names),
    waiting: gone ? [] : list(p.waiting).map((w) => ({ label: SIGNATURES[w.kind] || w.kind, command: w.signCommand || null })),
    counts: countsOf(raw),
    findings: [...findings.filter((f) => f.open), ...findings.filter((f) => !f.open)],
    reasons: list(p.reasons),
  };
}

function copyButton(text) {
  const button = h("button", { type: "button", class: "key", onclick: async () => {
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Select the text to copy";
    }
  } }, "Copy");
  return button;
}

/** @param {any} ctx */
export function createReview(ctx) {
  const el = h("section", { class: "review", "aria-label": "Review", hidden: true });
  const head = h("div", { class: "review-head" });
  const body = h("div", { class: "review-body" });
  el.append(head, body);
  let shown = null;
  return {
    el,
    /** The head follows the clock; the body is rebuilt only on new facts, so a selection or a click in it survives. */
    update(run, now) {
      const f = reviewFacts(run, now);
      el.hidden = !f;
      if (!f) return;
      put(head,
        h("h2", { class: "review-step" }, f.step),
        h("p", { class: "review-time" }, f.times),
        f.slow ? h("p", { class: "review-time is-slow" }, f.slow) : null);
      const key = JSON.stringify([f.waiting, f.findings, f.reasons, f.missing, f.counts, ctx.captureMode()]);
      if (key === shown) return;
      shown = key;
      put(body,
        f.waiting.map((w) => h("div", { class: "review-sign", role: "status" },
          h("p", { class: "review-sign-label" }, `Your signature is needed: ${w.label}`),
          w.command
            ? [h("pre", { class: "payload", tabindex: "0" }, w.command), copyButton(w.command)]
            : h("p", { class: "absent" }, "Copy the command from the Claude Code session. This page cannot show it exactly."),
          h("p", { class: "hint" }, "Check the request, run the command in your own terminal, then tell Claude that you signed."))),
        f.missing.map((text) => h("p", { class: "review-missing" }, text)),
        f.counts ? h("div", {},
          h("p", { class: "review-counts" }, f.counts),
          h("ul", { class: "review-findings" }, f.findings.map((x) => h("li", { class: x.open ? "is-open" : "" },
            h("p", { class: "review-who", title: [x.id, x.category].filter(Boolean).join(" · ") }, `${x.who} · ${x.ruling}`),
            x.description ? h("p", { class: "review-what" }, x.description) : null,
            x.reason ? h("p", { class: "review-reason" }, x.reason) : null))),
          ctx.captureMode() === "content" ? null : h("p", { class: "absent" }, "The texts are not kept here (capture: metadata). They are in the Claude Code session.")) : null,
        f.reasons.length ? h("div", {},
          h("h3", {}, "Not signed off because"),
          h("ul", { class: "issues" }, f.reasons.map((r) => h("li", {}, r.what, " ", h("span", { class: "review-next" }, `Next: ${r.next}`))))) : null);
    },
  };
}
