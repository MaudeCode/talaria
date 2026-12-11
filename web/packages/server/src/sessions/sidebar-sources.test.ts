import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { OUTSIDE_SOURCE_SETTING_KEYS } from '@maudecode/talaria-web-contracts'
import { bootTestServer, json, openStateDb, post, type TestServer } from '../test/harness.js'
import { discoverCustomSources } from './state-db.js'
import { str } from '../util.js'

const sharedFixture = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/sidebar-sources.json'), 'utf8')) as {
  sidebar_sources: Record<string, unknown>[]
  sidebar_groups: Record<string, unknown>[]
}

type Json = Record<string, unknown>

function createStateDb(path: string): DatabaseSync {
  const db = openStateDb(path)
  db.exec('PRAGMA journal_mode=WAL')
  db.exec(`CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, source TEXT NOT NULL, user_id TEXT, model TEXT,
    started_at REAL NOT NULL, message_count INTEGER DEFAULT 0, title TEXT,
    chat_id TEXT, chat_type TEXT, thread_id TEXT, session_key TEXT,
    origin_chat_id TEXT, origin_user_id TEXT, platform TEXT,
    parent_session_id TEXT, ended_at REAL, end_reason TEXT, created_source TEXT
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
    role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL
  );
  CREATE TABLE IF NOT EXISTS state_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, timestamp)`)
  return db
}

