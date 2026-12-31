// What the band says for each state. No drawing here: the terminal and the app draw the same rows.

/** A result stays for half an hour. A run that is left alone ends in the engine after two hours. */
const KEEP_MS = 30 * 60_000
const RUN_MS = 2 * 60 * 60_000
/** Below this many cells the words get their short form. */
const NARROW = 58
/** The frame, a sign and the space around them. */
const FRAME = 6
/** More helpers than this are counted. */
const HELPERS = 3

const many = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`
const counted = ({ found, isConditional }) => many(found, isConditional ? 'condition' : 'problem')
const isMany = ({ size }) => size > 1
const possessive = ({ reviewer, size }) => (!size ? "the reviewer's" : size > 2 ? `the ${reviewer}'` : `${reviewer}'s`)

/** Time that has passed, as 1:24 or 1:02:03. */
export function clock(ms) {
  const all = Math.max(0, Math.floor(ms / 1000))
  const [h, m, s] = [Math.floor(all / 3600), Math.floor(all / 60) % 60, all % 60]
  const two = (n) => String(n).padStart(2, '0')
  return h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`
}

/** What came of the rounds before this one. Nothing is said about a zero. */
function earlierRounds({ earlier }, isNarrow) {
  const { from, to, silent, silences, isMute, ms } = earlier, isOne = from === to
  const name = isNarrow ? `R${from}${isOne ? '' : `–${to}`}: ` : isOne ? `Round ${from} · ` : `Rounds ${from}–${to} · `
  if (isMute) return { sign: 'failed', text: isNarrow ? `${name}no answer` : `${name}${silent} did not answer`, time: clock(ms) }
  const words = !isNarrow ? ['found', 'fixed', 'rejected', 'postponed'] : silent ? ['found'] : ['found', 'fixed']
  const counts = words.filter((word) => earlier[word]).map((word) => `${earlier[word]} ${word}`)
  const quiet = silent && `${silent} silent${isOne || isNarrow ? '' : ` in ${silences}`}`
  return { sign: 'done', text: `${name}${[counts.join(', ') || (isNarrow && silent ? '' : 'nothing found'), quiet].filter(Boolean).join(', ')}`, time: clock(ms) }
}

/** The step in which the reviewers read. Two names are long, so a narrow band says both. */
function readingName({ reviewer, size, round, last }, isNarrow) {
  const who = isNarrow && size === 2 ? 'Both' : size ? reviewer : 'The reviewer'
  return `${who} ${size > 1 ? 'read' : 'reads'} the ${round === 1 ? 'plan' : last?.totalFixes ? 'fixes' : 'plan again'}`
}
const nextReading = (review, isNarrow) => ({ sign: 'notStarted', text: readingName(review, isNarrow) })
const checkingAny = (review) => `Claude checks the answer${isMany(review) ? 's' : ''}`
const nextChecking = (review) => ({ sign: 'notStarted', text: checkingAny(review) })

/** What the reviewers said. A silent one is never shown as one that answered. */
function answerOf({ voices }, isNarrow) {
  const { spoke, silent, finders, found, isConditional, isYes, isOne, isOneFinder } = voices ?? {}
  if (!spoke) return silent && { sign: 'failed', text: `${silent} did not answer` }
  const who = !isNarrow || isOneFinder ? finders : 'They'
  const said = found ? (isNarrow && silent ? counted(voices) : `${who} ${isConditional ? 'set' : 'found'} ${counted(voices)}`) : isYes ? `${spoke} agree${isOne ? 's' : ''}` : `${spoke} answered`
  return { sign: 'done', text: `${said}${silent ? `, ${silent} ${isNarrow ? 'silent' : 'did not answer'}` : ''}` }
}

