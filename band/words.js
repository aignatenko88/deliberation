// What the band says for each state. No drawing here: the terminal and the app draw the same rows.

/** A result stays for half an hour. A run that is left alone ends in the engine after two hours. */
const KEEP_MS = 30 * 60_000
const RUN_MS = 2 * 60 * 60_000
/** Below this many cells the words get their short form. */
const NARROW = 58
/** The sign and the space around the words. */
const EDGE = 6

const many = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`
const counted = ({ found, isConditional }) => many(found, isConditional ? 'condition' : 'problem')
const replies = (n) => (n < 2 ? 'the reply' : n === 2 ? 'both replies' : 'the replies')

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
  if (isMute) return { sign: 'failed', text: `${name}${isNarrow ? 'no reply' : `${silent} did not reply`}`, time: clock(ms) }
  const words = !isNarrow ? ['found', 'fixed', 'rejected', 'postponed'] : silent ? ['found'] : ['found', 'fixed']
  const counts = words.filter((word) => earlier[word]).map((word) => `${earlier[word]} ${word}`)
  const quiet = silent && `${silent} silent${isOne || isNarrow ? '' : ` in ${silences}`}`
  return { sign: 'done', text: `${name}${[counts.join(', ') || (isNarrow && silent ? '' : 'nothing found'), quiet].filter(Boolean).join(', ')}`, time: clock(ms) }
}

/** The step in which the reviewers read. Two names are long, so a narrow band says both. */
function readingName({ reviewer, size, round, last }, isNarrow) {
  const who = isNarrow && size === 2 ? 'Both' : size ? reviewer : 'The reviewer', s = size > 1 ? '' : 's'
  if (round > 1 && last?.totalFixes) return `${who} check${s} the changes`
  return `${who} read${s} the plan${round > 1 ? ' again' : ''}`
}

function checkingName({ size, voices }) {
  if (voices?.found) return `Claude checks ${counted(voices)}`
  if (voices?.isYes || (voices?.silent && !voices.size)) return 'Claude ends this round'
  return `Claude checks ${replies(voices?.size || size)}`
}

/** The step in work. */
const NOW = {
  verdict: (review, isNarrow) => (isNarrow ? "Claude's own assessment" : 'Claude writes its own assessment'),
  asking: ({ reviewer, size }, isNarrow) => (isNarrow ? `Claude asks ${size === 2 ? 'both' : reviewer}` : `Claude sends the plan to ${reviewer}`),
  reading: readingName,
  checking: checkingName,
  fixing: ({ round, last }) => (last?.totalFixes ? `Claude makes ${last.totalFixes} fix${last.totalFixes === 1 ? '' : 'es'}` : `Claude prepares round ${round + 1}`),
}
const checkingNext = ({ size }) => `Claude checks ${replies(size)}`
/** What surely comes after it. */
const NEXT = { verdict: [readingName, checkingNext], asking: [checkingNext], reading: [checkingNext] }

/** A reviewer failed so often that no other round comes. */
const isClosing = ({ absent, step }) => Boolean(absent) && step !== 'reading' && step !== 'checking'
const nowOf = (review, isNarrow) => (isClosing(review) ? 'Claude closes the review' : NOW[review.step](review, isNarrow))
const nextOf = (review) => (isClosing(review) ? [] : NEXT[review.step] ?? [])

/** What the reviewers said. A silent one is never shown as one that answered. */
function answerOf({ voices }, isNarrow) {
  const { spoke, silent, finders, found, isConditional, isYes, size, isOneFinder } = voices ?? {}
  if (!spoke) return silent && { sign: 'failed', text: `${silent} did not reply` }
  const who = !isNarrow || isOneFinder ? finders : 'They'
  const said = found ? (isNarrow && silent ? counted(voices) : `${who} ${isConditional ? 'proposed' : 'found'} ${counted(voices)}`) : isYes ? `${spoke} agree${size === 1 ? 's' : ''}` : `${spoke} replied`
  return { sign: 'done', text: `${said}${silent ? `, ${silent} ${isNarrow ? 'silent' : 'did not reply'}` : ''}` }
}

/** It stands below the row that names what was found. */
function checkedOf({ voices }) {
  const { found, size } = voices ?? {}
  if (!found && !size) return null
  return { sign: 'done', text: `Claude checked ${!found ? replies(size) : found === 1 ? 'it' : found === 2 ? 'both' : `all ${found}`}` }
}

/** The steps that are over. */
const OVER = { verdict: () => ({ sign: 'done', text: 'Claude assessed the plan' }), reading: answerOf, checking: checkedOf }

const noAgreement = () => ['unclear', 'No agreement']
const ENDED = {
  agreed: ({ conditions }, isNarrow) => ['done', conditions ? `Agreed ${isNarrow ? '·' : 'with'} ${many(conditions, 'condition')}` : 'Agreed'],
  yourTurn: ({ open }) => (open ? ['yourTurn', `${many(open, 'point')} open`] : noAgreement()),
  unclear: noAgreement,
  failed: ({ silent, isMute }, isNarrow) => {
    if (!silent) return ['failed', isNarrow ? 'No result' : 'The review ended without a result']
    if (isMute) return ['failed', isNarrow ? `No reply · ${silent}` : `No reply from ${silent}`]
    return ['failed', isNarrow ? 'No usable reply' : `No usable reply from ${silent}`]
  },
  brokenOff: () => ['failed', 'Review interrupted'],
}

const roundOf = ({ round }, isShort) => `${isShort ? 'R' : 'Round '}${round}`

/** The result, or the step in work, as one line. */
function lineOf(review, now, isShort) {
  const round = roundOf(review, isShort)
  if (!review.end) return { sign: 'running', text: nowOf(review, isShort), right: `${round}${isShort ? ' ' : ' · '}${clock(now - review.since)}`, isNow: true }
  const [sign, text] = ENDED[review.end](review, isShort), total = `Total ${clock(review.since - review.startedAt)}`
  return { sign, text, right: isShort ? total : `${round} · ${total}`, isNow: true }
}

/** The steps that are over: the earlier rounds as one, then this round. */
function rowsOver(review, fit) {
  const done = review.done.map((step) => fit((isShort) => {
    const row = OVER[step.what](step, isShort)
    return row && step.ms !== null ? { ...row, time: clock(step.ms) } : row
  }))
  return [review.earlier && fit((isShort) => earlierRounds(review, isShort)), ...done].filter(Boolean)
}

/** The step in work, and what comes next. */
function rowsAhead(review, now, fit) {
  const elapsed = now - review.since
  const inWork = fit((isShort) => ({ sign: 'running', text: nowOf(review, isShort), time: clock(elapsed) }))
  const next = nextOf(review).map((name) => fit((isShort) => ({ sign: 'notStarted', text: `Next · ${name(review, isShort)}` })))
  return [{ ...inWork, isNow: true, isDim: Math.floor(elapsed / 1000) % 2 === 1 }, ...next]
}

const lengthOf = ({ text, right = '', time }) => text.length + right.length + (time ? time.length + 1 : 0)

/** The long form of a row where it fits, otherwise the short one. */
function fitting(make, width) {
  if (width < NARROW) return make(true)
  const row = make(false)
  return !row || lengthOf(row) <= width - EDGE ? row : make(true)
}

const isOld = (review, now) => now - review.since > (review.end ? KEEP_MS : RUN_MS)
/** Is there anything to say about this review? The clock runs as long as there is. */
export const isVisible = (review, now) => Boolean(review && (review.end || review.step !== 'unknown') && !isOld(review, now))
/** The title and the space between the rows take three lines. */
const height = ({ steps }) => 3 + steps.length

/** Fewer rows, for a low window: first the steps that are over become one row, then what comes next goes. */
function lower(box, maxRows) {
  if (height(box) <= maxRows) return box
  const over = box.steps.filter(({ sign, isNow }) => sign === 'done' && !isNow)
  const joined = over.length > 1 ? { ...box, steps: [{ sign: 'done', text: `${over.length} done` }, ...box.steps.filter((step) => !over.includes(step))] } : box
  if (height(joined) <= maxRows) return joined
  const least = { ...joined, steps: joined.steps.filter(({ sign }) => sign !== 'notStarted') }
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
  const fit = (make) => fitting(make, width)
  const line = fit((isShort) => lineOf(review, now, isShort))
  const rows = review.end ? [{ ...line, right: undefined }] : rowsAhead(review, now, fit)
  const box = lower({
    title: review.size === 1 ? `Review with ${review.reviewer}` : 'Review', state: line.sign,
    right: review.end ? line.right : roundOf(review, width < NARROW), steps: [...rowsOver(review, fit), ...rows],
  }, maxRows)
  return box && (isOpen ?? !review.end) ? { box } : { line, canOpen: Boolean(box) }
}
