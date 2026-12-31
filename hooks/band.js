// The band above the message box while Deliberation reviews something. It shows, it never asks and never stops a call.

import { atom, read, update } from 'claude-code'

import { banner } from './banners.js'
import { answered, begin, brokenOff, finish, replyOf, told, untold } from './review.js'
import { rowsOf } from './words.js'

const TOOL = /^mcp__.*deliberation.*__consensus-step$/
const NARROW = 58
const SIGN = { done: '✓', running: '→', yourTurn: '!', failed: '×', unclear: '?', notStarted: '·' }
const COLOUR = { done: '#93bd6a', running: '#74a7e6', yourTurn: '#ec8a5e', failed: '#f0706a', unclear: '#e0ac4a', notStarted: '#a3967c' }
const GOLD = '#e0ac4a'
const MEANS = { done: 'Done', running: 'Running', yourTurn: 'Your turn', failed: 'Failed', unclear: 'Open', notStarted: 'Not started' }

const current = atom({ plugin: 'deliberation', key: 'review' }, null)
const tick = atom({ plugin: 'deliberation', key: 'now' }, 0)

let timer = null
function follow($, review) {
  const isWaiting = !!review && !review.end && review.step === 'reading'
  if (isWaiting && !timer) timer = $.clock.every(1000, async () => { const now = await $.clock.now(); await update($, tick, () => now) })
  if (!isWaiting && timer) { timer.cancel(); timer = null }
}

async function change($, how) {
  const now = await $.clock.now()
  let after = null
  await update($, tick, () => now)
  await update($, current, (review) => (after = how(review, now)))
  follow($, after)
}
/** A fault of the band must never reach the review. */
const quietly = async (work) => { try { await work } catch { /* the band stays as it was */ } }

export const register = (on) => {
  on('tool.call', async ($, e, next) => {
    if (e.tool === 'AskUserQuestion') {
      const reply = await next(e)
      await quietly(change($, answered))
      return reply
    }
    if (!TOOL.test(e.tool)) return next(e)
    await quietly(change($, (review, now) => begin(review, e, now)))
    let reply
    try {
      reply = await next(e)
    } catch (error) {
      await quietly(change($, brokenOff))
      throw error
    }
    await quietly(change($, (review, now) => finish(review, e, replyOf(reply?.result ?? reply?.content), now)))
    return reply
  })

  on('prompt.submit', async ($, e, next) => {
    await quietly(change($, answered))
    return next(e)
  })

  on('classic.Stop', async ($, e, next) => {
    const result = await next(e)
    let missing = null
    await quietly((async () => {
      const review = await read($, current)
      if (!e.stop_hook_active) missing = untold(review, e.last_assistant_message)
      if (review?.end && !review.isTold) await change($, told)
    })())
    return missing ? { ...result, additionalContext: [...(result?.additionalContext ?? []), missing] } : result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const isTerminal = e.surface === 'terminal'
    const rows = e.props.hasSurvey ? [] : rowsOf(await read($, current), await read($, tick), e.props.bodyColumns < NARROW)
    if (!rows.length) return next(e)
    const { Box, Text, Svg } = $.ui.resolve(e)
    const sign = (state) => {
      if (!state) return h(Box, { width: isTerminal ? 1 : 18 }, h(Text, { dimColor: true }, isTerminal ? '│' : ' '))
      if (isTerminal || !Svg) return h(Text, { color: COLOUR[state], bold: true }, SIGN[state])
      return h(Svg, { source: banner(state), alt: MEANS[state], width: 18, height: 18 })
    }
    const part = ({ text, bold, dim, gold }) => h(Text, { ...(bold ? { bold: true } : {}), ...(dim ? { dimColor: true } : {}), ...(gold && isTerminal ? { color: GOLD } : {}) }, text)
    const line = ({ sign: state, parts, right }) => h(Box, { gap: isTerminal ? 1 : 'sm' }, sign(state), h(Text, null, ...parts.map(part)), ...(right ? [h(Box, { flexGrow: 1 }), h(Text, { dimColor: true }, right)] : []))
    return h(Box, { flexDirection: 'column' }, ...rows.map(line))
  })
}
