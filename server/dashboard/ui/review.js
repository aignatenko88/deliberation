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

/** Who failed in the last round that was asked. A later try that worked counts. */
function missing(run, names) {
  const peers = Object.values(run.calls || {}).filter((c) => c.role === "peer"), round = Math.max(0, ...peers.map((c) => c.round || 1));
  const last = new Map(peers.filter((c) => (c.round || 1) === round).map((c) => [c.provider, c]));
  return [...last.values()].filter((c) => c.isError).map((c) => `${names.get(c.provider) || c.provider} did not reply in round ${round}${c.errorKind ? ` (${c.errorKind})` : ""}.`);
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
  const gone = run.live === false || run.status === "abandoned";
  const raw = list(p.findings), round = num(p.round) ?? 1, host = p.host || "Claude", isOver = ended || gone;
  const names = voiceLabels([...raw.map((f) => String(f.source || "")), ...Object.values(run.calls || {}).map((c) => String(c.provider || ""))].filter((id) => id && id !== "host"));
  const count = (action) => raw.filter((f) => !f.open && f.action === action).length, open = raw.filter((f) => f.open).length;
  const words = { who: p.reviewer ? start(p.reviewer) : "The reviewer", host, round, findings: raw, open, conditions: raw.filter((f) => f.action === "condition").length,
    verb: (word) => (p.reviewers > 1 ? word : `${word}s`), unruled: raw.filter((f) => !f.action).length, fixes: raw.filter((f) => f.open && f.action === "accept").length };
  const step = Object.hasOwn(STEPS, p.step) ? STEPS[p.step](words) : String(p.step || "");
  const started = num(p.stepStartedAt), elapsed = isOver || started === null ? null : Math.max(0, now - started);
  const begun = num(run.startedAt), total = begun === null ? null : Math.max(0, (isOver ? num(run.endedAt) ?? num(run.lastAt) ?? now : now) - begun);
  const usual = p.usualMs && num(p.usualMs.low) !== null && num(p.usualMs.high) > 0 ? p.usualMs : null;
  const slow = elapsed !== null && !!usual && elapsed > usual.high * 1.5;
  const findings = raw.map((f) => ({
    ...f, who: f.source === "host" ? host : names.get(f.source) || "A reviewer",
    ruling: !f.action ? (ended ? "No decision" : `Waits for ${host}`)
      : start(RULINGS[f.action] || f.action) + (f.unconfirmed ? ", reviewer has not confirmed" : f.open && ended ? ", still open" : ""),
  }));
  return {
    isOver, step: gone && !ended ? "The review was interrupted" : step,
    times: [`Round ${round}${p.mode === "signoff" ? ", sign-off" : ""}`, elapsed === null ? null : `Step ${fmtMs(elapsed)}`, total === null ? null : `Total ${fmtMs(total)}`].filter(Boolean).join(" · "),
    slow: slow ? `Slower than usual (${usual.low === usual.high ? "" : `${fmtMs(usual.low)} to `}${fmtMs(usual.high)})` : null,
    missing: missing(run, names),
    waiting: gone ? [] : list(p.waiting).map((w) => ({ label: SIGNATURES[w.kind] || w.kind, command: w.signCommand || null })),
    counts: raw.length ? [`${open} open`, ...Object.entries(RULINGS).map(([action, word]) => [count(action), word]).filter(([n]) => n).map(([n, word]) => (word === "condition" ? many(n, word) : `${n} ${word}`))].join(" · ") : null,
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
