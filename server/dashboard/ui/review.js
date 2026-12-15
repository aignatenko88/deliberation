// review.js - the "current review" panel of a /consensus run: what is happening now and
// for how long, the signature the user owes, each finding with its ruling, and why a run is
// not signed off. `reviewFacts` is pure, so node tests import it.

import { h, put, num, fmtMs, providerLabel } from "./dom.js";

const STEPS = {
  framing: (who) => `${who} is framing the question`,
  reviewing: (who) => `${who} is reviewing`,
  fresh: (who) => `${who} is doing the fresh review`,
  processing: () => "Reading the replies",
  checking: () => "A required check is running",
  await_blind: (_, host) => `${host} is writing its own verdict`,
  await_peers: () => "About to ask the reviewers",
  await_adjudication: (_, host) => `${host} is ruling on the findings`,
  await_revision: (_, host) => `${host} is revising`,
  await_fresh: () => "About to start the fresh review",
  converged: () => "Agreed",
  unresolved: () => "Ended without agreement",
  stopped: () => "Stopped with open objections",
};
const SIGNATURES = {
  scope: "Confirm the scope",
  "unverified-acceptance": "Accept the unverified claims",
  "check-run": "Allow a check to run",
  "check-evidence": "Confirm a check that you did",
};
const RULINGS = { accept: "accepted", dismiss: "dismissed", defer: "deferred", condition: "condition" };
const ENDED = new Set(["converged", "unresolved", "stopped"]);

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
  const who = p.reviewer || "The reviewer";
  const started = num(p.stepStartedAt);
  const elapsed = ended || gone || started === null ? null : Math.max(0, now - started);
  const usual = p.usualMs && num(p.usualMs.low) !== null && num(p.usualMs.high) !== null ? p.usualMs : null;
  const step = Object.hasOwn(STEPS, p.step) ? STEPS[p.step](who, p.host || "Claude") : String(p.step || "");
  const findings = (Array.isArray(p.findings) ? p.findings : []).map((f) => ({
    ...f,
    ruling: !f.action ? (ended ? "no ruling" : "waiting for a ruling")
      : (RULINGS[f.action] || f.action) + (f.unconfirmed ? ", reviewer has not confirmed" : f.open && ended ? ", not resolved" : ""),
  }));
  return {
    title: ended ? "Review result" : "Current review",
    step: gone && !ended ? "This review stopped before it ended" : step,
    round: num(p.round) === null ? null : `Round ${p.round}${num(p.maxRounds) === null ? "" : ` of ${p.maxRounds}`}${p.mode === "signoff" ? ", sign-off" : ""}`,
    elapsed,
    usual: elapsed !== null && usual ? `usually ${fmtMs(usual.low)} to ${fmtMs(usual.high)}` : null,
    slow: elapsed !== null && !!usual && usual.high > 0 && elapsed > usual.high * 1.5,
    waiting: gone ? [] : (p.waiting || []).map((w) => ({ label: SIGNATURES[w.kind] || w.kind, command: w.signCommand || null })),
    findings: [...findings.filter((f) => f.open), ...findings.filter((f) => !f.open)],
    openCount: findings.filter((f) => f.open).length,
    reasons: Array.isArray(p.reasons) ? p.reasons : [],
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
  const el = h("section", { class: "review", hidden: true });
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
      el.setAttribute("aria-label", f.title);
      put(head,
        h("h2", {}, f.title),
        h("p", { class: "review-step" }, f.step),
        h("p", { class: `review-time${f.slow ? " is-slow" : ""}` },
          [f.round, f.elapsed === null ? null : fmtMs(f.elapsed), f.slow ? `slower than usual (${f.usual})` : f.usual].filter(Boolean).join(" · ")));
      const key = JSON.stringify([f.waiting, f.findings, f.reasons, ctx.captureMode()]);
      if (key === shown) return;
      shown = key;
      put(body,
        f.waiting.map((w) => h("div", { class: "review-sign", role: "status" },
          h("p", { class: "review-sign-label" }, `Your signature is needed: ${w.label}`),
          w.command
            ? [h("pre", { class: "payload", tabindex: "0" }, w.command), copyButton(w.command)]
            : h("p", { class: "absent" }, "Copy the command from the Claude Code session. This page cannot show it exactly."),
          h("p", { class: "hint" }, "Check the request, run the command in your own terminal, then tell Claude that you signed."))),
        f.findings.length ? h("div", {},
          h("h3", {}, `Findings: ${f.openCount} open, ${f.findings.length - f.openCount} settled`),
          h("ul", { class: "issues review-findings" }, f.findings.map((x) => h("li", { class: x.open ? "is-open" : "" },
            h("span", { class: "kind" }, x.id), " ", h("span", { class: "kind" }, x.category || "issue"), ` ${providerLabel(x.source)}: `,
            h("strong", {}, x.ruling),
            x.description ? h("p", {}, x.description) : null,
            x.reason ? h("p", { class: "review-reason" }, `Ruling: ${x.reason}`) : null))),
          ctx.captureMode() === "content" ? null : h("p", { class: "absent" }, "Finding texts are not captured (capture: metadata). They are in the Claude Code session.")) : null,
        f.reasons.length ? h("div", {},
          h("h3", {}, "Not signed off because"),
          h("ul", { class: "issues" }, f.reasons.map((r) => h("li", {}, r.what, " ", h("span", { class: "review-next" }, `Next: ${r.next}`))))) : null);
    },
  };
}
