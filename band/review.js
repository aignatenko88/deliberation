// What is known about the newest review. Everything comes from the calls and replies of `consensus-step`, nothing from text in the chat.

const SILENT = ['all-providers-circuit-broken', 'no-providers', 'quorum-lost', 'objector-dropped']
const OUTCOMES = ['agreed', 'yourTurn', 'failed', 'unclear']
const ENDS = ['converged', 'stopped', 'unresolved']
const STEPS = { await_blind: 'verdict', await_peers: 'verdict', await_adjudication: 'checking', await_revision: 'fixing' }
const NAMES = { codex: 'GPT', gemini: 'Gemini', grok: 'Grok' }

const count = (value) => (Number.isInteger(value) && value > 0 ? value : 0)
const list = (value) => (Array.isArray(value) ? value : [])
const short = (name) => String(name || '').replace(/[^\p{L}\p{N} .+-]/gu, '').trim().slice(0, 24) || 'The reviewer'
const minutes = (ms) => Math.max(1, Math.ceil(ms / 60_000))
/** Two names, or how many there are. */
const named = (names) => (names.length > 2 ? `${names.length} reviewers` : names.map(short).join(' and '))

/** The measured time of a round in minutes, or null when none is known. */
function usualOf(range) {
  if (!(range?.low > 0) || !(range?.high >= range.low)) return null
  return { low: minutes(range.low), high: minutes(range.high) }
}

/** What stands at the start of a reply that was too long: how the run ended is among the first fields. */
function cutReply(text) {
  const field = (name) => { try { return JSON.parse(new RegExp(`"${name}":("(?:[^"\\\\]|\\\\.)*"|\\d+)`).exec(text)[1]) } catch { return undefined } }
  const status = field('status')
  if (!status) return null
  return { status, round: field('round'), progress: { outcome: field('outcome'), openProblems: field('openProblems'), stopReason: field('stopReason'), rulings: { conditions: field('conditions') } } }
}

/** The reply as an object. An MCP reply holds JSON in a text part; anything else says nothing new. */
export function replyOf(result) {
  const parts = Array.isArray(result) ? result : Array.isArray(result?.content) ? result.content : [result]
  for (const part of parts) {
    const text = typeof part === 'string' ? part : part?.text
    if (typeof text !== 'string' || !text.startsWith('{')) continue
    try { return JSON.parse(text) } catch { return cutReply(text) }
  }
  return null
}

/** Who answered in this round and who did not. */
function voicesOf(progress) {
  const voices = list(progress.voices), spoke = voices.filter((v) => v?.said !== 'silent')
  const finders = spoke.filter((v) => count(v.count))
  return {
    spoke: named(spoke.map((v) => v.name)), silent: named(voices.filter((v) => v?.said === 'silent').map((v) => v.name)),
    found: finders.reduce((sum, v) => sum + v.count, 0), isConditional: finders.every((v) => v.said === 'agrees'), isYes: spoke.every((v) => v.said === 'agrees'),
  }
}

/** The numbers of the round that Claude has just ruled on. */
function ruled(progress) {
  const { raised, accepted, dismissed, deferred } = progress.rulings ?? {}, { spoke, silent } = voicesOf(progress)
  return { round: progress.round, found: count(raised), fixed: count(accepted), rejected: count(dismissed), postponed: count(deferred), spoke, silent }
}

function ended(review, reply, progress, now) {
  const end = OUTCOMES.includes(progress.outcome) ? progress.outcome : reply.status === 'converged' ? 'agreed' : 'unclear'
  const silent = voicesOf(progress).silent
  return { ...review, end, open: count(progress.openProblems), conditions: count(progress.rulings?.conditions), silent: silent || (SILENT.includes(progress.stopReason) ? review.reviewer : ''), since: now }
}

/** A call of another run than the one on the screen. */
const isOther = (review, call) => !review || (call.sessionId !== undefined && review.id !== undefined && call.sessionId !== review.id)

/** When a call begins: only the wait for the reviewer changes what the person sees. */
export function begin(review, call, now) {
  if (isOther(review, call) || !['dispatch_peers', 'dispatch_fresh'].includes(call.action) || (review.end && review.end !== 'brokenOff')) return review
  if (review.step === 'reading' && !review.end) return review
  const { end, ...rest } = review
  return { ...rest, step: 'reading', since: now }
}

/** When a call has ended: the reply says where the review stands. What cannot be known is not shown until the next reply. */
export function finish(review, call, reply, now) {
  if (call.action === 'init') {
    // A new run whose reply cannot be read: the old result must not stand for it.
    if (!reply) return null
    if (reply.status !== 'await_blind') return review
    // A sign-off shows its steps, signatures and checks in the chat.
    if (reply.mode === 'signoff') return null
    const voices = list(reply.estimate?.voices).map((voice) => NAMES[String(voice?.source).split(':')[0]] ?? voice?.source)
    return { id: reply.sessionId, step: 'verdict', round: 1, reviewer: named(voices) || 'The reviewer', usual: usualOf(reply.estimate?.roundMs), since: now, last: null, voices: null, fixes: 0 }
  }
  if (isOther(review, call) || call.action === 'rate') return review
  const progress = reply?.progress ?? {}
  const known = { ...review, round: count(reply?.round) || review.round, reviewer: list(progress.panel).length ? named(progress.panel) : review.reviewer, usual: usualOf(progress.roundMs) ?? review.usual }
  if (reply && ENDS.includes(reply.status)) return ended(known, reply, progress, now)
  if (review.end && review.end !== 'brokenOff') return review
  if (reply?.error === 'session-expired') return null
  if (reply?.error) return review.step === 'reading' && reply.error !== 'dispatch-in-flight' ? { ...review, step: 'unknown' } : review
  const step = STEPS[reply?.status]
  if (!step) return { ...review, step: 'unknown' }
  const { end, ...rest } = known
  return {
    ...rest, step, since: now,
    voices: step === 'checking' ? voicesOf(progress) : known.voices,
    fixes: step === 'fixing' ? count(progress.rulings?.accepted) : known.fixes,
    absent: step === 'checking' ? '' : named(list(progress.absent)) || known.absent,
    last: step === 'fixing' ? ruled(progress) : known.last,
  }
}

/** The person wrote or chose something, so it is no longer their turn. */
export const answered = (review) => (review?.end === 'yourTurn' ? { ...review, end: 'decided' } : review)

/** A call that was broken off tells nothing about the review, except that nobody reads any more. */
export const brokenOff = (review, call, now) => (!isOther(review, call) && !review.end && review.step === 'reading' ? { ...review, end: 'brokenOff', since: now } : review)
