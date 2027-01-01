import { expect, mock, test } from 'claude-code/testing'

const TOOL = 'mcp__plugin_deliberation_deliberation__consensus-step'
const PROPS = { hasSurvey: false, isCollapsed: false, isWorking: true, maxRows: 10, bodyColumns: 80, scroll: { offset: 0, bodyRows: 10 }, view: {} }
const BAND = { plugin: 'deliberation', component: 'AbovePrompt', requestId: 'above', props: PROPS } as const
const reply = (value: unknown) => ({ result: { content: [{ type: 'text', text: JSON.stringify(value) }] } })
const STARTED = { status: 'await_blind', sessionId: 's' }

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
    expect((await ui.find({ type: 'Text', text: /Claude writes its own assessment/ }))?.text).toMatch(/Claude writes its own assessment/)
    const banner = await ui.find({ type: 'Svg' })
    expect(!!banner).toBe(surface !== 'terminal')
    await ui.unmount()
  }
  answer = { status: 'converged', progress: { rulings: { conditions: 1 } } }
  await $.tool.call({ tool: TOOL, action: 'submit_adjudication' } as never)
  const done = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await done.find({ type: 'Text', text: /Agreed/ }))?.text).toMatch(/^Agreed with 1 condition$/)
  expect((await done.find({ type: 'Text', text: /^Round 1 · / }))?.text).toMatch(/^Round 1 · Total \d+:\d\d$/)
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
  expect((await ui.find({ type: 'Text', text: /interrupted/ }))?.text).toBe('Review interrupted')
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
    expect((await ui.find({ type: 'Text', text: /Claude writes its own assessment/ }))?.text).toMatch(/Claude writes its own assessment/)
    await ui.unmount()
  }
})

const FILE = '/home/me/.config/plugin-look/look.json'
/** A person's computer: one file, one list of commands, and what the engine said. */
function desk(on: any, { file = '', commands = [] as { name: string; plugin?: string }[], isWritable = true, tool = (_: any): unknown => reply(STARTED) } = {}) {
  const seen = { file, toasts: [] as string[], registered: 0, passed: 0 }
  mock.clock(on)
  on('env.get', (_: unknown, e: { name?: string; key?: string }) => ({ value: (e.name ?? e.key) === 'HOME' ? '/home/me' : undefined }))
  on('fs.read', () => { if (!seen.file) throw new Error('ENOENT'); return { value: seen.file } })
  on('fs.write', (_: unknown, e: any) => { if (!isWritable) throw new Error('EACCES'); if (e.path === FILE) seen.file = String(e.content ?? e.data ?? e.text); return { value: undefined } })
  on('command.list', () => ({ value: commands }))
  on('command.register', () => { seen.registered++; return { value: { command: 'look' } } })
  on('command.run', () => { seen.passed++; return {} })
  on('ui.toast', (_: unknown, e: any) => { seen.toasts.push(String(e.text ?? e.message ?? e)); return { value: undefined } })
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('prompt.submit', (_: unknown, e: any) => ({ text: e.text }))
  on('tool.call', (_: unknown, e: any) => tool(e))
  on('ui.render', ($: any, e: any) => { const { Text } = $.ui.resolve(e); return h(Text, null, 'engine') })
  return seen
}
const begin = ($: any, isInteractive = true) => $.session.start({ cwd: '/', surface: 'desktop', isInteractive })
const say = ($: any, args: string) => $.command.run({ command: 'look', args })
const find = async ($: any, what: object) => { const ui = await $.ui.mount({ ...BAND, surface: 'desktop' }); const found = await ui.find(what); await ui.unmount(); return found }

test('/look changes the band that stands there, says one line and keeps the choice', async ($, on) => {
  const seen = desk(on, { file: '{"mode":"light","theirs":1}' })
  await begin($)
  expect(seen.registered).toBe(1)
  await $.tool.call({ tool: TOOL, action: 'init' } as never)
  expect(!!(await find($, { type: 'Svg' }))).toBe(true)
  await say($, 'minimal')
  expect(!!(await find($, { type: 'Svg' }))).toBe(false)
  expect(seen.toasts.at(-1)).toBe('Look: minimal · with icons: /look full')
  expect(JSON.parse(seen.file)).toEqual({ mode: 'light', theirs: 1, look: 'minimal', isKnown: true })
  await say($, 'dark')
  expect(!!(await find($, { type: 'Svg' }))).toBe(true)
  expect(JSON.parse(seen.file)).toEqual({ mode: 'dark', theirs: 1, look: 'full', isKnown: true })
  await say($, 'tiny')
  expect(seen.toasts.at(-1)).toMatch(/^Say \/look/)
})

test('a sample has the look that counts, also when only the config says it', async ($, on) => {
  desk(on, { tool: () => reply({ ...STARTED, look: 'minimal' }) })
  await begin($)
  await $.tool.call({ tool: TOOL, action: 'init' } as never)
  await say($, 'sample agreed')
  expect(!!(await find($, { type: 'Text', text: /^Agreed with/ }))).toBe(true)
  expect(!!(await find($, { type: 'Svg' }))).toBe(false)
})

