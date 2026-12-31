// What is known about the running review. Everything comes from the calls and replies of `consensus-step`, nothing from text in the chat.

const FAILED = ['all-providers-circuit-broken', 'no-providers', 'quorum-lost', 'voices-unavailable', 'objector-dropped']
const ENDS = ['converged', 'stopped', 'unresolved']

const count = (value) => (Number.isInteger(value) && value > 0 ? value : 0)
const short = (name) => String(name || '').replace(/[^\p{L}\p{N} .+-]/gu, '').trim().slice(0, 24) || 'The reviewer'
const minutes = (ms) => Math.max(1, Math.ceil(ms / 60_000))

/** The measured time of a round in minutes, or null when none is known. */
function usualOf(range) {
  if (!(range?.low > 0) || !(range?.high >= range.low)) return null
  return { low: minutes(range.low), high: minutes(range.high) }
}

/** The reply as an object. An MCP reply holds JSON in a text part; anything else says nothing new. */
export function replyOf(result) {
  const parts = Array.isArray(result) ? result : Array.isArray(result?.content) ? result.content : [result]
  for (const part of parts) {
    const text = typeof part === 'string' ? part : part?.text
    if (typeof text !== 'string' || !text.startsWith('{')) continue
    try { return JSON.parse(text) } catch { /* cut or no JSON */ }
  }
  return null
}

/** When a call begins: only the wait for the reviewer changes what the person sees. */
export function begin(review, call, now) {
  if (!review || review.end || !['dispatch_peers', 'dispatch_fresh'].includes(call.action)) return review
  return { ...review, step: 'reading', since: now }
}

function ended(review, status, progress, now) {
  const open = count(progress.openProblems)
  const end = status === 'converged' ? 'agreed' : FAILED.includes(progress.stopReason) && !open ? 'noAnswer' : 'open'
  return { ...review, end, open, conditions: count(progress.rulings?.conditions), since: now, isYourTurn: end === 'open' && open > 0 }
}

/** The numbers of the round that Claude has just ruled on. */
function ruled(progress) {
  const { raised, accepted, dismissed } = progress.rulings ?? {}
  return { round: progress.round, found: count(raised), fixed: count(accepted), rejected: count(dismissed) }
}

const STEPS = { await_blind: 'verdict', await_peers: 'verdict', await_fresh: 'verdict', await_adjudication: 'checking', await_revision: 'fixing' }

/** When a call has ended: the reply says where the review stands. An error or a strange reply changes nothing. */
export function finish(review, call, reply, now) {
  if (!reply || reply.error) return call.action === 'init' ? review : review && !review.end && review.step === 'reading' ? { ...review, step: 'checking' } : review
  if (call.action === 'rate') return review
  const progress = reply.progress ?? {}
  if (call.action === 'init') {
    if (reply.status !== 'await_blind') return review
    return { step: 'verdict', round: 1, reviewer: 'The reviewer', usual: usualOf(reply.estimate?.roundMs), since: now, last: null, found: 0, fixes: 0 }
  }
  if (!review) return review
  const known = { ...review, round: count(reply.round) || review.round, reviewer: progress.reviewer ? short(progress.reviewer) : review.reviewer, usual: usualOf(progress.roundMs) ?? review.usual }
  if (ENDS.includes(reply.status)) return ended(known, reply.status, progress, now)
  const step = STEPS[reply.status]
  if (!step) return known
  return {
    ...known, step, since: now,
    found: step === 'checking' ? count(progress.rulings?.raised) : known.found,
    fixes: step === 'fixing' ? count(progress.rulings?.accepted) : known.fixes,
    last: step === 'fixing' ? ruled(progress) : known.last,
  }
}

/** The person wrote or chose something, so it is no longer their turn. */
export const answered = (review) => (review?.isYourTurn ? { ...review, isYourTurn: false } : review)

/** A call that was broken off tells nothing about the review, except that nobody reads any more. */
export const brokenOff = (review, now) => (review && !review.end && review.step === 'reading' ? { ...review, end: 'brokenOff', since: now } : review)
