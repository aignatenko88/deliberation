// The look that the person chose. One small file holds it for all plugins with a band, whoever they are from. Pure.

const DESIGN = 'Quiet'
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
export function settingOf(text) {
  const { look, mode, isKnown } = fieldsOf(text)
  return { look: LOOKS.includes(look) ? look : null, mode: MODES.includes(mode) ? mode : null, isKnown: isKnown === true }
}

export const isWord = (word) => LOOKS.includes(word) || MODES.includes(word)

/** The fields to write after a word. A mode is one of the full look; what the file holds beside that stays. */
export function changed(fields, word) {
  return { ...fields, ...(MODES.includes(word) ? { look: 'full', mode: word } : LOOKS.includes(word) ? { look: word } : {}), isKnown: true }
}

/** One line: what is on, and the word for the other. */
export const lineOf = (look) => (look === 'minimal' ? 'Look: minimal · with design: /look full' : `Look: ${DESIGN} · plain: /look minimal`)
/** What `/look` alone says. */
export const allOf = (look) => (look === 'minimal' ? 'Look: minimal · /look full, sample' : `Look: ${DESIGN} · /look minimal, sample`)
export const HELP = 'Say /look, or /look with minimal, full or sample.'

const base = { round: 1, reviewer: 'GPT', size: 1, usual: { low: 3, high: 6 }, last: null, voices: null, fixes: 0 }
const answered = { spoke: 'GPT', silent: '', found: 4, isConditional: false, isYes: false }
const STATES = {
  reading: { ...base, step: 'reading' },
  checking: { ...base, step: 'checking', voices: answered },
  fixing: { ...base, step: 'fixing', fixes: 3 },
  turn: { ...base, step: 'checking', end: 'yourTurn', open: 2 },
  agreed: { ...base, step: 'checking', end: 'agreed', conditions: 1 },
  failed: { ...base, step: 'reading', end: 'failed', silent: 'GPT', isMute: true },
}
export const SAMPLES = Object.keys(STATES)
/** A made-up review, to look at. @param {string} name @param {number} now */
export const sampleOf = (name, now) => (Object.hasOwn(STATES, name) ? { ...STATES[name], name, since: now - (name === 'reading' ? 84_000 : 0) } : null)
