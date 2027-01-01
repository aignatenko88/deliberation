// How the band looks: signs in a terminal, field banners everywhere else.

import { banner, stillBanner } from './banners.js'
import { owl } from './owl.js'

const SIGN = { done: '✓', running: '→', yourTurn: '!', failed: '×', unclear: '?', notStarted: '·' }
// Names of the theme, so that they can be read on a light terminal too. The banners have their own colours.
const COLOUR = { done: 'success', running: 'suggestion', yourTurn: 'claude', failed: 'error', unclear: 'warning', notStarted: 'inactive' }
const OWL = 32
/** Behind the step in work. Thin enough for a dark and a light program. */
const TINT = { done: '#93bd6a26', running: '#74a7e626', yourTurn: '#ec8a5e26', failed: '#f0706a26', unclear: '#e0ac4a26' }
const MEANS = { done: 'Done', running: 'Running', yourTurn: 'Open', failed: 'Failed', unclear: 'Unclear', notStarted: 'Next' }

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
  const signOf = ({ sign, isDim }) => (hasPictures ? h(Svg, { source: bannerOf(sign), alt: MEANS[sign], width: 18, height: 18 })
    : h(Text, { color: COLOUR[sign], ...(isDim && !isPlain ? { dimColor: true } : { bold: true }) }, SIGN[sign]))
  const styleOf = ({ sign, isNow }) => (!isNow && sign !== 'failed' ? { dimColor: true } : { ...(isNow ? { bold: true } : {}), ...(isPlain ? {} : { color: COLOUR[sign] }) })
  const cut = isTerminal ? { wrap: 'truncate-end' } : {}
  const quiet = (text) => h(Box, { flexShrink: 0 }, h(Text, { dimColor: true }, text))
  const roomy = isTerminal ? {} : { paddingX: gap, paddingY: 0.25 }
  // The sign keeps its place at the left. In a very narrow panel the words go on below themselves; in a terminal they are cut.
  // The width counts letters, so plain signs of different widths still stand above each other.
  const row = (item, ...last) => h(Box, { ...horizontal, ...roomy, ...(item.isNow && hasPictures ? { backgroundColor: TINT[item.sign] } : {}) },
    h(Box, { flexShrink: 0, ...(isPlain && !isTerminal ? { width: 2 } : {}) }, signOf(item)),
    h(Box, { flexGrow: 1, flexShrink: 1 }, h(Text, { ...cut, ...styleOf(item) }, item.text)),
    ...(item.time ? [h(Box, { flexShrink: 0 }, h(Text, styleOf(item), item.time))] : []), ...last)
  const fold = (label) => (Button && onFold ? [h(Button, { key: 'fold', label, plain: true, dimColor: true, onPress: onFold })] : [])
  if (line) return row(line, ...(line.right ? [quiet(line.right)] : []), ...(canOpen ? fold('›') : []))
  return h(Box, { flexDirection: 'column' },
    h(Box, { ...horizontal, ...roomy }, ...(hasOwl ? [h(Svg, { source: owl(box.state), alt: ' ', width: OWL, height: OWL })] : []),
      h(Box, { flexGrow: 1, flexShrink: 1 }, h(Text, { ...cut, ...(isTerminal ? {} : { bold: true }) }, box.title)), quiet(box.right), ...fold('⌄')),
    ...box.steps.map((step) => row(step)))
}
