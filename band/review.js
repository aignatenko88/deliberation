// What is known about the newest review. Everything comes from the calls and replies of `consensus-step`, nothing from text in the chat.

const SILENT = ['all-providers-circuit-broken', 'no-providers', 'quorum-lost', 'objector-dropped']
const OUTCOMES = ['agreed', 'yourTurn', 'failed', 'unclear']
const ENDS = ['converged', 'stopped', 'unresolved']
/** The calls that wait for reviewers. */
const ASKS = ['dispatch_peers', 'dispatch_fresh']
const STEPS = { await_blind: 'verdict', await_peers: 'asking', await_adjudication: 'checking', await_revision: 'fixing' }

const count = (value) => (Number.isInteger(value) && value > 0 ? value : 0)
const list = (value) => (Array.isArray(value) ? value : [])
const short = (name) => (typeof name === 'string' ? name : '').replace(/[^\p{L}\p{N} .+-]/gu, '').trim().slice(0, 24) || 'A reviewer'
const minutes = (ms) => Math.ceil(ms / 60_000)
/** Two names, or how many there are. */
const named = (names) => (names.length > 2 ? `${names.length} reviewers` : names.map(short).join(' and '))

/** The reviewers of the run: their name for a line, and how many they are. */
const panelOf = (names) => ({ reviewer: named(names) || 'the reviewer', size: names.length, names: names.map(short) })

/** The measured time of a round in minutes, or null when none is known. */
function usualOf(range) {
  return range?.low > 0 && range.high >= range.low ? { low: minutes(range.low), high: minutes(range.high) } : null
}

/** The blocks of an MCP reply, which come alone or in a record. */
const partsOf = (result) => (Array.isArray(result) ? result : Array.isArray(result?.content) ? result.content : null)

/** The reply as an object. An MCP reply holds JSON in a text part; anything else says nothing new. */
export function replyOf(result) {
  for (const part of partsOf(result) ?? [result]) {
    const text = typeof part === 'string' ? part : part?.text
    if (typeof text !== 'string' || !text.startsWith('{')) continue
    try { return JSON.parse(text) } catch { /* not a reply of the engine */ }
  }
  return null
}

/** What came back: the reply of the engine, or the words with which Claude Code lets the call go on in the background. */
export function readBack(raw) {
  const result = raw?.result ?? raw?.content, reply = replyOf(result)
  const words = (partsOf(result) ?? []).map((part) => part?.text).filter((text) => typeof text === 'string').join('\n')
  return { reply, host: reply || raw?.isError || words.startsWith('{') ? '' : words }
}

/** What stands between `<name>` and the end that follows it, or nothing while one of them is missing. */
const inside = (text, name) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(text)?.[1].trim() ?? ''

/** The report of a task that has ended in the background: a reply of the engine, or the name of a task that was stopped. */
export function reportOf(text) {
  const [head, ...rest] = String(text ?? '').split('<result>'), result = rest.join('<result>'), status = inside(head, 'status')
  return { stopped: status && status !== 'completed' ? inside(head, 'task-id') : '', reply: replyOf(result.slice(0, Math.max(0, result.lastIndexOf('</result>'))).trim()) }
}

/** Did a person write this, and not a program or another chat? */
export const isPerson = (origin) => !origin || ['composer', 'bridge', 'sdk'].includes(origin.kind) || origin.asUser === true

/** Who answered in this round and who did not. */
function voicesOf(progress) {
  const voices = list(progress.voices).filter(Boolean), spoke = voices.filter((v) => v.said !== 'silent')
  const finders = spoke.filter((v) => count(v.count))
  return {
    spoke: named(spoke.map((v) => v.name)), silent: named(voices.filter((v) => v.said === 'silent').map((v) => v.name)), finders: named(finders.map((v) => v.name)),
    found: finders.reduce((sum, v) => sum + v.count, 0), isConditional: finders.every((v) => v.said === 'agrees'),
    isYes: spoke.length > 0 && spoke.every((v) => v.said === 'agrees'), isOne: spoke.length === 1, isOneFinder: finders.length === 1,
  }
}

