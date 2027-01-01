// review.js - the review itself, before the capture that shows how it ran: what happens now and
// for how long, the signature the user owes, each finding with what became of it, and why a run
// is not signed off. The words are those of the band and the chat. `reviewFacts` is pure, so
// node tests import it.

import { h, put, num, fmtMs, midId, voiceLabel, voiceLabels, CUT_SHORT, DROPPED } from "./dom.js";

const many = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const list = (v) => (Array.isArray(v) ? v : []);
const start = (text) => text.charAt(0).toUpperCase() + text.slice(1);

/** What the reviewers look at in this round: the changes that the last one brought, or the plan. */
const reading = ({ round, findings }) => findings.some((f) => f.action === "accept" && f.round === round - 1) ? ["check", "the changes"] : ["read", `the plan${round > 1 ? " again" : ""}`];

/** What the host still has to do with the replies of this round. */
function deciding({ host, findings, failed, votes, isSignoff }) {
  const left = findings.filter((f) => !f.action), conditions = left.filter((f) => f.condition).length;
  if (left.length) return `${host} checks ${many(left.length, conditions === left.length ? "condition" : conditions ? "point" : "problem")}`;
  // In a sign-off a risk or a request can still wait, and the journal does not tell.
  const isSettled = !isSignoff && votes.length + failed.length > 0 && votes.every((v) => !isUncounted(v) && (!v.verdict || v.verdict === "APPROVE"));
  return isSettled ? `${host} ends this round` : `${host} checks the replies`;
}
const isUncounted = (vote) => Boolean(vote.invalidReply) || vote.structured === false;

