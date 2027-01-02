import { expect, mock, test } from 'claude-code/testing'

const TOOL = 'mcp__plugin_deliberation_deliberation__consensus-step'
const FILE = '/home/x/.config/plugin-look/look.json'

/** The app around a chat: what is set and cleared there, and which chats the store knows. */
function app(on: any, { look = '{}', chats = [] as string[] } = {}) {
  const calls: any[] = []
  const store: Record<string, any> = { chats }
  const clock = mock.clock(on)
  mock.env(on, { HOME: '/home/x' })
  on('theme.set', (_: any, e: any) => { calls.push(e); return { value: { isDrawn: true, requestId: 'backdrop' } } })
  on('theme.clear', () => { calls.push('clear'); return { value: { isDrawn: false, reason: 'cleared' } } })
  on('store.get', (_: any, e: any) => ({ value: store[e.key] }))
  on('store.set', (_: any, e: any) => { store[e.key] = e.value; return { value: undefined } })
  on('session.id', () => ({ value: 'this chat' }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('command.list', () => ({ value: [] }))
  on('command.register', () => ({ value: undefined }))
  on('fs.read', (_: any, e: any) => { if (e.path !== FILE) throw new Error('no such file'); return { value: look } })
  on('tool.call', () => ({ result: { content: [{ type: 'text', text: JSON.stringify({ status: 'await_blind', sessionId: 's' }) }] } }))
  return { calls, store, settle: () => clock.advance(1) }
}
const begin = ($: any) => $.session.start({ surface: 'desktop', isInteractive: true, cwd: '/work' })
const review = ($: any, action = 'init') => $.tool.call({ tool: TOOL, action } as never)

test('a chat stays as the app has it until a review begins, and nothing reaches the other windows', async ($: any, on: any) => {
  const { calls, store, settle } = app(on)
  await begin($)
  await settle()
  expect(calls).toEqual([])
  await review($)
  await review($, 'dispatch_peers')
  await settle()
  expect(calls).toHaveLength(1)
  expect(Object.keys(calls[0]).sort()).toEqual(['backdrop', 'style'])
  expect(store.chats).toEqual(['this chat'])
})

test('the minimal look keeps the chat as it is', async ($: any, on: any) => {
  const { calls, settle } = app(on, { look: '{"look":"minimal","isKnown":true}' })
  await begin($)
  await review($)
  await settle()
  expect(calls).toEqual([])
})

test('a chat that goes on gets its design back', async ($: any, on: any) => {
  const { calls, settle } = app(on, { chats: ['this chat'] })
  await begin($)
  await settle()
  expect(calls).toHaveLength(1)
})

test('the ground has a version for light', async ($: any) => {
  const ui = await $.ui.mount({ plugin: 'deliberation', surface: 'desktop', component: 'Backdrop', props: { scene: 'chat', plugin: 'deliberation', glass: false } } as any)
  expect(JSON.stringify(await ui.find({ type: 'Svg' } as any))).toContain('prefers-color-scheme: light')
  await ui.unmount()
})
