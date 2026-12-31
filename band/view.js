// How the rows of the band look: signs in a terminal, field banners everywhere else.

import { banner, NO_BANNER } from './banners.js'

/** Below this many cells the words get their short form. */
export const NARROW = 58
const SIGN = { done: '✓', running: '→', yourTurn: '!', failed: '×', unclear: '?', notStarted: '·' }
// Names of the theme, so that they can be read on a light terminal too. The banners have their own colours.
const COLOUR = { done: 'success', running: 'suggestion', yourTurn: 'claude', failed: 'error', unclear: 'warning', notStarted: 'inactive' }
const NUMBER = 'warning'
const MEANS = { done: 'Done', running: 'Running', yourTurn: 'Your turn', failed: 'Failed', unclear: 'Open', notStarted: 'Not started' }

/**
 * @param {any} elements what the surface can draw @param {string} surface @param {any[]} rows
 * @param {boolean} [isMinimal] signs in place of banners and nothing that moves; also where no banner can be drawn
 */
export function viewOf({ Box, Text, Svg }, surface, rows, isMinimal = false) {
  const isTerminal = surface === 'terminal', isPlain = isMinimal || (!isTerminal && !Svg)
  const sign = ({ sign: state, isDim }) => {
    if (!isTerminal && !isPlain) return h(Svg, { source: state ? banner(state) : NO_BANNER, alt: state ? MEANS[state] : ' ', width: 18, height: 18 })
    if (!state) return h(Text, { dimColor: true }, isPlain ? ' ' : '│')
    return h(Text, { color: COLOUR[state], ...(isDim && !isPlain ? { dimColor: true } : { bold: true }) }, SIGN[state])
  }
  const part = ({ text, bold, dim, gold }) => h(Text, { ...(bold ? { bold: true } : {}), ...(dim ? { dimColor: true } : {}), ...(gold && isTerminal && !isPlain ? { color: NUMBER } : {}) }, text)
  // The sign keeps its place at the left. In a very narrow panel the words go on below themselves; in a terminal they are cut.
  // The width counts letters, so plain signs of different widths still stand above each other.
  const line = (row) => h(Box, { gap: isTerminal ? 1 : 'sm', flexWrap: 'nowrap', alignItems: 'flex-start' },
    h(Box, { flexShrink: 0, ...(isPlain && !isTerminal ? { width: 2 } : {}) }, sign(row)),
    h(Box, { flexGrow: 1, flexShrink: 1 }, h(Text, isTerminal ? { wrap: 'truncate-end' } : {}, ...row.parts.map(part))),
    ...(row.right ? [h(Box, { flexShrink: 0 }, h(Text, { dimColor: true }, row.right))] : []))
  return h(Box, { flexDirection: 'column' }, ...rows.map(line))
}
