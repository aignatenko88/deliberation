import { expect, mock, test } from 'claude-code/testing'

const TOOL = 'mcp__plugin_deliberation_deliberation__consensus-step'
const PROPS = { hasSurvey: false, isCollapsed: false, isWorking: true, maxRows: 10, bodyColumns: 80, scroll: { offset: 0, bodyRows: 10 }, view: {} }
const BAND = { plugin: 'deliberation', component: 'AbovePrompt', requestId: 'above', props: PROPS } as const
const reply = (value: unknown) => ({ result: { content: [{ type: 'text', text: JSON.stringify(value) }] } })
const STARTED = { status: 'await_blind', sessionId: 's', estimate: { roundMs: { low: 38_000, high: 294_000 } } }

test('the band shows a review on every surface, and nothing when there is none', async ($, on) => {
  const clock = mock.clock(on)
  let answer: unknown = STARTED
  on('tool.call', () => reply(answer))
  on('ui.render', ($, e) => { const { Text } = $.ui.resolve(e); return h(Text, null, 'engine') })

  const before = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await before.find({ type: 'Text' }))?.text).toBe('engine')
  await before.unmount()

  await $.tool.call({ tool: TOOL, action: 'init' } as never)
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /Claude is writing its verdict/ }))?.text).toMatch(/Claude is writing its verdict/)
    const banner = await ui.find({ type: 'Svg' })
    expect(!!banner).toBe(surface !== 'terminal')
    await ui.unmount()
  }
  answer = { status: 'converged', progress: { rulings: { conditions: 1 } } }
  await $.tool.call({ tool: TOOL, action: 'submit_adjudication' } as never)
  const done = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await done.find({ type: 'Text', text: /Agreed/ }))?.text).toMatch(/Agreed · 1 condition/)
  await done.unmount()
  void clock
})

test('a survey has the band for itself, and other tools are left alone', async ($, on) => {
  mock.clock(on)
  on('tool.call', (_, e) => (e.tool === TOOL ? reply(STARTED) : { result: { stdout: 'untouched' } }))
  on('ui.render', ($, e) => { const { Text } = $.ui.resolve(e); return h(Text, null, 'engine') })
  const other = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(JSON.stringify(other)).toMatch(/untouched/)
  await $.tool.call({ tool: TOOL, action: 'init' } as never)
  const ui = await $.ui.mount({ ...BAND, props: { ...PROPS, hasSurvey: true }, surface: 'terminal' })
  expect((await ui.find({ type: 'Text' }))?.text).toBe('engine')
  await ui.unmount()
})

test('an error of the call reaches Claude, and the band says that it was broken off', async ($, on) => {
  mock.clock(on)
  let isBroken = false
  on('tool.call', () => { if (isBroken) throw new Error('stopped by the person'); return reply(STARTED) })
  await $.tool.call({ tool: TOOL, action: 'init' } as never)
  isBroken = true
  await expect($.tool.call({ tool: TOOL, action: 'dispatch_peers' } as never)).rejects.toThrow()
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /broken off/ }))?.text).toMatch(/The review was broken off/)
  await ui.unmount()
})

test('the minimal look has signs, no pictures and no own colours, on every surface', async ($, on) => {
  mock.clock(on)
  on('tool.call', () => reply({ ...STARTED, look: 'minimal' }))
  await $.tool.call({ tool: TOOL, action: 'init' } as never)
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(!!(await ui.find({ type: 'Svg' }))).toBe(false)
    expect((await ui.find({ type: 'Text', text: /^→$/ }))?.text).toBe('→')
    expect((await ui.find({ type: 'Text', text: /Claude is writing its verdict/ }))?.text).toMatch(/Claude is writing its verdict/)
    await ui.unmount()
  }
})

test('the hint about the looks shows at three starts, until the first message, and never over a review', async ($, on) => {
  mock.clock(on)
  let hints: unknown
  on('store.get', () => ({ value: hints }) as never)
  on('store.set', (_, e) => { hints = (e as { value: unknown }).value; return { value: undefined } as never })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('tool.call', () => reply(STARTED))
  on('ui.render', ($, e) => { const { Text } = $.ui.resolve(e); return h(Text, null, 'engine') })
  const shows = async (words: RegExp) => { const ui = await $.ui.mount({ ...BAND, surface: 'desktop' }); const found = !!(await ui.find({ type: 'Text', text: words })); await ui.unmount(); return found }
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  expect(await shows(/Reviews have two looks/)).toBe(true)
  await $.prompt.submit({ text: 'hello' } as never)
  expect(await shows(/Reviews have two looks/)).toBe(false)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: TOOL, action: 'init' } as never)
  expect(await shows(/Claude is writing its verdict/)).toBe(true)
  expect(await shows(/Reviews have two looks/)).toBe(false)
  expect(hints).toBe(2)
})

test('after three starts the hint stays away, also in a session without a person', async ($, on) => {
  mock.clock(on)
  let hints = 3
  on('store.get', () => ({ value: hints }) as never)
  on('store.set', () => ({ value: undefined }) as never)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.render', ($, e) => { const { Text } = $.ui.resolve(e); return h(Text, null, 'engine') })
  for (const isInteractive of [true, false]) {
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive })
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    expect((await ui.find({ type: 'Text' }))?.text).toBe('engine')
    await ui.unmount()
    hints = 0
  }
})