const OVER = {
  verdict: (review, step, isNarrow) => ({ sign: 'done', text: isNarrow ? "Claude's own verdict" : 'Claude wrote its own verdict' }),
  reading: (review, step, isNarrow) => answerOf(step, isNarrow),
  checking: (review, { voices }) => (voices?.found ? { sign: 'done', text: `Claude checked ${counted(voices)}` } : voices?.spoke ? { sign: 'done', text: 'Claude read the answer' } : null),
}

function checkingName(review) {
  const { found, isYes, spoke, silent } = review.voices ?? {}
  if (found) return `Claude checks ${counted(review.voices)}`
  if (isYes || (silent && !spoke)) return 'Claude ends the round'
  return spoke ? 'Claude reads the answer' : checkingAny(review)
}

/** For each step in work: its name, what surely comes after it, and one line below. */
const NOW = {
  verdict: (review, isNarrow) => ({
    text: isNarrow ? "Claude's own verdict" : 'Claude writes its own verdict', next: [nextReading(review, isNarrow), nextChecking(review)],
    note: `Before seeing ${isNarrow && isMany(review) ? 'their' : possessive(review)} verdict${isMany(review) ? 's' : ''}`,
  }),
  asking: (review, isNarrow) => ({ text: `Claude asks ${isNarrow && review.size === 2 ? 'both' : review.reviewer}`, next: [nextChecking(review)], note: '' }),
  reading: (review, isNarrow) => ({ text: readingName(review, isNarrow), next: [nextChecking(review)], note: usual(review), helpers: helpersOf(review) }),
  checking: (review) => ({ text: checkingName(review), next: [], note: '' }),
  fixing: (review, isNarrow) => {
    const fixes = review.last?.totalFixes, next = review.round + 1
    if (!fixes) return { text: `Claude prepares round ${next}`, next: [], note: '' }
    return { text: `Claude makes ${fixes} fix${fixes === 1 ? '' : 'es'}`, next: [], note: `Next: round ${next} with ${isNarrow && review.size === 2 ? 'both' : review.reviewer}` }
  },
}

function usual({ usual: range }) {
  if (!range) return ''
  return range.low === range.high ? `Usually about ${range.high} min` : `Usually ${range.low}–${range.high} min`
}

/** The engine tells of the reviewers when all have ended, so until then they share one sign. */
function helpersOf({ names, size }) {
  if (size < 2) return []
  const shown = names.slice(0, HELPERS).map((text) => ({ sign: 'running', text }))
  return size > HELPERS ? [...shown, { text: `${size - HELPERS} more` }] : shown
}

/** A reviewer failed so often that no other round comes. */
const closing = ({ absent, isMute }) => ({ text: 'Claude closes the review', next: [], note: `${absent} ${isMute ? 'did not answer' : 'gave no usable answer'} twice` })

const nowOf = (review, isNarrow) => (review.absent && review.step !== 'reading' && review.step !== 'checking' ? closing(review) : NOW[review.step](review, isNarrow))

const ENDED = {
  agreed: ({ conditions }) => ['done', 'Agreed', conditions && many(conditions, 'condition')],
  yourTurn: ({ open }, isNarrow) => ['yourTurn', 'Needs your input', !isNarrow && 'Choose in the chat', open && `${isNarrow ? open : many(open, 'point')} open`],
  decided: ({ open }) => ['unclear', 'Not agreed', open && `${many(open, 'point')} open`],
  unclear: () => ['unclear', 'Not agreed'],
  failed: ({ silent, isMute }, isNarrow) => ['failed', !silent ? isNarrow ? 'No result' : 'The review ended without a result' : isMute ? `No answer from ${silent}` : isNarrow ? 'No usable answer' : `No usable answer from ${silent}`],
  brokenOff: () => ['failed', 'The review was broken off'],
}

const roundOf = ({ round }, isShort) => `${isShort ? 'R' : 'Round '}${round}`

