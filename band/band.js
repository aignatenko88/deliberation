// The band above the message box while Deliberation reviews something. It shows, it never asks and never stops a call.

import { atom, read, update } from 'claude-code'

import { allOf, changed, fieldsOf, HELP, isWord, lineOf, SAMPLES, sampleOf, settingOf } from './look.js'
import { answered, begin, brokenOff, finish, isAbout, isPerson, landed, readBack, reportOf, settles } from './review.js'
import { viewOf } from './view.js'
import { bandOf, isVisible } from './words.js'

const TOOL = /^mcp__.*deliberation.*__consensus-step$/
/** The key changes with the shape of its value: a session from before an update must not show a review that no longer fits. */
const current = atom({ plugin: 'deliberation', key: 'steps' }, null)
/** The call that goes on in the background, and the words with which Claude Code took it over. */
const away = atom({ plugin: 'deliberation', key: 'away' }, null)
const tick = atom({ plugin: 'deliberation', key: 'now' }, 0)
const isHinted = atom({ plugin: 'deliberation', key: 'hint' }, false)
const sample = atom({ plugin: 'deliberation', key: 'sample' }, null)
const redrawn = atom({ plugin: 'deliberation', key: 'redrawn' }, 0)
/** What the person folded or opened: one review, and either its steps or its result. */
const folded = atom({ plugin: 'deliberation', key: 'folded' }, null)

/** Every second while a step runs, for its clock. Every minute afterwards, so that an old result goes away. */
const beat = { timer: null, ms: 0 }
function follow($, review) {
  const ms = !review ? 0 : review.end ? 60_000 : 1000
  if (beat.ms === ms) return
  beat.timer?.cancel()
  beat.ms = ms
  beat.timer = ms ? $.clock.every(ms, async () => {
    const now = await $.clock.now()
    await update($, tick, () => now)
    if (!isVisible((await read($, sample)) ?? (await read($, current)), now)) follow($, null)
  }) : null
}

async function change($, how) {
  const now = await $.clock.now()
  let after = null
  await update($, tick, () => now)
  await update($, current, (review) => (after = how(review, now)))
  follow($, (await read($, sample)) ?? after)
}
/** A call has come back. One that goes on in the background is remembered until its report or a later reply comes. */
async function settle($, call, raw) {
  const { reply, host } = readBack(raw), waiting = await read($, away)
  if (host && call.action !== 'rate') return update($, away, () => ({ call: { action: call.action, sessionId: call.sessionId }, host }))
  if (waiting && settles(waiting, call, reply)) await update($, away, () => null)
  await change($, (review, now) => finish(review, call, reply, now))
}
/** A task in the background has ended. Each report counts once, and only for the call that we wait for. */
async function hear($, text) {
  const report = reportOf(text), waiting = await read($, away)
  if (!isAbout(report, waiting)) return
  await update($, away, () => null)
  await change($, (review, now) => landed(review, waiting.call, report, now))
}
/** One change after the other. The call itself starts at once and never waits for the first of them. */
let changes = Promise.resolve()
const inTurn = (work) => (changes = changes.then(() => quietly(work)))
/** A fault of the band must never reach the review, also not one before the first await. */
const quietly = async (work) => { try { await work() } catch { /* the band stays as it was */ } }

const stageOf = ({ id, name, end }) => `${name ?? id}/${end ? 'over' : 'runs'}`
/** Undefined until the person has pressed the button of this stage. */
const isOpenNow = async ($, review) => { const choice = await read($, folded); return choice?.stage === stageOf(review) ? choice.isOpen : undefined }

const COMMAND = 'look', PLUGIN = 'deliberation'
const FILE = '/.config/plugin-look/look.json'
/** The choice stands in the module, so that /clear does not lose it. */
const live = { setting: settingOf({}), isOurs: false }

/** The file for all plugins with a band. Read again before each change, because another plugin can write it too. */
async function readLook($) {
  const home = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE'))
  const path = home ? home + FILE : null
  const text = path ? await $.fs.read(path).catch(() => '') : ''
  return { path, fields: fieldsOf(text) }
}
async function applyLook($, fields) {
  live.setting = settingOf(fields)
  await update($, redrawn, (n) => n + 1)
}
const reloadLook = async ($) => applyLook($, (await readLook($)).fields)
/** What the person sees now: their choice for all plugins, or the key `look` of our own config. */
const lookNow = async ($) => live.setting.look ?? ((await read($, current))?.isMinimal ? 'minimal' : 'full')