/** The numbers of the round that Claude has just ruled on, or null when the reply does not tell them. */
function ruled(progress) {
  if (!progress.ruled) return null
  const { found, fixed, rejected, postponed, own } = progress.ruled, { spoke, silent } = voicesOf(progress)
  return { round: progress.round, found: count(found), fixed: count(fixed), totalFixes: count(fixed) + count(own), rejected: count(rejected), postponed: count(postponed), spoke, silent }
}

/** What comes after a step that has ended well. */
const AFTER = { verdict: ['asking'], reading: ['checking', 'ended'], checking: ['fixing', 'ended'] }
/** The steps of this round that are over, each with its time. A step that nobody could follow is not in the list. */
function doneOf({ step, since, done, voices }, next, now, reply) {
  // An answer that is handed over a second time came earlier, and nobody measured when.
  const ms = step === 'reading' && reply.repeated ? null : now - since
  return AFTER[step]?.includes(next) ? [...done, { what: step, ms, voices }] : done
}

const NO_ROUND = { ms: 0, found: 0, fixed: 0, rejected: 0, postponed: 0, silent: '', silences: 0, isMute: true }

/** The rounds so far and one more, as one. */
function joined(earlier, last, ms) {
  const before = earlier ?? { ...NO_ROUND, from: last.round }, sum = (key) => before[key] + last[key]
  const isAnother = last.silent && before.silent && last.silent !== before.silent
  return {
    from: before.from, to: last.round, ms: before.ms + ms, found: sum('found'), fixed: sum('fixed'), rejected: sum('rejected'), postponed: sum('postponed'),
    silent: isAnother ? 'a reviewer' : last.silent || before.silent, silences: before.silences + (last.silent ? 1 : 0), isMute: before.isMute && last.silent !== '' && last.spoke === '',
  }
}

function ended(review, reply, progress, now) {
  const end = OUTCOMES.includes(progress.outcome) ? progress.outcome : reply.status === 'converged' ? 'agreed' : 'unclear'
  const voices = voicesOf(progress), { silent } = voices
  // A run can end before anybody is asked. Then the voices are none, or those of the round before.
  const isAnswered = (voices.spoke || silent) && !(count(progress.round) && progress.round < review.round)
  const done = review.end || (review.step === 'reading' && !isAnswered) ? review.done : doneOf(review.step === 'reading' ? { ...review, voices } : review, 'ended', now, reply)
  return { ...review, end, done, open: count(progress.openProblems), conditions: count(progress.rulings?.conditions), isMute: progress.isMute !== false, silent: named(list(progress.absent)) || silent || (SILENT.includes(progress.stopReason) && review.size ? review.reviewer : ''), since: now }
}

/** A call of another run than the one on the screen. */
const isOther = (review, call) => !review || (call.sessionId !== undefined && review.id !== undefined && call.sessionId !== review.id)

/** When a call begins: only the wait for the reviewer changes what the person sees. */
export function begin(review, call, now) {
  if (isOther(review, call) || !ASKS.includes(call.action) || (review.end && review.end !== 'brokenOff')) return review
  // The round has landed or still runs: a second call asks nobody.
  if (['reading', 'checking'].includes(review.step) && !review.end) return review
  // After a call that was broken off the reviewer still reads, so the time goes on from the first call.
  const { end, askedAt, ...rest } = review
  return { ...rest, step: 'reading', since: askedAt ?? now }
}

/** A new run, as its first reply tells it. */
const started = (reply, now) => ({
  id: reply.sessionId, isMinimal: reply.look === 'minimal', step: 'verdict', round: 1, ...panelOf(list(reply.reviewers)), usual: usualOf(reply.estimate?.roundMs),
  since: now, startedAt: now, roundAt: now, done: [], earlier: null, last: null, voices: null,
})

/** A round begins with an empty list, and the rounds before it become one. */
function newRound(review, round, now) {
  // Without the rulings of a round nothing is said about it, nor about those before it.
  const last = review.last?.round === round - 1 ? review.last : null
  return { since: now, roundAt: now, done: [], last, earlier: last && joined(review.earlier, last, now - review.roundAt) }
}

