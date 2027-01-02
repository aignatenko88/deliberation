import { CHAT, PLUGIN } from './look.js'
import { live } from './run.js'

const SCENE = 'chat'
const backdrop = { scene: SCENE, glass: CHAT?.glass ?? false }
/** An older Claude Code knows no `style`, or no design at all: the cards come there without one. */
const DESIGNS = CHAT?.style ? [{ backdrop, style: CHAT.style }, { backdrop }] : [{ backdrop }]

/** Who dressed this chat, and who did so last, also after it came off: back in the full look, the chat gets that one again. The app draws one design in a chat, the last one that is set. */
let worn = { by: null, last: null }
/** A card of ours stands in this chat, or stood there, and nobody has taken the design off since. */
let hasCard = false
/** Another object for each chat: what was under way for the one before reaches no new one. */
let here = {}
export const thisChat = () => here

const isWanted = () => hasCard && live.look === 'full'

/** Notes a call before it is answered, for the order of the calls counts. A call that was refused takes its note back, unless another one came meanwhile. */
async function noted(by, call) {
  const before = worn
  const note = worn = { by, last: by ?? before.last }
  const undo = () => { if (worn === note) worn = before }
  try {
    const answer = await call()
    if (answer?.deny !== undefined) undo()
    return answer
  } catch (error) {
    undo()
    throw error
  }
}

async function idOf($) {
  try {
    return await $.session.id()
  } catch {
    return null
  }
}

async function dress($) {
  const chat = here
  const id = idOf($)
  for (const design of DESIGNS) {
    // Another plugin, another chat or another look may have come between two tries.
    if (worn.by || chat !== here || !isWanted()) return
    try {
      const answer = await noted(PLUGIN, () => $.theme.set(design))
      if (answer?.deny === undefined) return keep($, await id, true)
    } catch {
      // No design is worth a card.
    }
  }
}

async function undress($) {
  try {
    await noted(null, () => $.theme.clear())
  } catch {
    // Then it stands a little longer.
  }
}

/** The design belongs to the plugin that first shows a card in a chat. A second one draws its cards alone, and a clear takes off whatever there is, so only the wearer may. */
export function fitChat($, isNewCard = false) {
  if (!CHAT) return
  if (!isWanted()) {
    if (worn.by === PLUGIN) void undress($)
  } else if (!worn.by && (isNewCard || !worn.last || worn.last === PLUGIN)) void dress($)
}

/** The chats that wear our design, the latest last: a reload or a resumed chat has lost it, and what was said there is not ours to read. */
const KEY = 'chats'
const MOST = 50
async function chatsOf($) {
  const chats = await $.store.get(KEY)
  return Array.isArray(chats) ? chats : []
}

let keeping = Promise.resolve()
function keep($, id, isOurs) {
  keeping = keeping.then(async () => {
    const chats = await chatsOf($)
    if (!id || (!isOurs && !chats.includes(id))) return
    await $.store.set(KEY, [...chats.filter(chat => chat !== id), ...(isOurs ? [id] : [])].slice(-MOST))
  }).catch(() => null)
  return keeping
}

async function isKnown($) {
  try {
    const id = await idOf($)
    return (await chatsOf($)).includes(id)
  } catch {
    return false
  }
}

/** A plan or a question was taken, in the chat that was there when it came. */
export function cardTaken($, chat = here) {
  if (chat !== here) return
  hasCard = true
  fitChat($, true)
}

export async function beginChat($) {
  // Who wore a design in the chat before has no claim here.
  worn.last = worn.by
  const chat = here
  if (!CHAT || !await isKnown($) || chat !== here) return
  hasCard = true
  fitChat($)
}

/** Nobody says whether the app keeps a design for the next chat of the same window. */
export function leaveChat($) {
  here = {}
  hasCard = false
  fitChat($)
}

/** Somebody else dressed the chat: when it goes on, it is theirs. */
async function giveUp($) {
  await keep($, await idOf($), false)
}

// Our own calls are noted where they are made.
async function hearSet($, e, next) {
  const by = next.origin?.plugin ?? 'another'
  if (by === PLUGIN) return next(e)
  const answer = await noted(by, () => next(e))
  if (worn.by === by) void giveUp($)
  return answer
}

async function hearClear($, e, next) {
  if (next.origin?.plugin === PLUGIN) return next(e)
  const wasOurs = worn.by === PLUGIN
  const answer = await noted(null, () => next(e))
  if (wasOurs && worn.by === null) hasCard = false
  return answer
}

/** One drawing for dark and light: nobody tells a plugin the mode of the app, but a drawing meets it. */
function ground($, e, next) {
  const { plugin, scene } = e.props
  return plugin === PLUGIN && scene === SCENE ? $.ui.resolve(e).Svg({ source: CHAT.scene, alt: '' }) : next(e)
}

const pass = ($, e, next) => next(e)
export function registerChat(on) {
  if (!CHAT) return
  on('theme.set', hearSet).catch(pass)
  on('theme.clear', hearClear).catch(pass)
  on('ui.render', { component: 'Backdrop' }, ground).catch(pass)
}