/** Each step as one sentence. `who` reads, `host` decides, `verb` gets its ending from how many read. */
const STEPS = {
  framing: ({ who, verb }) => `${who} ${verb("frame")} the question`,
  reviewing: (p) => { const [does, what] = reading(p); return `${p.who} ${p.verb(does)} ${what}`; },
  fresh: ({ who, verb }) => `${who} ${verb("make")} a fresh review`,
  processing: ({ host }) => `${host} reads the replies`,
  checking: () => "A required check runs",
  await_blind: ({ host }) => `${host} writes its own assessment`,
  await_peers: ({ host, who }) => `${host} sends the plan to ${who}`,
  await_adjudication: deciding,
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

/** What the last round that was asked brought: the calls that failed, unless a later try worked, and the verdicts. */
function lastRoundOf(run) {
  const peers = Object.values(run.calls || {}).filter((c) => c.role === "peer"), round = Math.max(0, ...peers.map((c) => c.round || 1)) || run.progress.round;
  const last = new Map(peers.filter((c) => (c.round || 1) === round).map((c) => [c.provider, c]));
  const failed = [...last.values()].filter((c) => c.isError), votes = list(list(run.states).filter((s) => s.verdicts && s.round === round).at(-1)?.verdicts);
  return { round, failed, votes: votes.filter((v) => !failed.some((c) => c.provider === v.provider)) };
}

/** A name for everybody who found something or was asked. */
const namesOf = (run, findings) => voiceLabels([...findings.map((f) => f.source), ...Object.values(run.calls || {}).map((c) => c.provider), ...list(run.states).flatMap((s) => list(s.verdicts).map((v) => v.provider))].filter((id) => id && id !== "host").map(String));

/** Whose reply is missing in that round, or counts for nothing. The next round may not have been asked yet, so it has its number. */
const troublesOf = ({ round, failed, votes }, names) => [
  ...failed.map((c) => `${names.get(c.provider)} did not reply in round ${round}${c.errorKind ? ` (${c.errorKind})` : ""}.`),
  ...votes.filter(isUncounted).map((v) => `${names.get(v.provider)}'s reply in round ${round} ${v.invalidReply ? "does not count" : "is free text, which does not count as agreement"}.`),
];

const readerOf = (p) => (p.reviewer ? start(p.reviewer) : "The reviewer");

/** Why a run ended as it did, where the open points do not say it. */
function causeOf(run, { votes }, names, host) {
  const { stopReason, progress: p } = run, dropped = list(run.dropped).map((id) => names.get(id) || voiceLabel(String(id)));
  if (stopReason === "ended-by-host") return [`${host} ended the review early.`];
  if (stopReason === "no-providers") return [`${readerOf(p)} could not be asked.`];
  if (DROPPED.includes(stopReason)) return [`No usable reply from ${dropped.join(" and ") || readerOf(p)} in two rounds, so the review ended.`];
  if (Object.hasOwn(CUT_SHORT, stopReason ?? "")) return [CUT_SHORT[stopReason].join(" ")];
  if (p.step === "converged" || list(p.findings).some((f) => f.open)) return [];
  return votes.filter((v) => !isUncounted(v) && v.verdict && v.verdict !== "APPROVE").map((v) => `${names.get(v.provider)} did not agree.`);
}

/** What happens now, or how it ended, as one sentence. */
function stepOf(p, findings, host, lastRound) {
  if (!Object.hasOwn(STEPS, p.step)) return String(p.step || "");
  // A reviewer failed so often that no other round comes.
  if (p.hasDropped && ["await_revision", "await_blind", "await_peers"].includes(p.step)) return `${host} closes the review`;
  const count = (is) => findings.filter(is).length;
  return STEPS[p.step]({
    who: readerOf(p), verb: (word) => (p.reviewers > 1 ? word : `${word}s`), host, round: num(p.round) ?? 1, findings, ...lastRound, isSignoff: p.mode === "signoff",
    open: count((f) => f.open), conditions: count((f) => f.action === "condition"), fixes: count((f) => f.open && f.action === "accept"),
  });
}

/** Since when something runs, or how long it took. Null when nobody knows. */
const since = (from, to) => (num(from) === null ? null : Math.max(0, to - from));

function timesOf(run, p, now, isOver) {
  const step = isOver ? null : since(p.stepStartedAt, now), total = since(run.startedAt, isOver ? num(run.endedAt) ?? num(run.lastAt) ?? now : now);
  return [num(p.round) !== null && `Round ${p.round}${p.mode === "signoff" ? ", sign-off" : ""}`, step !== null && `Step ${fmtMs(step)}`, total !== null && `Total ${fmtMs(total)}`].filter(Boolean).join(" · ");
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

function whoOf({ source }, names, host) {
  if (source === "host") return host;
  return String(source).startsWith("fresh:") ? `${voiceLabel(source.slice(6))}, fresh review` : start(names.get(source) || "A reviewer");
}

function rulingOf(f, host, isOver) {
  if (!f.action) return isOver ? "No decision" : `Waits for ${host}`;
  return start(RULINGS[f.action] || f.action) + (f.unconfirmed ? ", reviewer has not confirmed" : f.open && isOver ? ", still open" : "");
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
  const raw = list(p.findings), names = namesOf(run, raw), host = p.host || "Claude", lastRound = lastRoundOf(run);
  const findings = raw.map((f) => ({ ...f, who: whoOf(f, names, host), ruling: rulingOf(f, host, isOver) }));
  return {
    step: gone && !ended ? "The review was interrupted" : stepOf(p, raw, host, { failed: lastRound.failed, votes: lastRound.votes }),
    times: timesOf(run, p, now, isOver),
    slow: slowOf(p, now, isOver),
    notes: [...troublesOf(lastRound, names), ...(ended ? causeOf(run, lastRound, names, host) : [])],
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

/** @param {any} ctx @param {{isOneOfMany?: boolean}} [opts]  then each review says which run it is */
export function createReview(ctx, { isOneOfMany = false } = {}) {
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
        f.slow ? h("p", { class: "review-time is-slow" }, f.slow) : null,
        isOneOfMany ? h("p", { class: "review-time" }, h("a", { href: `#/runs/${encodeURIComponent(run.runId)}` }, `Run ${midId(run.runId, 22)}`)) : null);
      const key = JSON.stringify([f.waiting, f.findings, f.reasons, f.notes, ctx.captureMode()]);
      if (key === shown) return;
      shown = key;
      put(body,
        f.waiting.map((w) => h("div", { class: "review-sign", role: "status" },
          h("p", { class: "review-sign-label" }, `Your signature is needed: ${w.label}`),
          w.command
            ? [h("pre", { class: "payload", tabindex: "0" }, w.command), copyButton(w.command)]
            : h("p", { class: "absent" }, "Copy the command from the Claude Code session. This page cannot show it exactly."),
          h("p", { class: "hint" }, "Check the request, run the command in your own terminal, then tell Claude that you signed."))),
        f.notes.map((text) => h("p", { class: "review-note" }, text)),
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
