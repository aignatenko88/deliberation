// What the band says for each state, as rows of parts. No drawing here: the terminal and the app draw the same rows.

const KEEP_MS = 30 * 60_000

const strong = (text) => ({ text, bold: true })
const plain = (text) => ({ text })
const quiet = (text) => ({ text, dim: true })
const number = (value) => ({ text: String(value), bold: true, gold: true })
const isMany = ({ reviewer }) => / and |reviewers$/.test(reviewer)
const possessive = (name) => (name === 'The reviewer' ? "the reviewer's" : name.endsWith('s') ? `${name}'` : `${name}'s`)
const many = (n, one) => `${one}${n === 1 ? '' : 's'}`

/** Time that has passed, as 1:24 or 1:02:03. */
export function clock(ms) {
  const all = Math.max(0, Math.floor(ms / 1000))
  const [h, m, s] = [Math.floor(all / 3600), Math.floor(all / 60) % 60, all % 60]
  const two = (n) => String(n).padStart(2, '0')
  return h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`
}

function usual({ usual: range }) {
  if (!range) return []
  return [plain(range.low === range.high ? ` · Usually about ${range.high} min` : ` · Usually ${range.low}–${range.high} min`)]
}

const lastRound = ({ last }, isNarrow) => ({
  sign: 'done',
  parts: [quiet(`${isNarrow ? 'R' : 'Round '}${last.round} · ${last.found} found, ${last.fixed} fixed, ${last.rejected} rejected`)],
})

const RUNNING = {
  verdict: (review, now, isNarrow) => [
    { sign: 'running', parts: [strong('Claude is writing its verdict')] },
    { parts: [plain(`Before seeing ${possessive(review.reviewer)} verdict`)] },
    review.last ? lastRound(review, isNarrow) : { sign: 'notStarted', parts: [quiet(`Next · ${review.reviewer} ${isMany(review) ? 'review' : 'reviews'} the plan`)] },
  ],
  reading: (review, now, isNarrow) => [
    { sign: 'running', parts: [strong(`${review.reviewer} ${isMany(review) ? 'are' : 'is'} reading the ${review.round > 1 ? 'fixes' : 'plan'}`)] },
    { parts: [number(clock(now - review.since)), plain(' elapsed'), ...usual(review)] },
    review.last ? lastRound(review, isNarrow) : { sign: 'done', parts: [quiet('Claude recorded its own verdict')] },
  ],
  checking: (review) => [
    { sign: 'running', parts: [strong('Claude is checking findings')] },
    { parts: review.found ? [number(review.found), plain(` ${many(review.found, 'problem')} to check`)] : [plain('No new problems')] },
    { sign: 'done', parts: [quiet(`${review.reviewer} answered`)] },
  ],
  fixing: (review, now, isNarrow) => [
    { sign: 'running', parts: [strong(review.fixes ? 'Claude is making fixes' : 'Claude is preparing the next round')] },
    { parts: review.fixes ? [number(review.fixes), plain(` ${many(review.fixes, 'problem')} to fix`)] : [plain('Nothing to fix')] },
    { sign: 'notStarted', parts: [quiet(isNarrow || !review.fixes ? `Next · Round ${review.round + 1} with ${review.reviewer}` : `Next · ${review.reviewer} ${isMany(review) ? 'review' : 'reviews'} the fixes in round ${review.round + 1}`)] },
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
  failed: ({ reviewer, isSilent }) => [{ sign: 'failed', parts: [strong(isSilent ? `No answer from ${reviewer}` : 'The review ended without a result')] }],
  brokenOff: () => [{ sign: 'failed', parts: [strong('The review was broken off')] }],
}

/** The rows of the band, or none. A result stays until the next review, but not all day. */
export function rowsOf(review, now, isNarrow = false) {
  if (!review || (review.step === 'unknown' && !review.end) || (review.end && now - review.since > KEEP_MS)) return []
  if (review.end) return ENDED[review.end](review)
  const [first, ...rest] = RUNNING[review.step](review, now, isNarrow)
  return [{ ...first, right: `${isNarrow ? 'R' : 'Round '}${review.round}` }, ...rest]
}
