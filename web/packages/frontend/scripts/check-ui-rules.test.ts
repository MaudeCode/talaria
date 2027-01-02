import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { main, scan as scanRules, serialize } from '../../../../scripts/check-ui-rules.mjs'

const webConfig = JSON.parse(readFileSync(resolve(import.meta.dirname, 'ui-rules.json'), 'utf8'))
const scan = (root: string) => scanRules(root, webConfig)

const temporaryTrees: string[] = []
afterEach(() => {
  for (const root of temporaryTrees.splice(0)) rmSync(root, { recursive: true, force: true })
})

type Counts = Record<string, Record<string, number>>
interface Exception { rule: string; file: string; count: number; reason?: string }

/** A temp frontend package holding `files` (path relative to the package → source) and, when given, a baseline. */
const tree = (files: Record<string, string>, baseline?: { counts?: Counts; exceptions?: Exception[] }) => {
  const root = mkdtempSync(join(tmpdir(), 'ui-rules-'))
  temporaryTrees.push(root)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  mkdirSync(join(root, 'scripts'), { recursive: true })
  writeFileSync(join(root, 'scripts/ui-rules.json'), JSON.stringify(webConfig))
  if (baseline) writeFileSync(join(root, 'scripts/ui-rules-baseline.json'), serialize(baseline))
  return root
}
const run = (root: string, ...args: string[]) => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  const status = main(root, args.includes('--config') ? args : ['--config', 'scripts/ui-rules.json', ...args])
  const stderr = error.mock.calls.map((c) => c.join(' ')).join('\n')
  vi.restoreAllMocks()
  return { status, stderr }
}
const baselineOf = (root: string) => JSON.parse(readFileSync(join(root, 'scripts/ui-rules-baseline.json'), 'utf8'))

const page = 'src/features/demo/Page.tsx'
const settings = 'src/features/settings/DemoSection.tsx'

it.each([
  ['card', page, '<div className="rounded-lg border border-border bg-surface p-3" />', 'design-system §1.1'],
  ['text-size', page, '<span className="text-[12px]" />', 'design-system §10'],
  ['raw-control', page, '<input type="checkbox" />', 'Switch'],
  ['settings-heading', settings, '<h3 className="x">Title</h3>', 'SettingsGroup'],
  ['settings-row', settings, '<FieldRow label="x">y</FieldRow>', 'SettingsRows.tsx'],
  ['pill', settings, '<Badge tone="border-border text-muted">Plan</Badge>', 'design-system §7'],
  ['pill', 'src/features/profiles/Row.tsx', '<span className="rounded-full border px-2">Pro</span>', 'design-system §7'],
  ['success-text', page, '<span className="text-success">Done</span>', 'StatusDot'],
  ['word-button', 'src/features/connectors/Row.tsx', '<Button onClick={go}>Connect</Button>', 'design-system §12'],
])('a new %s fails with its file, line, rule id and message', (rule, file, line, message) => {
  const { status, stderr } = run(tree({ [file]: `export const X = () => (\n  ${line}\n)\n` }, {}))
  expect(status).toBe(1)
  expect(stderr).toContain(`${file}:2 ${rule}: `)
  expect(stderr).toContain(message)
})

it('ignores the allowed text sizes, src/ui, tests, settings rules outside settings and the Settings row kit', () => {
  const root = tree({
    [page]: '<span className="text-[11px] text-[13px] text-[20px]" /><h3>ok</h3><FieldRow label="ok" />',
    'src/ui/Card.tsx': '<div className="rounded-lg border border-border bg-surface text-[12px]"><input type="range" /></div>',
    'src/features/demo/Page.test.tsx': '<input type="radio" className="text-[15px]" />',
    'src/features/settings/SettingsRows.tsx': '<FieldRow label="the kit" />',
    'src/features/settings/SettingsGroup.tsx': '<FieldRow label="the kit" />',
  })
  expect(scan(root)).toEqual([])
})

it('TAL-2131: counts a pill or word button only in the symbol folders, and spares dialog footers, dots and bars', () => {
  const root = tree({
    // Outside the five folders a Badge, a pill and a word button stay allowed.
    [page]: '<Badge tone="x">a</Badge><span className="rounded-full border" /><Button>Go</Button>',
    [settings]: [
      '<DialogFooter className="mt-3"><Button onClick={close}>Cancel</Button>',
      '  <Button type="submit">Save</Button></DialogFooter>',
      '<span className="size-[7px] rounded-full bg-success" /><div className="h-1 rounded-full bg-border" />',
      '<IconButton variant="ghost" label="Add"><Plus /></IconButton><span className="rounded-full ring-2 ring-inset" />',
      '<Button>Word</Button>',
    ].join('\n'),
  })
  expect(scan(root)).toEqual([{ rule: 'word-button', file: settings, line: 5 }])
})