test('where another plugin has /look, ours lets the command pass', async ($, on) => {
  const seen = desk(on, { commands: [{ name: 'look', plugin: 'other' }] })
  await begin($)
  expect(seen.registered).toBe(0)
  expect(!!(await find($, { type: 'Text', text: /\/look/ }))).toBe(false)
  await $.tool.call({ tool: TOOL, action: 'init' } as never)
  await say($, 'minimal')
  expect(seen.passed).toBe(1)
  expect(seen.toasts.length).toBe(0)
})

test('the hint is one line until the first message, and gone for good once the command was used', async ($, on) => {
  const seen = desk(on)
  await begin($, false) // as VS Code and the desktop app say it
  expect(seen.registered).toBe(1)
  expect(!!(await find($, { type: 'Text', text: /^Review · text only with \/look minimal$/ }))).toBe(true)
  await $.prompt.submit({ text: 'hello' } as never)
  expect(!!(await find($, { type: 'Text', text: /\/look/ }))).toBe(false)
  await say($, '')
  expect(JSON.parse(seen.file)).toEqual({ isKnown: true })
  await begin($)
  expect(!!(await find($, { type: 'Text', text: /\/look/ }))).toBe(false)
})

test('a file that cannot be written: the look counts for this chat, and one line says so', async ($, on) => {
  const seen = desk(on, { isWritable: false })
  await begin($)
  await $.tool.call({ tool: TOOL, action: 'init' } as never)
  await say($, 'minimal')
  expect(!!(await find($, { type: 'Svg' }))).toBe(false)
  expect(seen.toasts.at(-1)).toMatch(/could not be kept/)
})

test('a sample shows a state, the same word takes it away, and a real review wins', async ($, on) => {
  desk(on)
  await begin($)
  await $.prompt.submit({ text: 'hello' } as never)
  await say($, 'sample agreed')
  expect(!!(await find($, { type: 'Text', text: /Agreed/ }))).toBe(true)
  await say($, 'sample agreed')
  expect(!!(await find($, { type: 'Text', text: /Agreed/ }))).toBe(false)
  await say($, 'sample turn')
  await $.tool.call({ tool: TOOL, action: 'init' } as never)
  expect(!!(await find($, { type: 'Text', text: /Claude writes its own assessment/ }))).toBe(true)
})

test('the button folds the steps to one line and opens them again, and a result starts as one line', async ($, on) => {
  mock.clock(on)
  let answer: unknown = STARTED
  on('tool.call', () => reply(answer))
  await $.tool.call({ tool: TOOL, action: 'init' } as never)
  const shows = async (ui: any, text: RegExp) => !!(await ui.find({ type: 'Text', text }))
  for (const surface of ['terminal', 'desktop', 'vscode'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await shows(ui, /reads the plan/)).toBe(true)
    await ui.press({ key: 'fold' })
    expect(await shows(ui, /reads the plan/)).toBe(false)
    expect(await shows(ui, /Claude writes its own assessment/)).toBe(true)
    await ui.press({ key: 'fold' })
    expect(await shows(ui, /reads the plan/)).toBe(true)
    await ui.unmount()
  }
  answer = { status: 'converged', progress: {} }
  await $.tool.call({ tool: TOOL, action: 'submit_adjudication' } as never)
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await shows(ui, /^Review$/)).toBe(false)
  await ui.press({ key: 'fold' })
  expect(await shows(ui, /^Review$/)).toBe(true)
  await ui.unmount()
})

test('a real result takes a sample away, and a broken call of another kind changes nothing', async ($, on) => {
  let answer: unknown = STARTED, isBroken = false, release = () => {}
  desk(on, { tool: async (e) => {
    if (isBroken) throw new Error('stopped by the person')
    if (e.action === 'dispatch_peers') await new Promise<void>((done) => { release = done })
    return reply(answer)
  } })
  await begin($)
  await $.tool.call({ tool: TOOL, action: 'init' } as never)
  const reading = $.tool.call({ tool: TOOL, action: 'dispatch_peers', sessionId: 's' } as never)
  await say($, 'sample agreed')
  expect(!!(await find($, { type: 'Text', text: /^Agreed with/ }))).toBe(true)
  isBroken = true
  await $.tool.call({ tool: TOOL, action: 'init' } as never).catch(() => {})
  isBroken = false
  expect(!!(await find($, { type: 'Text', text: /interrupted/ }))).toBe(false)
  await say($, 'sample agreed')
  answer = { status: 'unresolved', progress: { outcome: 'yourTurn', openProblems: 2 } }
  release()
  await reading
  expect(!!(await find($, { type: 'Text', text: /^2 points open$/ }))).toBe(true)
})

test('a choice made in another session counts from the next review on', async ($, on) => {
  const seen = desk(on)
  await begin($)
  seen.file = '{"look":"minimal"}'
  await $.tool.call({ tool: TOOL, action: 'init' } as never)
  expect(!!(await find($, { type: 'Svg' }))).toBe(false)
})

