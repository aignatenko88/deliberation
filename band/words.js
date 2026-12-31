// What the band says for each state, as rows of parts. No drawing here: the terminal and the app draw the same rows.

/** A result stays for half an hour. A run that is left alone ends in the engine after two hours. */
const KEEP_MS = 30 * 60_000
const RUN_MS = 2 * 60 * 60_000

const strong = (text) => ({ text, bold: true })
const plain = (text) => ({ text })
const quiet = (text) => ({ text, dim: true })
const number = (value) => ({ text: String(value), bold: true, gold: true })
const isMany = ({ size }) => size > 1
/** Two names are long, so a narrow band says both. */
const who = ({ reviewer, size }, isNarrow) => (isNarrow && size === 2 ? 'Both' : reviewer)
const possessive = ({ reviewer, size }) => (!size ? "the reviewer's" : size > 2 ? `the ${reviewer}'` : `${reviewer}'s`)
const many = (n, one) => `${one}${n === 1 ? '' : 's'}`

/** Time that has passed, as 1:24 or 1:02:03. */
export function clock(ms) {
  const all = Math.max(0, Math.floor(ms / 1000))
  const [h, m, s] = [Math.floor(all / 3600), Math.floor(all / 60) % 60, all % 60]
  const two = (n) => String(n).padStart(2, '0')
  return h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`
}

function usual({ usual: range }, isNarrow) {
  if (!range) return []
  if (isNarrow) return [plain(` · usually ${range.low === range.high ? range.high : `${range.low}–${range.high}`} min`)]
  return [plain(range.low === range.high ? ` · Usually about ${range.high} min` : ` · Usually ${range.low}–${range.high} min`)]
}

/** What came of the last round. Nothing is said about a zero. */
function lastRound({ last }, isNarrow) {
  const name = `${isNarrow ? 'R' : 'Round '}${last.round} · `
  if (last.silent && !(last.spoke && last.found)) return { sign: 'failed', parts: [quiet(`${name}No answer from ${last.silent}`)] }
  const counts = ['found', 'fixed', 'rejected', 'postponed'].filter((word) => last[word]).map((word) => `${last[word]} ${word}`)
  return { sign: 'done', parts: [quiet(name + (counts.join(', ') || 'Nothing found') + (last.silent ? `, ${last.silent} silent` : ''))] }
}

/** Who answered. A silent reviewer is never shown as one that did. */
function voices({ voices, reviewer }) {
  const { spoke, silent } = voices ?? {}
  if (!spoke && silent) return { sign: 'failed', parts: [quiet(`${silent} did not answer`)] }
  return { sign: 'done', parts: [quiet(`${spoke || reviewer} answered${silent ? `, ${silent} did not` : ''}`)] }
}

/** A reviewer failed so often that no other round comes. */
const closing = ({ absent, isMute }, isNarrow) => [
  { sign: 'running', parts: [strong(isNarrow ? 'Claude ends the review' : 'Claude is closing the review')] },
  { sign: 'failed', parts: [quiet(`${absent} ${isMute ? 'did not answer' : 'gave no usable answer'} twice`)] },
]

const RUNNING = {
  verdict: (review, now, isNarrow) => review.absent ? closing(review, isNarrow) : [
    { sign: 'running', parts: [strong(isNarrow ? 'Claude writes its verdict' : 'Claude is writing its verdict')] },
    { parts: [plain(`Before seeing ${isNarrow && isMany(review) ? 'their' : possessive(review)} verdict${isMany(review) ? 's' : ''}`)] },
    review.last ? lastRound(review, isNarrow) : { sign: 'notStarted', parts: [quiet(`Next · ${review.reviewer} ${isMany(review) ? 'review' : 'reviews'} the plan`)] },
  ],
  asking: (review, now, isNarrow) => review.absent ? closing(review, isNarrow) : [
    { sign: 'running', parts: [strong(`Claude ${isNarrow ? 'asks' : 'is asking'} ${review.size === 2 && isNarrow ? 'both' : review.reviewer}`)] },
    { sign: 'done', parts: [quiet('Claude recorded its own verdict')] },
  ],
  reading: (review, now, isNarrow) => [
    { sign: 'running', parts: [strong(`${who(review, isNarrow)} ${isMany(review) ? isNarrow ? 'read' : 'are reading' : isNarrow ? 'reads' : 'is reading'} the ${review.round === 1 ? 'plan' : review.last?.fixed ? 'fixes' : 'plan again'}`)] },
    { parts: [number(clock(now - review.since)), plain(' elapsed'), ...usual(review, isNarrow)] },
    review.last ? lastRound(review, isNarrow) : { sign: 'done', parts: [quiet('Claude recorded its own verdict')] },
  ],
  checking: (review, now, isNarrow) => review.voices?.found ? [
    { sign: 'running', parts: [strong(isNarrow ? 'Claude checks findings' : 'Claude is checking findings')] },
    { parts: [number(review.voices.found), plain(` ${many(review.voices.found, review.voices.isConditional ? 'condition' : 'problem')} to check`)] },
    voices(review),
  ] : [
    { sign: 'running', parts: [strong(review.voices?.isYes ? isNarrow ? 'Claude ends the round' : 'Claude is finishing the round' : isNarrow ? 'Claude reads the answer' : 'Claude is reading the answer')] },
    voices(review),
  ],
  fixing: (review, now, isNarrow) => review.absent ? closing(review, isNarrow) : [
    { sign: 'running', parts: [strong(review.fixes ? 'Claude is making fixes' : isNarrow ? 'Claude prepares a round' : 'Claude is preparing the next round')] },
    { parts: review.fixes ? [number(review.fixes), plain(` ${many(review.fixes, 'problem')} to fix`)] : [plain('Nothing to fix')] },
    { sign: 'notStarted', parts: [quiet(isNarrow || !review.fixes ? `Next · Round ${review.round + 1} with ${isNarrow && review.size === 2 ? 'both' : review.reviewer}` : `Next · ${review.reviewer} ${isMany(review) ? 'review' : 'reviews'} the fixes in round ${review.round + 1}`)] },
  ],
}

const ENDED = {
  agreed: ({ conditions }) => [{ sign: 'done', parts: [strong('Agreed'), ...(conditions ? [plain(' · '), number(conditions), plain(` ${many(conditions, 'condition')}`)] : [])] }],
  yourTurn: ({ open }) => [
    { sign: 'yourTurn', parts: [strong('Your turn'), plain(' · Choose in the chat')] },
    ...(open ? [{ sign: 'unclear', parts: [number(open), plain(` ${many(open, 'point')} still open`)] }] : []),
  ],
  decided: ({ open }) => [{ sign: 'unclear', parts: [strong('Not agreed'), ...(open ? [plain(' · '), number(open), plain(` ${many(open, 'point')} open`)] : [])] }],
  unclear: () => [{ sign: 'unclear', parts: [strong('Not agreed')] }],
  failed: ({ silent, isMute }) => [{ sign: 'failed', parts: [strong(silent ? `${isMute ? 'No' : 'No usable'} answer from ${silent}` : 'The review ended without a result')] }],
  brokenOff: () => [{ sign: 'failed', parts: [strong('The review was broken off')] }],
}

/** The rows of the band, or none. A result stays until the next review, but not all day. */
export function rowsOf(review, now, isNarrow = false) {
  if (!review || (review.step === 'unknown' && !review.end) || now - review.since > (review.end ? KEEP_MS : RUN_MS)) return []
  if (review.end) return ENDED[review.end](review)
  const [first, ...rest] = RUNNING[review.step](review, now, isNarrow)
  const isDim = review.step === 'reading' && Math.floor((now - review.since) / 1000) % 2 === 1
  return [{ ...first, isDim, right: `${isNarrow ? 'R' : 'Round '}${review.round}` }, ...rest]
}

/** At the start: that there are two looks, and how to change them. */
export const hintRows = (isNarrow = false) => [
  { sign: 'notStarted', parts: [strong('Reviews have two looks'), ...(isNarrow ? [] : [plain(' · full and minimal')])] },
  { parts: [quiet(isNarrow ? 'Change: /deliberation:look' : 'Change it any time with /deliberation:look')] },
]
