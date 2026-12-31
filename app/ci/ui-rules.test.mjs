import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { main, serialize } from '../../scripts/check-ui-rules.mjs'

const appPage = 'app/Talaria/Features/Settings/DemoView.swift'

function appTree(t, files, baseline = {}) {
  const root = mkdtempSync(join(tmpdir(), 'app-ui-rules-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (file, text) => {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  for (const [file, text] of Object.entries(files)) write(file, text)
  const counts = join(root, 'app/ci/ui-rules-baseline.json')
  write('app/ci/ui-rules-baseline.json', serialize(baseline))
  copyFileSync(new URL('ui-rules.json', import.meta.url), join(root, 'app/ci/ui-rules.json'))
  const errors = []
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')))
  t.mock.method(console, 'log', () => {})
  const run = (...args) => {
    errors.length = 0
    const status = main(root, ['--config', 'app/ci/ui-rules.json', ...args])
    return { status, stderr: errors.join('\n') }
  }
  return { run, write, counts: () => JSON.parse(readFileSync(counts, 'utf8')).counts }
}

for (const [rule, source, message] of [
  ['settings-card', 'SettingsCard(', 'SidebarList'],
  ['settings-card', 'settingsGroupedCell(', 'SidebarList'],
  ['grouped-list', '.listStyle(.insetGrouped)', 'plain lists'],
  ['grouped-list', '.listStyle(.grouped)', 'plain lists'],
  ['grouped-list', 'systemGroupedBackground', 'plain lists'],
  ['page-form', 'Form {', 'modal editors'],
  ['card-fill', 'RoundedRectangle(cornerRadius: 8).fill(Color(.secondarySystemBackground))', 'no cards'],
  ['card-fill', '.cornerRadius(8).background(Color(.tertiarySystemFill))', 'no cards'],
  ['raw-settings-control', 'Toggle("Enabled", isOn: $enabled)', 'shared Settings rows'],
  ['settings-footnote', 'SettingsFootnote("Explanation")', 'section help'],
  ['settings-footnote', '} footer: {', 'section help'],
]) {
  test(`App config rejects ${rule} with its location and message: ${source}`, (t) => {
    const { run } = appTree(t, { [appPage]: `// fixture\n${source}` })
    const { status, stderr } = run()
    assert.equal(status, 1)
    assert.ok(stderr.includes(`${appPage}:2 ${rule}: `), stderr)
    assert.ok(stderr.includes(message), `Expected ${message} in ${stderr}`)
  })
}

test('App config scopes exemptions to card fills, modal forms and shared control rows', (t) => {
  const { run, write } = appTree(t, {
    'app/Talaria/Features/Chat/Transcript.swift': 'RoundedRectangle().fill(Color(.secondarySystemBackground))',
    'app/Talaria/Features/Onboarding/Welcome.swift': '.cornerRadius(8)\n.background(Color(.tertiarySystemFill))',
    'app/Talaria/Features/Settings/SettingsToggleRow.swift': 'Toggle("x", isOn: $x)',
    'app/Talaria/Features/Settings/DemoSheet.swift': 'Form {',
    'app/Talaria/Features/Settings/DemoEditorView.swift': 'Form {',
    'app/Talaria/Features/Settings/AddServerView.swift': 'Form {',
    'app/Talaria/Features/Settings/DemoTests.swift': 'SettingsCard(',
  })
  assert.equal(run().status, 0)
  write('app/Talaria/Features/Chat/Transcript.swift', 'Form {')
  write('app/Talaria/Features/Settings/SettingsToggleRow.swift', 'SettingsCard(')
  const { status, stderr } = run()
  assert.equal(status, 1)
  assert.match(stderr, /Transcript\.swift:1 page-form/)
  assert.match(stderr, /SettingsToggleRow\.swift:1 settings-card/)
})

for (const offset of [-3, -2, -1, 0, 1, 2, 3]) {
  test(`App card-fill uses a two-line window in either direction: offset ${offset}`, (t) => {
    const lines = Array(7).fill('// spacer')
    lines[3] = 'RoundedRectangle(cornerRadius: 8)'
    lines[3 + offset] += ' Color(.secondarySystemGroupedBackground)'
    const { run } = appTree(t, { [appPage]: lines.join('\n') })
    const { status, stderr } = run()
    assert.equal(status, Math.abs(offset) <= 2 ? 1 : 0)
    if (Math.abs(offset) <= 2) assert.ok(stderr.includes(`${appPage}:4 card-fill`), stderr)
  })
}

test('App baseline ratchets independently and prints its config-specific update command', (t) => {
  const { run, write, counts } = appTree(t, { [appPage]: 'SettingsFootnote(status)' }, {
    counts: { 'settings-card': { [appPage]: 1 } },
    exceptions: [{ rule: 'settings-footnote', file: appPage, count: 1, reason: 'status text' }],
  })
  assert.match(run().stderr, /--config app\/ci\/ui-rules\.json --update/)
  assert.equal(run('--update').status, 0)
  assert.equal(run().status, 0)
  assert.deepEqual(counts(), {})
  write(appPage, 'SettingsFootnote(status)\nSettingsCard(')
  assert.equal(run('--update').status, 1)
  assert.deepEqual(counts(), {})
})