/** The next step of a run that goes on. */
function moved(review, known, reply, now) {
  const progress = reply.progress ?? {}, step = STEPS[reply.status], { end, askedAt, ...rest } = known
  const voices = step === 'checking' ? voicesOf(progress) : review.voices
  return {
    ...rest, step, voices,
    ...(known.round > review.round ? newRound(review, known.round, now) : { since: step === review.step ? review.since : now, done: doneOf({ ...review, voices }, step, now, reply) }),
    ...(step === 'fixing' ? { last: ruled(progress) } : {}),
    absent: step === 'checking' ? '' : named(list(progress.absent)) || review.absent,
    isMute: typeof progress.isMute === 'boolean' ? progress.isMute : review.isMute ?? true,
  }
}

/** After `init`: a new run, or what stood there before when none began. */
function opened(review, reply, now) {
  // A new run whose reply cannot be read: the old result must not stand for it.
  if (!reply) return null
  if (reply.status !== 'await_blind') return review
  // A sign-off shows its steps, signatures and checks in the chat.
  return reply.mode === 'signoff' ? null : started(reply, now)
}

/** What any reply may bring up to date: the round, the reviewers and the usual time. */
const updated = (review, reply, progress) => ({
  ...review, round: count(reply?.round) || review.round, ...(list(progress.panel).length ? panelOf(progress.panel) : {}), usual: usualOf(progress.roundMs) ?? review.usual,
})

/** A call that the engine refused. */
function refused(review, error) {
  const isGone = error === 'session-expired' || (review.step === 'reading' && error !== 'dispatch-in-flight')
  return isGone ? { ...review, step: 'unknown' } : review
}

/** When a call has ended: the reply says where the review stands. What cannot be known is not shown until the next reply. */
export function finish(review, call, reply, now) {
  if (call.action === 'init') return opened(review, reply, now)
  if (isOther(review, call) || call.action === 'rate') return review
  const progress = reply?.progress ?? {}, status = reply?.status, known = updated(review, reply, progress)
  if (ENDS.includes(status)) return ended(known, reply, progress, now)
  if (review.end && review.end !== 'brokenOff') return review
  if (reply?.error) return refused(review, reply.error)
  return typeof status === 'string' && Object.hasOwn(STEPS, status) ? moved(review, known, reply, now) : { ...review, step: 'unknown' }
}

/** How far a review is. A report can be late, and then it must not lead back. */
const ORDER = ['verdict', 'asking', 'reading', 'checking', 'fixing']
const isForward = (review, { status, round }) => ENDS.includes(status) || review.step === 'unknown' || count(round) > review.round || (count(round) === review.round && ORDER.indexOf(STEPS[status]) > ORDER.indexOf(review.step))

/** A task in the background has ended. `host` holds the words with which Claude Code took our calls over, each with the name of its task. */
export function landed(review, { stopped, reply }, host, now) {
  const isOpen = review && (!review.end || review.end === 'brokenOff')
  if (!isOpen) return Array.isArray(reply?.reviewers) ? opened(review, reply, now) : review
  const call = { action: 'dispatch_peers', sessionId: reply?.loopSessionId ?? reply?.sessionId }
  if (reply) return call.sessionId === review.id && !reply.error && isForward(review, reply) ? finish(review, call, reply, now) : review
  return stopped && host.includes(stopped) ? brokenOff(review, { ...call, sessionId: review.id }, now) : review
}

/** The person wrote or chose something, so it is no longer their turn. */
export const answered = (review) => (review?.end === 'yourTurn' ? { ...review, end: 'decided' } : review)

/** A call that was broken off tells nothing about the review, except that nobody reads any more. */
export const brokenOff = (review, call, now) => (!isOther(review, call) && ASKS.includes(call.action) && !review.end && review.step === 'reading' ? { ...review, end: 'brokenOff', since: now, askedAt: review.since } : review)
