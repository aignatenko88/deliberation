// The band above the message box while Deliberation reviews something. It shows, it never asks and never stops a call.

import { atom, read, update } from 'claude-code'

import { answered, begin, brokenOff, finish, replyOf } from './review.js'
import { NARROW, viewOf } from './view.js'
import { hintRows, rowsOf } from './words.js'

const TOOL = /^mcp__.*deliberation.*__consensus-step$/
const current = atom({ plugin: 'deliberation', key: 'review' }, null)
const tick = atom({ plugin: 'deliberation', key: 'now' }, 0)
const isHinted = atom({ plugin: 'deliberation', key: 'hint' }, false)
/** So many starts show the hint about the looks. */
const HINTS = 3

/** Every second while a reviewer reads, for the clock. Every minute otherwise, so that an old state goes away. */
const beat = { timer: null, ms: 0 }
function follow($, review) {
  const ms = !review ? 0 : review.step === 'reading' && !review.end ? 1000 : 60_000
  if (beat.ms === ms) return
  beat.timer?.cancel()
  beat.ms = ms
  beat.timer = ms ? $.clock.every(ms, async () => {
    const now = await $.clock.now()
    await update($, tick, () => now)
    if (!rowsOf(await read($, current), now).length) follow($, null)
  }) : null
}

async function change($, how) {
  const now = await $.clock.now()
  let after = null
  await update($, tick, () => now)
  await update($, current, (review) => (after = how(review, now)))
  follow($, after)
}
/** One change after the other. The call itself starts at once and never waits for the first of them. */
let changes = Promise.resolve()
const inTurn = (work) => (changes = changes.then(() => quietly(work())))
/** A fault of the band must never reach the review. */
const quietly = async (work) => { try { await work } catch { /* the band stays as it was */ } }

export const register = (on) => {
  on('session.start', async ($, e, next) => {
    if (e.isInteractive) await inTurn(async () => {
      const count = await $.store.get('hints'), shown = Number.isInteger(count) ? count : 0
      if (shown >= HINTS) return
      await $.store.set('hints', shown + 1)
      await update($, isHinted, () => true)
    })
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    if (e.tool === 'AskUserQuestion') {
      const reply = await next(e)
      await quietly(change($, answered))
      return reply
    }
    // What a subagent does is not in this chat, and nobody can choose there.
    if (!TOOL.test(e.tool) || e.agentId !== undefined) return next(e)
    void inTurn(() => change($, (review, now) => begin(review, e, now)))
    let reply
    try {
      reply = await next(e)
    } catch (error) {
      await inTurn(() => change($, (review, now) => brokenOff(review, e, now)))
      throw error
    }
    await inTurn(() => change($, (review, now) => finish(review, e, replyOf(reply?.result ?? reply?.content), now)))
    return reply
  })

  on('prompt.submit', async ($, e, next) => {
    await quietly(update($, isHinted, () => false))
    await quietly(change($, answered))
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const review = await read($, current)
    const isNarrow = e.props.bodyColumns < NARROW, state = e.props.hasSurvey ? [] : rowsOf(review, await read($, tick), isNarrow)
    const rows = !state.length && !e.props.hasSurvey && (await read($, isHinted)) ? hintRows(isNarrow) : state
    if (!rows.length) return next(e)
    return viewOf($.ui.resolve(e), e.surface, rows, review?.isMinimal)
  })
}