/** The plugin that has the command first keeps it. */
async function registerLook($) {
  const commands = await $.command.list().catch(() => [])
  live.isOurs = !commands.some(({ name, plugin }) => name === COMMAND && plugin !== PLUGIN)
  if (live.isOurs) await $.command.register({ name: COMMAND, description: 'Change the look of reviews: with design or minimal, or show a sample', argumentHint: '[minimal|full|sample NAME]', immediate: true })
}

async function showSample($, name = SAMPLES[0]) {
  const now = await $.clock.now(), made = sampleOf(name, now), shown = await read($, sample)
  if (!made) return $.ui.toast(`Say /look sample with ${SAMPLES.join(', ')}.`)
  const next = shown?.name === name ? null : made
  await update($, tick, () => now)
  await update($, sample, () => next)
  follow($, next ?? (await read($, current)))
  $.ui.toast(next ? 'This is a sample. The same command takes it away.' : 'The sample is gone.')
}

/** `/look` with a word changes the look at once, and alone it says what there is. */
async function runLook($, args) {
  const [word, name] = String(args ?? '').trim().toLowerCase().split(/\s+/)
  if (word === 'sample') return showSample($, name)
  if (word && !isWord(word)) return $.ui.toast(HELP)
  const { path, fields: previous } = await readLook($), fields = changed(previous, word)
  await applyLook($, fields)
  await update($, isHinted, () => false)
  $.ui.toast((word ? lineOf : allOf)(await lookNow($)))
  try {
    if (!path) throw new Error('no home folder')
    await $.fs.write(path, `${JSON.stringify(fields)}\n`)
  } catch {
    $.ui.toast('The look could not be kept for the next chat.')
  }
}

export const register = (on) => {
  on('session.start', async ($, e, next) => {
    // Not in the queue of the review: a slow disk must never hold its replies.
    await quietly(async () => {
      await reloadLook($)
      // Not only when `isInteractive`: VS Code and the desktop app say false there, though a person sits in front of them.
      await registerLook($)
      // Only the plugin that answers `/look` names it, so that one hint stands there and not one for each plugin.
      await update($, isHinted, () => live.isOurs && !live.setting.isKnown)
    })
    return next(e)
  })

  on('command.run', { command: COMMAND }, async ($, e, next) => {
    if (!live.isOurs) return next(e)
    await quietly(() => runLook($, e.args))
    return {}
  })

  // Whichever plugin answers `/look`: the choice counts here as soon as it stands in the shared file.
  on('fs.write', async ($, e, next) => {
    const done = await next(e)
    if (String(e.path).replaceAll('\\', '/').endsWith(FILE)) await quietly(async () => {
      await reloadLook($)
      if (live.setting.isKnown) await update($, isHinted, () => false)
    })
    return done
  })

  on('tool.call', async ($, e, next) => {
    if (e.tool === 'AskUserQuestion') {
      const reply = await next(e)
      await quietly(() => change($, answered))
      return reply
    }
    // What a subagent does is not in this chat, and nobody can choose there.
    if (!TOOL.test(e.tool) || e.agentId !== undefined) return next(e)
    const clearSample = () => update($, sample, () => null)
    void inTurn(clearSample)
    void inTurn(() => change($, (review, now) => begin(review, e, now)))
    // Another session may have changed the look.
    if (e.action === 'init') void quietly(() => reloadLook($))
    let reply
    try {
      reply = await next(e)
    } catch (error) {
      await inTurn(() => change($, (review, now) => brokenOff(review, e, now)))
      throw error
    }
    await inTurn(clearSample)
    await inTurn(() => settle($, e, reply))
    return reply
  })

  on('prompt.submit', async ($, e, next) => {
    await quietly(() => update($, isHinted, () => false))
    await quietly(() => update($, sample, () => null))
    if (e.origin?.kind === 'task-notification') await inTurn(() => hear($, e.text))
    if (isPerson(e.origin)) await quietly(() => change($, answered))
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const review = (await read($, sample)) ?? (await read($, current))
    await read($, redrawn)
    const look = live.setting.look ?? (review?.isMinimal ? 'minimal' : 'full')
    if (e.props.hasSurvey) return next(e)
    const isOpen = review ? await isOpenNow($, review) : undefined
    const band = bandOf(review, await read($, tick), { width: e.props.bodyColumns, isOpen, maxRows: e.props.maxRows })
    const elements = $.ui.resolve(e), isMinimal = look === 'minimal'
    if (band) return viewOf(elements, e.surface, band, { isMinimal, onFold: () => update($, folded, () => ({ stage: stageOf(review), isOpen: !band.box })) })
    if (await read($, isHinted)) return viewOf(elements, e.surface, { line: { sign: 'notStarted', text: lineOf(look) } }, { isMinimal })
    return next(e)
  })
}