test('a fault of the band never reaches the review, neither now nor later', async ($, on) => {
  let isBroken = false
  mock.clock(on)
  on('state.set', (_: unknown, e: any, next: any) => { if (isBroken) throw new Error('no state today'); return next(e) })
  on('tool.call', () => reply(STARTED))
  isBroken = true
  const first = await $.tool.call({ tool: TOOL, action: 'init' } as never)
  expect(JSON.stringify(first)).toMatch(/await_blind/)
  isBroken = false
  await $.tool.call({ tool: TOOL, action: 'init' } as never)
  expect(!!(await find($, { type: 'Text', text: /Claude writes its own assessment/ }))).toBe(true)
})

test('the owl stands before the title in the full look, tells the state, and is the only thing that moves', async ($, on) => {
  mock.clock(on)
  let answer: unknown = STARTED
  on('tool.call', () => reply(answer))
  await $.tool.call({ tool: TOOL, action: 'init' } as never)
  const moving = async (ui: any) => (await ui.findAll({ type: 'Svg' })).map((x: any) => String(x.props.source)).filter((x: string) => x.includes('@keyframes'))
  const isOwl = (source: string) => source.includes("viewBox='0 0 44 44'")
  for (const surface of ['desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const open = await moving(ui)
    expect(open.length).toBe(1)
    expect(isOwl(open[0])).toBe(true)
    if (surface !== 'mobile') {
      await ui.press({ key: 'fold' })
      const line = await moving(ui)
      expect(line.length).toBe(1)
      expect(isOwl(line[0])).toBe(false)
      await ui.press({ key: 'fold' })
    }
    await ui.unmount()
  }
  const terminal = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await moving(terminal)).length).toBe(0)
  await terminal.unmount()
  answer = { ...STARTED, look: 'minimal' }
  await $.tool.call({ tool: TOOL, action: 'init' } as never)
  const plain = await $.ui.mount({ ...BAND, surface: 'vscode' })
  expect((await moving(plain)).length).toBe(0)
  await plain.unmount()
})

test('a call that the program hands to the background leaves the step in work, until the next reply of this review', async ($, on) => {
  const clock = mock.clock(on)
  on('tool.call', (_: unknown, e: any) => (e.action === 'init' ? reply({ ...STARTED, reviewers: ['GPT'] }) : e.action === 'record_blind' ? reply({ status: 'await_peers', sessionId: 's', round: 1, progress: {} })
    : e.action === 'dispatch_peers' ? { result: [{ type: 'text', text: 'task k1 goes on elsewhere' }] } : reply({ status: 'await_revision', sessionId: 's', round: 1, progress: { round: 1, ruled: { found: 1, fixed: 1 }, voices: [] } })))
  for (const action of ['init', 'record_blind', 'dispatch_peers']) await $.tool.call({ tool: TOOL, action, sessionId: 's' } as never)
  expect((await find($, { type: 'Text', text: /^GPT reads the plan$/ }))?.text).toBe('GPT reads the plan')
  await $.tool.call({ tool: TOOL, action: 'submit_adjudication', sessionId: 's' } as never)
  expect(!!(await find($, { type: 'Text', text: /^Claude makes 1 fix$/ }))).toBe(true)
  void clock
})

test('a new review that starts in the background takes the old result away', async ($, on) => {
  mock.clock(on)
  let isAway = false
  on('tool.call', (_: unknown, e: any) => (isAway ? { result: [{ type: 'text', text: 'task k2 goes on elsewhere' }] } : reply(e.action === 'init' ? STARTED : { status: 'converged', sessionId: 's', progress: { outcome: 'agreed' } })))
  for (const action of ['init', 'submit_adjudication']) await $.tool.call({ tool: TOOL, action, sessionId: action === 'init' ? undefined : 's' } as never)
  expect(!!(await find($, { type: 'Text', text: /^Agreed$/ }))).toBe(true)
  isAway = true
  await $.tool.call({ tool: TOOL, action: 'init' } as never)
  expect(!!(await find($, { type: 'Text', text: /^Agreed$/ }))).toBe(false)
})

test('a result stays what it was, whatever the person answers or writes, until the next review', async ($, on) => {
  let answer: unknown = STARTED
  desk(on, { tool: (e) => (e.tool === TOOL ? reply(answer) : { result: { answers: {} } }) })
  await $.tool.call({ tool: TOOL, action: 'init' } as never)
  answer = { status: 'unresolved', sessionId: 's', progress: { outcome: 'yourTurn', openProblems: 2 } }
  await $.tool.call({ tool: TOOL, action: 'submit_adjudication', sessionId: 's' } as never)
  const isOpen = async () => !!(await find($, { type: 'Text', text: /^2 points open$/ }))
  expect(await isOpen()).toBe(true)
  await $.tool.call({ tool: 'AskUserQuestion', questions: [] } as never)
  await $.prompt.submit({ text: 'later' } as never)
  expect(await isOpen()).toBe(true)
  answer = STARTED
  await $.tool.call({ tool: TOOL, action: 'init' } as never)
  expect(await isOpen()).toBe(false)
})
