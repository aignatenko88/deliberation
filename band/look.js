// The look that the person chose. One small file holds it for all plugins with a band, whoever they are from. Pure.

const LOOKS = ['full', 'minimal']
/** Other plugins have a dark and a light design. Ours follows the program, and keeps the choice for them. */
const MODES = ['dark', 'light', 'auto']

export function fieldsOf(text) {
  try {
    const fields = JSON.parse(text)
    return fields && typeof fields === 'object' && !Array.isArray(fields) ? fields : {}
  } catch {
    return {}
  }
}

/** `look` is null while nobody has chosen one here. */
export function settingOf({ look, isKnown }) {
  return { look: LOOKS.includes(look) ? look : null, isKnown: isKnown === true }
}

export const isWord = (word) => LOOKS.includes(word) || MODES.includes(word)

/** The fields to write after a word. A mode is one of the full look; what the file holds beside that stays. */
export function changed(fields, word) {
  return { ...fields, ...(MODES.includes(word) ? { look: 'full', mode: word } : LOOKS.includes(word) ? { look: word } : {}), isKnown: true }
}

/** Stands above the message box until the first message: what the line is about, and the word for the other look. */
export const hintOf = (look) => (look === 'minimal' ? 'Review icons · /look full' : 'Review · text only with /look minimal')
/** What a change says: what is on, and the word for the other. */
export const lineOf = (look) => (look === 'minimal' ? 'Look: minimal · with icons: /look full' : 'Look: full · text only: /look minimal')
/** What `/look` alone says. */
export const allOf = (look) => (look === 'minimal' ? 'Look: minimal · /look full, sample' : 'Look: full · /look minimal, sample')
export const HELP = 'Say /look, or /look with minimal, full or sample.'

const answered = { spoke: 'GPT', silent: '', finders: 'GPT', found: 4, isConditional: false, isYes: false, size: 1, isOneFinder: true }
const VERDICT = { what: 'verdict', ms: 42_000, voices: null }, READ = { what: 'reading', ms: 238_000, voices: answered }, CHECKED = { what: 'checking', ms: 72_000, voices: answered }
const base = { round: 1, reviewer: 'GPT', size: 1, done: [VERDICT], earlier: null, last: null, voices: null }
const second = { ...base, round: 2, earlier: { from: 1, to: 1, ms: 487_000, found: 4, fixed: 3, rejected: 1, postponed: 0, silent: '', silences: 0, isMute: false }, last: { round: 1, totalFixes: 3 } }
const STATES = {
  reading: { ...base, step: 'reading' },
  two: { ...base, step: 'reading', reviewer: 'GPT and Gemini', size: 2 },
  checking: { ...base, step: 'checking', done: [VERDICT, READ], voices: answered },
  fixing: { ...base, step: 'fixing', done: [VERDICT, READ, CHECKED], last: { totalFixes: 3 } },
  again: { ...second, step: 'reading' },
  turn: { ...second, step: 'checking', done: [VERDICT, READ, CHECKED], end: 'yourTurn', open: 2 },
  agreed: { ...second, step: 'checking', end: 'agreed', conditions: 1 },
  failed: { ...base, step: 'reading', end: 'failed', silent: 'GPT', isMute: true },
}
export const SAMPLES = Object.keys(STATES)
/** A made-up review, to look at. @param {string} name @param {number} now */
export const sampleOf = (name, now) => {
  const state = Object.hasOwn(STATES, name) ? STATES[name] : null
  return state && { ...state, name, since: now - (state.end ? 0 : 84_000), startedAt: now - 571_000 }
}