function insertSession(
  db: DatabaseSync,
  row: {
    id: string
    source: string
    started_at: number
    title?: string
    parent_session_id?: string | null
    chat_id?: string | null
    messages?: [string, number][]
  },
): void {
  const messages = row.messages ?? [['user', row.started_at + 1], ['assistant', row.started_at + 2]]
  db.prepare(
    'INSERT INTO sessions (id, source, started_at, message_count, title, parent_session_id, chat_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(row.id, row.source, row.started_at, messages.length, row.title ?? `Chat ${row.id}`, row.parent_session_id ?? null, row.chat_id ?? null)
  for (const [role, ts] of messages) {
    db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(row.id, role, `${role} message`, ts)
  }
}

describe('arbitrary chat source discovery and 3-way sidebar display (TAL-3120)', () => {
  let s: TestServer
  let db: DatabaseSync
  const allBuiltins = (on: boolean): Json => Object.fromEntries(OUTSIDE_SOURCE_SETTING_KEYS.map((key) => [key, on]))

  const resetSettings = async (): Promise<void> => {
    await post(s, '/api/settings', {
      sidebar_source_display: {
        cli: 'inline',
        claude_code: 'inline',
        messaging: 'inline',
        cron: 'hidden',
        webhook: 'hidden',
        kanban: 'hidden',
        'source:cowtail': 'grouped',
        'source:my_plugin': 'grouped',
        'source:oneshot': 'grouped',
      },
    })
    s.deps.cliSessions.invalidate()
  }

  beforeAll(async () => {
    s = await bootTestServer()
    db = createStateDb(join(s.state, 'state.db'))
    insertSession(db, { id: 'cli-1', source: 'cli', started_at: 100, title: 'Terminal chat' })
    insertSession(db, { id: 'cron_job1_20261201_120000', source: 'cron', started_at: 110, title: 'Nightly report' })
    insertSession(db, { id: 'hook-1', source: 'webhook', started_at: 120, title: 'Deploy hook' })
    insertSession(db, { id: 'tg-1', source: 'telegram', started_at: 130, title: 'Telegram chat', chat_id: 'tg-chat-1' })
    insertSession(db, { id: 'kan-1', source: 'kanban', started_at: 140, title: 'Kanban worker' })
    // Custom plugin sources: cowtail (2 visible + 1 empty + 1 tombstoned), oneshot (1), plus a policy-overridden custom source.
    insertSession(db, { id: 'cowtail-1', source: 'cowtail', started_at: 200, title: 'Cowtail alpha' })
    insertSession(db, { id: 'cowtail-2', source: 'cowtail', started_at: 210, title: 'Cowtail beta' })
    insertSession(db, { id: 'cowtail-empty', source: 'cowtail', started_at: 215, title: 'Empty cowtail', messages: [] })
    insertSession(db, { id: 'cowtail-deleted', source: 'cowtail', started_at: 218, title: 'Deleted cowtail' })
    insertSession(db, { id: 'oneshot-1', source: 'oneshot', started_at: 220, title: 'One-shot helper' })
    insertSession(db, { id: 'policy-custom-1', source: 'cli', started_at: 230, title: 'Policy plugin chat' })
    db.prepare('INSERT INTO state_meta (key, value) VALUES (?, ?)').run(
      'gateway.local_policy.v1:policy-custom-1',
      JSON.stringify({ session_id: 'policy-custom-1', entry: { session_id: 'policy-custom-1' }, policy: { source: 'my_plugin' } }),
    )
    // Subagent whose parent is a custom source session.
    insertSession(db, { id: 'sub-cowtail', source: 'subagent', started_at: 240, title: 'Cowtail worker', parent_session_id: 'cowtail-1' })
    // Deleted tombstone must hide cowtail-deleted from discovery and counts.
    await s.deps.sessionStore.backend.tombstones.add('cowtail-deleted')
    s.deps.cliSessions.invalidate()
  })

  afterAll(async () => {
    db.close()
    await s.close()
  })

  beforeEach(async () => {
    await resetSettings()
  })

  it('auto-discovers arbitrary sources (honoring policy overrides and tombstones), defaults them to grouped, and orders sidebar_sources', async () => {
    const fresh = await bootTestServer()
    const freshDb = createStateDb(join(fresh.state, 'state.db'))
    try {
      insertSession(freshDb, { id: 'c1', source: 'cowtail', started_at: 100, title: 'Cowtail 1' })
      insertSession(freshDb, { id: 'c2', source: 'cowtail', started_at: 110, title: 'Cowtail 2' })
      insertSession(freshDb, { id: 'c-del', source: 'cowtail', started_at: 120, title: 'Cowtail deleted' })
      insertSession(freshDb, { id: 'c-empty', source: 'cowtail', started_at: 125, title: 'Cowtail empty', messages: [] })
      insertSession(freshDb, { id: 'z1', source: 'zeta_bot', started_at: 130, title: 'Zeta 1' })
      insertSession(freshDb, { id: 'p1', source: 'cli', started_at: 140, title: 'Alpha plugin' })
      freshDb.prepare('INSERT INTO state_meta (key, value) VALUES (?, ?)').run(
        'gateway.local_policy.v1:p1',
        JSON.stringify({ session_id: 'p1', entry: { session_id: 'p1' }, policy: { source: 'alpha_plugin' } }),
      )
      await fresh.deps.sessionStore.backend.tombstones.add('c-del')
      fresh.deps.cliSessions.invalidate()

      const settings = await json(await fresh.get('/api/settings'))
      const sources = settings.sidebar_sources as Json[]
      expect(sources.map((entry) => entry.id)).toEqual([
        'cli', 'claude_code', 'messaging', 'cron', 'webhook', 'kanban',
        'source:alpha_plugin', 'source:cowtail', 'source:zeta_bot',
      ])
      expect(sources.find((entry) => entry.id === 'source:cowtail')).toEqual({
        id: 'source:cowtail',
        label: 'Cowtail',
        builtin: false,
        mode: 'grouped',
        session_count: 2,
      })
      expect(sources.find((entry) => entry.id === 'source:alpha_plugin')).toEqual({
        id: 'source:alpha_plugin',
        label: 'Alpha Plugin',
        builtin: false,
        mode: 'grouped',
        session_count: 1,
      })
      // 3 default-on built-ins (cli, claude_code, messaging) + 3 discovered custom sources (default grouped) = 6 of 9.
      expect(settings.outside_chats_shown).toBe(6)
      expect(settings.outside_chats_total).toBe(9)

      const list = await json(await fresh.get('/api/sessions'))
      const rows = list.sessions as Json[]
      expect(rows.filter((r) => r.source_display_id === 'source:cowtail').map((r) => r.session_id).sort()).toEqual(['c1', 'c2'])
      expect(rows.find((r) => r.session_id === 'c1')).toMatchObject({ sidebar_group: 'source:cowtail', source_display_id: 'source:cowtail', visibility_setting: null })
      expect(rows.find((r) => r.session_id === 'p1')).toMatchObject({ sidebar_group: 'source:alpha_plugin', source_display_id: 'source:alpha_plugin' })
      expect(list.sidebar_groups).toEqual(expect.arrayContaining([
        { kind: 'source:alpha_plugin', title: 'Alpha Plugin', collapsible: true, count: 1, truncated: false, source_id: 'source:alpha_plugin' },
        { kind: 'source:cowtail', title: 'Cowtail', collapsible: true, count: 2, truncated: false, source_id: 'source:cowtail' },
        { kind: 'source:zeta_bot', title: 'Zeta Bot', collapsible: true, count: 1, truncated: false, source_id: 'source:zeta_bot' },
      ]))
    } finally {
      freshDb.close()
      await fresh.close()
    }
  })

  it('switches built-in and custom sources across hidden, grouped, and inline modes', async () => {
    // 1. Custom source: grouped -> inline -> hidden
    const groupedList = await json(await s.get('/api/sessions'))
    expect((groupedList.sessions as Json[]).find((r) => r.session_id === 'cowtail-1')).toMatchObject({
      sidebar_group: 'source:cowtail',
      source_display_id: 'source:cowtail',
      visibility_setting: null,
    })
    expect(groupedList.sidebar_groups).toEqual(expect.arrayContaining([
      { kind: 'source:cowtail', title: 'Cowtail', collapsible: true, count: 3, truncated: false, source_id: 'source:cowtail' },
    ]))

    await post(s, '/api/settings', { sidebar_source_display: { 'source:cowtail': 'inline' } })
    s.deps.cliSessions.invalidate()
    const inlineList = await json(await s.get('/api/sessions'))
    expect((inlineList.sessions as Json[]).find((r) => r.session_id === 'cowtail-1')).toMatchObject({
      sidebar_group: 'recent',
      source_display_id: 'source:cowtail',
    })
    expect((inlineList.sidebar_groups as Json[]).some((g) => g.kind === 'source:cowtail')).toBe(false)

    await post(s, '/api/settings', { sidebar_source_display: { 'source:cowtail': 'hidden' } })
    s.deps.cliSessions.invalidate()
    const hiddenList = await json(await s.get('/api/sessions'))
    expect((hiddenList.sessions as Json[]).some((r) => r.source_display_id === 'source:cowtail')).toBe(false)

    // 2. Built-ins: cli -> grouped, cron -> inline, webhook -> grouped, kanban -> grouped
    await post(s, '/api/settings', {
      sidebar_source_display: { cli: 'grouped', cron: 'inline', webhook: 'grouped', kanban: 'grouped' },
    })
    s.deps.cliSessions.invalidate()
    const mixed = await json(await s.get('/api/sessions'))
    const byId = new Map((mixed.sessions as Json[]).map((r) => [str(r.session_id), r]))
    expect(byId.get('cli-1')).toMatchObject({ sidebar_group: 'cli', source_display_id: 'cli', visibility_setting: 'show_cli_sessions' })
    expect(byId.get('cron_job1_20261201_120000')).toMatchObject({ sidebar_group: 'recent', source_display_id: 'cron', visibility_setting: 'show_cron_sessions' })
    expect(byId.get('hook-1')).toMatchObject({ sidebar_group: 'webhook', source_display_id: 'webhook', visibility_setting: 'show_webhook_sessions' })
    expect(byId.get('kan-1')).toMatchObject({ sidebar_group: 'kanban', source_display_id: 'kanban', visibility_setting: 'show_kanban_sessions' })
    expect(mixed.scheduled_session_count).toBe(1)
    expect(mixed.webhook_session_count).toBe(1)
    expect(mixed.sidebar_groups).toEqual(expect.arrayContaining([
      { kind: 'cli', title: 'Terminal and desktop apps', collapsible: true, count: 1, truncated: false, source_id: 'cli' },
      { kind: 'webhook', title: 'Webhook sessions', collapsible: true, count: 1, truncated: false, source_id: 'webhook' },
      { kind: 'kanban', title: 'Kanban', collapsible: true, count: 1, truncated: false, source_id: 'kanban' },
    ]))
    expect((mixed.sidebar_groups as Json[]).some((g) => g.kind === 'scheduled')).toBe(false)
  })

  it('propagates parent source key and display mode to delegated subagent children', async () => {
    // Grouped: subagent inherits source:cowtail and files in the cowtail group under its parent.
    const grouped = await json(await s.get('/api/sessions'))
    expect((grouped.sessions as Json[]).find((r) => r.session_id === 'sub-cowtail')).toMatchObject({
      source_display_id: 'source:cowtail',
      sidebar_group: 'source:cowtail',
      sidebar_parent_session_id: 'cowtail-1',
    })

    // Inline: subagent moves to recent alongside its parent.
    await post(s, '/api/settings', { sidebar_source_display: { 'source:cowtail': 'inline' } })
    s.deps.cliSessions.invalidate()
    const inline = await json(await s.get('/api/sessions'))
    expect((inline.sessions as Json[]).find((r) => r.session_id === 'sub-cowtail')).toMatchObject({
      source_display_id: 'source:cowtail',
      sidebar_group: 'recent',
      sidebar_parent_session_id: 'cowtail-1',
    })

    // Hidden: subagent is dropped even when CLI sessions remain visible.
    await post(s, '/api/settings', { sidebar_source_display: { 'source:cowtail': 'hidden', cli: 'inline' } })
    s.deps.cliSessions.invalidate()
    const hidden = await json(await s.get('/api/sessions'))
    expect((hidden.sessions as Json[]).some((r) => r.session_id === 'sub-cowtail')).toBe(false)
  })

  it('synchronizes sidebar_source_display and legacy show_*_sessions booleans in both directions and honors legacy query overrides', async () => {
    // Writing sidebar_source_display updates legacy booleans.
    const s1 = await json(await post(s, '/api/settings', { sidebar_source_display: { cron: 'inline', cli: 'hidden' } }))
    expect(s1.show_cron_sessions).toBe(true)
    expect(s1.show_cli_sessions).toBe(false)
    expect((s1.sidebar_source_display as Json).cron).toBe('inline')
    expect((s1.sidebar_source_display as Json).cli).toBe('hidden')

    // Writing legacy boolean false hides the source; writing true restores its prior shown mode (inline for cron, inline for cli).
    const s2 = await json(await post(s, '/api/settings', { show_cron_sessions: false }))
    expect(s2.show_cron_sessions).toBe(false)
    expect((s2.sidebar_source_display as Json).cron).toBe('hidden')

    const s3 = await json(await post(s, '/api/settings', { show_cron_sessions: true, show_webhook_sessions: true }))
    expect(s3.show_cron_sessions).toBe(true)
    expect((s3.sidebar_source_display as Json).cron).toBe('inline')
    expect((s3.sidebar_source_display as Json).webhook).toBe('grouped')

    // Legacy query parameter overrides: 0 -> hidden, 1 -> saved/prior/default shown mode.
    s.deps.cliSessions.invalidate()
    const overridden = await json(await s.get('/api/sessions?show_cli_sessions=1&show_cron_sessions=0&show_webhook_sessions=1'))
    const ids = (overridden.sessions as Json[]).map((r) => str(r.session_id))
    expect(ids).toContain('cli-1')
    expect(ids).not.toContain('cron_job1_20261201_120000')
    expect(ids).toContain('hook-1')
    expect((overridden.sessions as Json[]).find((r) => r.session_id === 'hook-1')?.sidebar_group).toBe('webhook')
  })

  it('returns sidebar_groups with matched counts on sidebar-filtered search', async () => {
    const res = await json(await s.get('/api/sessions/search?q=cowtail&include_archived=0'))
    expect(res.sidebar_filtered).toBe(true)
    expect((res.sessions as Json[]).map((r) => str(r.session_id)).sort()).toEqual(['cowtail-1', 'cowtail-2', 'sub-cowtail'])
    expect(res.sidebar_groups).toEqual([
      { kind: 'source:cowtail', title: 'Cowtail', collapsible: true, count: 3, truncated: false, source_id: 'source:cowtail' },
    ])
  })

  it('keeps wantState, navigationCounts, and gateway live probe active when only a custom source is visible', async () => {
    await post(s, '/api/settings', {
      ...allBuiltins(false),
      sidebar_source_display: { 'source:cowtail': 'grouped', 'source:my_plugin': 'hidden', 'source:oneshot': 'hidden' },
    })
    s.deps.cliSessions.invalidate()

    const settings = await json(await s.get('/api/settings'))
    expect(settings.outside_chats_shown).toBe(1)
    expect(settings.outside_chats_total).toBe(9)

    const list = await json(await s.get('/api/sessions'))
    expect((list.sessions as Json[]).map((r) => str(r.session_id)).sort()).toEqual(['cowtail-1', 'cowtail-2', 'sub-cowtail'])

    const probeEnabled = await json(await s.get('/api/sessions/gateway/stream?probe=1'))
    expect(probeEnabled.enabled).toBe(true)

    // Hiding the last custom source turns everything off cleanly.
    await post(s, '/api/settings', { sidebar_source_display: { 'source:cowtail': 'hidden' } })
    s.deps.cliSessions.invalidate()
    const settingsOff = await json(await s.get('/api/settings'))
    expect(settingsOff.outside_chats_shown).toBe(0)
    const probeDisabled = await s.get('/api/sessions/gateway/stream?probe=1')
    expect(probeDisabled.status).toBe(404)
    expect((await json(probeDisabled)).enabled).toBe(false)
  })
})

describe('per-source window isolation and truncation flags (TAL-3120)', () => {
  let s: TestServer
  let db: DatabaseSync

  beforeAll(async () => {
    s = await bootTestServer()
    db = createStateDb(join(s.state, 'state.db'))
    // Older interactive sessions must survive a >200-row custom source burst.
    insertSession(db, { id: 'cli-keep', source: 'cli', started_at: 50, title: 'Old CLI chat' })
    insertSession(db, { id: 'desktop-keep', source: 'desktop', started_at: 60, title: 'Old Desktop chat' })
    for (let i = 0; i < 205; i += 1) {
      insertSession(db, { id: `burst-${String(i)}`, source: 'cowtail', started_at: 1000 + i, title: `Burst ${String(i)}` })
    }
    insertSession(db, { id: 'small-1', source: 'mini_bot', started_at: 2000, title: 'Mini 1' })
    s.deps.cliSessions.invalidate()
  })

  afterAll(async () => {
    db.close()
    await s.close()
  })

  it('isolates custom sources from the 20-row interactive window and reports per-source truncation accurately', async () => {
    const body = await json(await s.get('/api/sessions'))
    const rows = body.sessions as Json[]
    expect(rows.map((r) => str(r.session_id))).toEqual(expect.arrayContaining(['cli-keep', 'desktop-keep', 'small-1']))
    expect(rows.filter((r) => r.source_display_id === 'source:cowtail')).toHaveLength(200)
    expect(body.sidebar_groups).toEqual(expect.arrayContaining([
      { kind: 'source:cowtail', title: 'Cowtail', collapsible: true, count: 200, truncated: true, source_id: 'source:cowtail' },
      { kind: 'source:mini_bot', title: 'Mini Bot', collapsible: true, count: 1, truncated: false, source_id: 'source:mini_bot' },
    ]))
  })

  it('matches the shared contracts/fixtures/sidebar-sources.json payload and refreshes discoverCustomSources on state.db writes', async () => {
    const fresh = await bootTestServer()
    const dbPath = join(fresh.state, 'state.db')
    const freshDb = createStateDb(dbPath)
    try {
      insertSession(freshDb, { id: 'cli-1', source: 'cli', started_at: 100, title: 'Terminal chat' })
      insertSession(freshDb, { id: 'cow-1', source: 'cowtail', started_at: 110, title: 'Cowtail 1' })
      insertSession(freshDb, { id: 'cow-2', source: 'cowtail', started_at: 120, title: 'Cowtail 2' })
      fresh.deps.cliSessions.invalidate()

      expect(discoverCustomSources(dbPath)).toEqual([{ raw: 'cowtail', id: 'source:cowtail', label: 'Cowtail', session_count: 2 }])
      const settings = await json(await fresh.get('/api/settings'))
      expect(settings.sidebar_sources).toEqual(sharedFixture.sidebar_sources)
      const listed = await json(await fresh.get('/api/sessions'))
      expect(listed.sidebar_groups).toEqual(sharedFixture.sidebar_groups)

      // Inserting a new custom source advances SQLite data_version and invalidates the cached discovery read.
      insertSession(freshDb, { id: 'next-1', source: 'next_bot', started_at: 130, title: 'Next bot' })
      expect(discoverCustomSources(dbPath)).toEqual([
        { raw: 'cowtail', id: 'source:cowtail', label: 'Cowtail', session_count: 2 },
        { raw: 'next_bot', id: 'source:next_bot', label: 'Next Bot', session_count: 1 },
      ])
    } finally {
      freshDb.close()
      await fresh.close()
    }
  })
})
