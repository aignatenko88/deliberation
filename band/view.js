// How the band looks: signs in a terminal, field banners everywhere else.

import { banner, NO_BANNER, stillBanner } from './banners.js'
import { owl } from './owl.js'

const SIGN = { done: '✓', running: '→', yourTurn: '!', failed: '×', unclear: '?', notStarted: '·' }
// Names of the theme, so that they can be read on a light terminal too. The banners have their own colours.
const COLOUR = { done: 'success', running: 'suggestion', yourTurn: 'claude', failed: 'error', unclear: 'warning', notStarted: 'inactive' }
/** Behind the step in work. Thin enough for a dark and a light program. */
const TINT = { done: '#93bd6a26', running: '#74a7e626', yourTurn: '#ec8a5e26', failed: '#f0706a26', unclear: '#e0ac4a26' }
const MEANS = { done: 'Done', running: 'Running', yourTurn: 'Needs your input', failed: 'Failed', unclear: 'Open', notStarted: 'Not started' }

/**
 * @param {any} elements what the surface can draw @param {string} surface @param {any} band
 * @param {{ isMinimal?: boolean, onFold?: () => unknown }} [how] minimal: signs in place of banners and nothing that moves
 */
export function viewOf({ Box, Text, Svg, Button }, surface, { box, line, canOpen }, { isMinimal = false, onFold } = {}) {
  const isTerminal = surface === 'terminal', isPlain = isMinimal || (!isTerminal && !Svg)
  const gap = isTerminal ? 1 : 'sm'
  const horizontal = { gap, flexWrap: 'nowrap', alignItems: isTerminal ? 'flex-start' : 'center' }
  // Only one thing moves: the owl over the list, or the banner of a single line.
  const hasPictures = !isTerminal && !isPlain, hasOwl = hasPictures && !line, bannerOf = hasOwl ? stillBanner : banner
  const signOf = ({ sign, isDim }, size) => {
    if (hasPictures) return h(Svg, { source: sign ? bannerOf(sign) : NO_BANNER, alt: sign ? MEANS[sign] : ' ', width: size, height: size })
    if (!sign) return h(Text, null, ' ')
    return h(Text, { color: COLOUR[sign], ...(isDim && !isPlain ? { dimColor: true } : { bold: true }) }, SIGN[sign])
  }
  const styleOf = ({ sign, isNow }) => (!isNow && sign !== 'failed' ? { dimColor: true } : { ...(isNow ? { bold: true } : {}), ...(isPlain ? {} : { color: COLOUR[sign] }) })
  const cut = isTerminal ? { wrap: 'truncate-end' } : {}
  const quiet = (text) => h(Box, { flexShrink: 0 }, h(Text, { dimColor: true }, text))
  // The sign keeps its place at the left. In a very narrow panel the words go on below themselves; in a terminal they are cut.
  // The width counts letters, so plain signs of different widths still stand above each other.
  const row = (item, { size = 18, ...props } = {}, ...last) => h(Box, { ...horizontal, ...props },
    h(Box, { flexShrink: 0, ...(isPlain && !isTerminal ? { width: 2 } : {}) }, signOf(item, size)),
    h(Box, { flexGrow: 1, flexShrink: 1 }, h(Text, cut, h(Text, styleOf(item), item.text), ...(item.more ? [h(Text, null, ` · ${item.more}`)] : []))),
    ...(item.time ? [quiet(item.time)] : []), ...last)
  const fold = (label) => (Button && onFold ? [h(Button, { key: 'fold', label, plain: true, dimColor: true, onPress: onFold })] : [])
  if (line) return row({ ...line, isNow: true }, {}, ...(line.right ? [quiet(line.right)] : []), ...(canOpen ? fold('›') : []))
  const airy = isTerminal ? {} : { paddingY: 0.2 }
  const step = (item) => [
    row(item, { ...airy, ...(item.isNow && hasPictures ? { backgroundColor: TINT[item.sign] } : {}) }),
    ...(item.helpers ?? []).map((helper) => row(helper, { size: 12, paddingLeft: isTerminal ? 2 : 'lg' })),
  ]
  return h(Box, { flexDirection: 'column' },
    h(Box, horizontal, ...(hasOwl ? [h(Svg, { source: owl(box.state), alt: ' ', width: 44, height: 44 })] : []), h(Box, { flexGrow: 1, flexShrink: 1 }, h(Text, { bold: true, ...cut }, box.title)), quiet(box.right), ...fold('⌄')),
    h(Box, { flexDirection: 'column', borderStyle: 'round', borderColor: 'promptBorder', paddingX: gap, ...airy }, ...box.steps.flatMap(step)),
    ...(box.note ? [h(Text, { dimColor: true, ...cut }, box.note)] : []))
}