it('scans src/shell and counts every hit on a line', () => {

  const root = tree({ 'src/shell/Bar.tsx': 'x\n<i className="text-[12px] text-[15px]" /><input type="radio" />' })
  expect(scan(root)).toEqual([
    { rule: 'raw-control', file: 'src/shell/Bar.tsx', line: 2 },
    { rule: 'text-size', file: 'src/shell/Bar.tsx', line: 2 },
    { rule: 'text-size', file: 'src/shell/Bar.tsx', line: 2 },
  ])
})

it('passes at the baseline and fails one above it, listing every hit in that file', () => {
  const files = { [page]: '<i className="text-[12px]" />\n<i className="text-[15px]" />\n' }
  expect(run(tree(files, { counts: { 'text-size': { [page]: 2 } } })).status).toBe(0)
  const { status, stderr } = run(tree(files, { counts: { 'text-size': { [page]: 1 } } }))
  expect(status).toBe(1)
  expect(stderr).toContain(`${page}:1 text-size`)
  expect(stderr).toContain(`${page}:2 text-size`)
})

it('fails below the baseline naming --update, which lowers the count and then passes', () => {
  const root = tree({ [page]: '<i className="text-[12px]" />\n' }, { counts: { 'text-size': { [page]: 3 }, card: { 'src/features/gone/Old.tsx': 1 } } })
  const below = run(root)
  expect(below.status).toBe(1)
  expect(below.stderr).toContain('--config scripts/ui-rules.json --update')
  expect(run(root, '--update').status).toBe(0)
  expect(baselineOf(root)).toEqual({ counts: { 'text-size': { [page]: 1 } }, exceptions: [] })
  expect(run(root).status).toBe(0)
})

it('--update refuses to raise a count or add a file', () => {
  const other = 'src/features/demo/Other.tsx'
  const root = tree({ [page]: '<i className="text-[12px] text-[15px]" />', [other]: '<input type="range" />' }, { counts: { 'text-size': { [page]: 1 } } })
  const { status, stderr } = run(root, '--update')
  expect(status).toBe(1)
  expect(stderr).toContain(`text-size ${page}`)
  expect(stderr).toContain(`raw-control ${other}`)
  expect(baselineOf(root).counts).toEqual({ 'text-size': { [page]: 1 } })
})

it('an exceptions entry with a reason raises the allowance; --update keeps it and lowers only the baseline', () => {
  const exceptions = [{ rule: 'card', file: page, count: 1, reason: 'The import preview frames a foreign document.' }]
  const root = tree({ [page]: '<div className="rounded-xl border border-border bg-surface" />' }, { counts: { card: { [page]: 1 } }, exceptions })
  expect(run(root, '--update').status).toBe(0)
  expect(baselineOf(root)).toEqual({ counts: {}, exceptions })
  expect(run(root).status).toBe(0)
})

it.each([
  ['an empty reason', { rule: 'card', file: page, count: 1, reason: ' ' }],
  ['a missing reason', { rule: 'card', file: page, count: 1 }],
])('an exceptions entry with %s fails the check', (_, exception) => {
  const { status, stderr } = run(tree({ [page]: '<div className="rounded-xl border border-border bg-surface" />' }, { exceptions: [exception] }))
  expect(status).toBe(1)
  expect(stderr).toContain(`exceptions[0] (card ${page}): reason must be a non-empty sentence`)
})

it('fails a baseline that is not sorted by rule then file, naming --update', () => {
  const root = tree({ [page]: '<i className="text-[12px]" /><input type="radio" />' })
  writeFileSync(join(root, 'scripts/ui-rules-baseline.json'), JSON.stringify({ counts: { 'text-size': { [page]: 1 }, 'raw-control': { [page]: 1 } }, exceptions: [] }, null, 2) + '\n')
  const { status, stderr } = run(root)
  expect(status).toBe(1)
  expect(stderr).toContain('--config scripts/ui-rules.json --update')
  expect(run(root, '--update').status).toBe(0)
  expect(Object.keys(baselineOf(root).counts)).toEqual(['raw-control', 'text-size'])
})