/** The result, or the step in work, as one line. */
function lineOf(review, now, isShort) {
  const [sign, text, ...more] = review.end ? ENDED[review.end](review, isShort) : ['running', nowOf(review, isShort).text]
  const time = clock(review.end ? review.since - review.startedAt : now - review.since)
  return { sign, text, more: more.filter(Boolean).join(' · '), right: `${roundOf(review, isShort)}${isShort ? ' ' : ' · '}${time}` }
}

/** The steps that are over: the earlier rounds as one, then this round. */
function rowsOver(review, fit) {
  const done = review.done.map((step) => fit((isShort) => {
    const row = OVER[step.what](review, step, isShort)
    return row && step.ms !== null ? { ...row, time: clock(step.ms) } : row
  }))
  return [review.earlier && fit((isShort) => earlierRounds(review, isShort)), ...done].filter(Boolean)
}

/** The step in work, and what surely comes after it. */
function rowsAhead(review, now, fit) {
  const elapsed = now - review.since, { next, helpers } = nowOf(review, false)
  const inWork = fit((isShort) => ({ sign: 'running', text: nowOf(review, isShort).text, time: clock(elapsed) }))
  return [{ ...inWork, isNow: true, isDim: Math.floor(elapsed / 1000) % 2 === 1, helpers }, ...next.map((_, i) => fit((isShort) => nowOf(review, isShort).next[i]))]
}

const lengthOf = ({ text, more, right = '', time }) => text.length + (more ? more.length + 3 : 0) + right.length + (time ? time.length + 1 : 0)

/** The long form of a row where it fits, otherwise the short one. */
function fitting(make, width) {
  if (width < NARROW) return make(true)
  const row = make(false)
  return !row || lengthOf(row) <= width - FRAME ? row : make(true)
}

const isOld = (review, now) => now - review.since > (review.end ? KEEP_MS : RUN_MS)
/** Is there anything to say about this review? The clock runs as long as there is. */
export const isVisible = (review, now) => Boolean(review && (review.end || review.step !== 'unknown') && !isOld(review, now))
const height = ({ steps, note }) => 3 + steps.reduce((sum, { helpers }) => sum + 1 + (helpers?.length ?? 0), 0) + (note ? 1 : 0)

/** Fewer rows, for a low window: first the steps that are over become one row, then what comes next and the line below go. */
function lower(box, maxRows) {
  if (height(box) <= maxRows) return box
  const over = box.steps.filter(({ sign, isNow }) => sign === 'done' && !isNow)
  const joined = over.length > 1 ? { ...box, steps: [{ sign: 'done', text: `${over.length} done` }, ...box.steps.filter((step) => !over.includes(step))] } : box
  if (height(joined) <= maxRows) return joined
  const least = { ...joined, steps: joined.steps.filter(({ sign }) => sign !== 'notStarted'), note: '' }
  return height(least) <= maxRows ? least : null
}

/**
 * The band, or null when there is nothing to say: one line, or a title and a list of steps. A review that goes on
 * shows its steps and a result is one line, unless the person has folded or opened it.
 * @param {any} review @param {number} now
 * @param {{ width?: number, isOpen?: boolean, maxRows?: number }} [screen]
 */
export function bandOf(review, now, { width = Infinity, isOpen, maxRows = Infinity } = {}) {
  if (!isVisible(review, now)) return null
  const isNarrow = width < NARROW, fit = (make) => fitting(make, width)
  const line = fit((isShort) => lineOf(review, now, isShort))
  const shown = review.end ? { rows: [{ ...line, right: undefined, isNow: true }], note: '', right: line.right }
    : { rows: rowsAhead(review, now, fit), note: nowOf(review, isNarrow).note, right: roundOf(review, isNarrow) }
  const title = !review.size ? 'Review' : `Review with ${isNarrow && review.size === 2 ? 'both' : review.reviewer}`
  const box = lower({ title, state: line.sign, right: shown.right, steps: [...rowsOver(review, fit), ...shown.rows], note: shown.note }, maxRows)
  return box && (isOpen ?? !review.end) ? { box } : { line, canOpen: Boolean(box) }
}