it('refuses a line pattern that names a line break, which could never match', () => {
  const config = { ...webConfig, rules: { dead: { paths: ['src/'], patterns: ['first\\n\\s+second'], message: 'm' } } }
  expect(() => scanRules(tree({}), config)).toThrow('dead matches a line break in patterns; move it to multilinePatterns')
})

const testRules = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../scripts/test-rules.json'), 'utf8'))
/** The lines where `rule` fires in `file`, scanned with the repository's own test rules. */
const testRuleLines = (rule: string, file: string, text: string) =>
  scanRules(tree({ [file]: text }), testRules).filter((hit) => hit.rule === rule).map((hit) => hit.line)

const spec = 'web/packages/frontend/e2e/demo.spec.ts'
const serverTest = 'web/packages/server/src/demo.test.ts'
const component = 'web/packages/frontend/src/demo.test.tsx'
const hosted = 'app/TalariaTests/DemoHostedTests.swift'
const sidecarTest = 'web/sidecar/tests/test_demo.py'

// Each row holds a rule, its file, a defect with the line the rule must name, and clean code from the same place.
it.each<[rule: string, file: string, defect: string, line: number, clean: string]>([
  ['clock-chat-worker-construction', 'web/sidecar/tests/test_chat_turn.py',
    'def test_busy():\n    def init(self, **kwargs):\n        orig_init(self, **kwargs)\n        if first:\n            self.interrupt = lambda message: None\n            self.block = gate\n            started.set()\n', 2,
    'def test_busy():\n    class HeldAgent(FakeAgent):\n        def run_conversation(self, **kwargs):\n            started.set()\n            gate.wait(EVENT_CEILING)\n'],
  ['snapshot-agent-restore-confirmation', 'web/packages/server/src/api/agent-backup.test.ts',
    "it('restores', async () => {\n  expect((await confirm(true)).status).toBe(200)\n  const status = AgentRestoreStatusSchema.parse(await json())\n", 2,
    "it('restores', async () => {\n  expect((await confirm(true)).status).toBe(200)\n  const status = await vi.waitFor(async () => {\n"],
  ['unheld-image-cache', hosted,
    'InlineMathImages.removeAll()\nlet drawing = InlineMathImages.cached(latex, style: style)\n', 2,
    'let drawing = InlineMathImages.draw(latex, style: style)\nInlineMathImages.removeAll()\n'],
  ['unheld-relay-outbox-acknowledgement', 'web/packages/server/src/sessions/relay.test.ts',
    'await waitForRelay(() => { expect(relay.views().some((call) => call.url.includes(sid))).toBe(true) })\n      await waitForRelay(() => { expect(deletedViews(s)).toEqual([]) })\n', 1,
    'await waitForRelay(() => { expect(relay.views().some((call) => call.url.includes(sid))).toBe(true) })\n      await s.deps.relay.current()!.idle()\n      expect(deletedViews(s)).toEqual([])\n'],
  ['clock-sleep an arrow callback', serverTest, 'await ready\nsetTimeout(() => { finish(next(1)) }, 50)\n', 2, 'setTimeout(() => { finish(next(1)) }, 0)\nsetTimeout(() => { order = [1, 2] })\n'],
  ['clock-sleep a callback over several lines', serverTest, 'setTimeout(async () => {\n  await reply(body)\n}, 1_500)\n', 1, 'setTimeout(async () => {\n  await reply(body, 5)\n}, 0)\n'],
  ['clock-sleep an anonymous function', 'relay/tests/demo.test.ts', 'setTimeout(function () { release() }, 2 * 1000)\n', 1, 'setTimeout(function () { release() }, latency)\n'],
  ['clock-sleep a promise', serverTest, 'await new Promise((r) => setTimeout(r, 20))\n', 1, 'await new Promise((r) => setTimeout(r, 0))\n'],
  ['clock-sleep an App script test', 'app/scripts/test-demo', 'launch()\ntime.sleep(1.1)\n', 2, "wait_until(ready.exists, 'never ready')\n"],
  ['clock-sleep an App Node script test', 'app/scripts/demo.test.mjs', 'setTimeout(() => done(), 10)\n', 1, 'setTimeout(() => done(), 0)\n'],
  ['clock-short-wait a browser assertion', spec, "await expect(row).toContainText('me', { timeout: 5_000 })\n", 1, "await expect(row).toContainText('me', { timeout: 20_000 })\n"],
  ['clock-short-wait an option followed by another', spec, 'await row.click({ timeout: 2000, trial: true })\n', 1, 'await row.click({ trial: true })\n'],
  ['clock-short-wait a server wait over several lines', serverTest, 'await vi.waitFor(() => {\n  expect(read(path)).toHaveLength(2)\n}, { timeout: 10_000 })\n', 1, 'await vi.waitFor(() => {\n  expect(read(path)).toHaveLength(2)\n})\n'],
  ['clock-short-wait data that is not a wait', component, "await screen.findByText('Saved', {}, { timeout: 3000, interval: 5 })\n", 1,
    "expect(read()).toEqual({ timeout: 500 })\nopen(path, { timeout: 5000 })\nconst row = { transport: 'http', timeout: 5, enabled: true }\n"],
  ['clock-short-wait an App wait', hosted, 'await fulfillment(of: [done], timeout: 2)\n', 1, 'await fulfillment(of: [done], timeout: 10)\n'],
  ['clock-sidecar-short-wait a command', sidecarTest, "done = run_agent(['-c', script],\n                 env=env, timeout=60)\n", 2, "done = run_agent(['-c', script], env=env)\nread(timeout=0)\ncontrol(quick_timeout=2.0)\n"],
  ['clock-sidecar-short-wait a process', sidecarTest, 'owner.wait(timeout=.5)\n', 1, 'owner.wait(timeout=EVENT_CEILING)\n'],
  ['clock-sidecar-short-wait a positional deadline', sidecarTest, "start()\nout, _ = owner.communicate('go', 10)\n", 2, "out, _ = owner.communicate('go', EVENT_CEILING)\nos.path.join(root, str(5))\n"],
  ['clock-sidecar-short-wait a deadline on the next line', sidecarTest, 'assert ready.wait(\n    5,\n)\n', 1, 'assert ready.wait(\n    EVENT_CEILING,\n)\n'],
  ['clock-sidecar-short-wait an awaited call', sidecarTest, 'await asyncio.wait_for(viewer.recv(), 20)\n', 1, 'await asyncio.wait_for(viewer.recv(), STEP_CEILING)\n'],
  ['clock-sidecar-short-wait a wait on another thread', sidecarTest, 'await asyncio.to_thread(peer.blocked.wait, 25)\n', 1, 'await asyncio.to_thread(peer.blocked.wait, STEP_CEILING)\nawait asyncio.to_thread(read, 25)\n'],
  ['clock-sidecar-short-wait a hand-written poll', sidecarTest, 'deadline = time.monotonic() + 5\n', 1, 'wait_for(path.exists)\n'],
  ['clock-sidecar-short-wait a file\'s own ceiling', sidecarTest, 'WAIT = 5\nassert ready.wait(WAIT)\n', 1, 'OPEN_TURN_WAIT_S = 5\n'],
  ['leak-global-subprocess-run direct setattr', sidecarTest, "monkeypatch.setattr(subprocess, 'run', fake)\n", 1, 'patch_subprocess_run(monkeypatch, services, fake)\n'],
  ['leak-global-subprocess-run module attribute setattr', sidecarTest, 'monkeypatch.setattr(worktree.subprocess, "run", fake)\n', 1, 'patch_subprocess_run(monkeypatch, worktree, fake)\n'],
  ['leak-global-subprocess-run mock patch', sidecarTest, "with patch('subprocess.run', fake):\n", 1, 'patch_subprocess_run(monkeypatch, mutation, fake)\n'],
  ['clock-fixed-settle', hosted, 'stream.emit(.token(answer))\nsettle(0.5)\n', 2, 'try await awaitSettledTranscript(scroll, controller)\nsettle()\nsettle(window: window)\n'],
  ['clock-fixed-settle a duration on the next line', hosted, 'settle(\n    0.5\n)\n', 1, 'settle(\n    window: window\n)\n'],
  ['hosted-stop-on-failure', hosted, '    func testOne() async throws {\n        continueAfterFailure = false\n', 2, '    func testOne() async throws {\n        try requireTrue(opened)\n'],
  ['hosted-stop-on-failure a value on the next line', hosted, 'continueAfterFailure =\n    false\n', 1, 'continueAfterFailure =\n    true\n'],
  ['clock-shell-sleep', 'app/scripts/test-demo', 'start &\n  sleep 2\n', 2, 'start &\nwait_until "the record" test -e record\n'],
  ['host-home-write a directory', serverTest, "mkdirSync(join(homedir(), '.cache'), { recursive: true })\n", 1, "mkdirSync(join(tmpdir(), 'x'))\nexpect(path(home)).toBe(join(homedir(), 'x.yaml'))\n"],
  ['host-home-write a temporary directory', serverTest, "const dir = tempDir('media-', join(homedir(), '.cache'))\n", 1, "const dir = tempDir('media-')\n"],
  ['host-home-write a template path', serverTest, 'writeFileSync(`${homedir()}/.talaria`, "")\n', 1, 'writeFileSync(`${home}/.talaria`, "")\n'],
  ['ready-popup-focus a check a few lines later', component,
    "const search = await screen.findByRole('combobox', { name: 'Search' })\nawait screen.findAllByRole('option')\nexpect(rows()).toHaveLength(2)\nexpect(search).toHaveFocus()\n", 1,
    "const search = await screen.findByRole('combobox', { name: 'Search' })\nawait waitFor(() => expect(search).toHaveFocus())\nawait userEvent.keyboard('{ArrowDown}')\nexpect(search).toHaveFocus()\n"],
  ['ready-popup-focus a check on the found popup', component, "expect(await screen.findByRole('dialog', { name: 'Model' })).toHaveFocus()\n", 1,
    "const box = await screen.findByRole('dialog', { name: 'Model' })\nact(() => box.focus())\nexpect(box).toHaveFocus()\n"],
  ['snapshot-recorded-request', spec,
    "await page.getByRole('switch').click()\nawait expect(page.getByRole('switch')).toBeChecked()\nexpect(writes).toEqual([{ enabled: true }])\n", 1,
    "await page.getByRole('switch').click()\nawait expect.poll(() => writes.length).toBe(1)\nexpect(writes).toEqual([{ enabled: true }])\nexpect(refused).toEqual([])\n"],
  ['snapshot-recorded-request after a wait for something else', spec,
    "await page.getByRole('switch').click()\nawait expect.poll(() => api.health).toBe('ok')\nexpect(api.writes).toEqual([{ enabled: true }])\n", 1,
    "const saved = page.waitForResponse('**/api/settings')\nawait page.getByRole('switch').click()\nawait saved\nexpect(api.writes).toEqual([{ enabled: true }])\n"],
  ['hosted-layout-loop', hosted,
    '    func testBoth() async throws {\n        for isOpen in [false, true] {\n            let one = 1\n\n            let two = 2\n            let three = 3\n            let four = 4\n            let five = 5\n            let six = 6\n            let fixture = try FixtureApp(for: self)\n        }\n    }\n', 2,
    '    func testOne() async throws {\n        for key in keys { defaults.set(true, forKey: key) }\n        let fixture = try FixtureApp(for: self)\n        for row in rows {\n            check(row)\n        }\n    }\n\n    func testTwo() async throws {\n        let fixture = try FixtureApp(for: self)\n    }\n'],
  ['hosted-layout-loop over a list of cases', hosted,
    '        for (typed, moved) in [\n            ("a", false),\n            ("b", true),\n        ] {\n            let fixture = try FixtureApp([], for: self)\n        }\n', 1,
    '        for (typed, moved) in [\n            ("a", false),\n        ] {\n            check(typed, moved)\n        }\n        let fixture = try FixtureApp([], for: self)\n'],
  ['fake-session-done-stream-id', spec,
    "emit('/api/sessions/events', 'sessions_changed', { reason: 'session_done', session_id: sid })\n", 1,
    "emit('/api/sessions/events', 'sessions_changed', { reason: 'session_done', session_id: sid, stream_id: run })\nemit('/api/sessions/events', 'sessions_changed', { reason: 'title', session_id: sid })\n"],
  ['fake-session-done-stream-id across lines', component,
    "changed({\n  reason: 'session_done',\n  session_id: 'terminal',\n})\n", 1,
    "changed({\n  reason: 'session_done',\n  session_id: 'terminal',\n  stream_id: 'terminal-run',\n})\n"],
])('test rule %s fires on its defect and passes clean code', (name, file, defect, line, clean) => {
  const rule = name.split(' ')[0]!
  expect(testRuleLines(rule, file, defect)).toEqual([line])
  expect(testRuleLines(rule, file, clean)).toEqual([])
})
