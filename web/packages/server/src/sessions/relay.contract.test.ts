import { JsonDocuments } from './storage/json-documents.js'
import { testProfileIdentity } from '../test/storage.js'
import { initializeStore } from '../test/storage.js'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { PresenceLeases, RelayPublisher, type RelayPublisherDeps } from './relay.js'
import { StreamRegistry } from './streams.js'

vi.mock(import('node:crypto'), async (original) => ({ ...(await original()), randomUUID: () => '00000000-0000-0000-0000-000000000001' }))

// The Relay gate accepts this fixture as the Web publisher's body (relay/tests/sharedContracts.test.ts), so the real publisher must produce it.
it('publishes exactly the shared publisher-snapshot fixture', async () => {
  const expected = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/publisher-snapshot.json'), 'utf8')) as { states: { startedAt: number; updatedAt: number; activityAt: number }[] }
  const now = expected.states[0]!.updatedAt / 1000
  const home = mkdtempSync(join(tmpdir(), 'talaria-relay-contract-'))
  try {
    const keyPath = join(home, 'publisher.pem')
    writeFileSync(keyPath, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }))
    const registry = new StreamRegistry()
    registry.activeRuns.set('contract-stream', { stream_id: 'contract-stream', session_id: 'contract-session', started_at: expected.states[0]!.startedAt / 1000, phase: 'running', workspace: home, model: null, provider: null, ephemeral: false })
    registry.noteToolEvent('contract-stream', now - 20, true)
    // TAL-2336: the run's latest running call is its current one.
    const call = { name: 'terminal', args: { command: 'npm test' }, tid: 'contract-call', done: false }
    registry.liveToolCalls.set('contract-stream', [call])
    registry.noteToolEvent('contract-stream', expected.states[0]!.activityAt / 1000, true, call)
    registry.notePlan('contract-stream', { completed: 2, total: 5 })
    const presence = new PresenceLeases(() => now)
    presence.renew('default', 'tab_contract')
    const requests: { url: string; body: string }[] = []
    const deps = {
      documents: new JsonDocuments(home, () => home), registry, presence, now: () => now, log: vi.fn(),
      pending: { approvalPending: () => ({ pending: null, pending_count: 0 }), clarifyPending: () => ({ pending: null, pending_count: 0 }) },
      store: { sessions: new Map(), backend: { exists: () => Promise.resolve(true) }, get: () => ({ title: 'Contract fixture', profile: 'default' }) },
      background: { sessionIds: () => Promise.resolve([]), snapshot: () => Promise.resolve({ activity_phase: 'running', worker_count: 3 }) },
      profileHome: () => home,
      profilesMatch: (row: string | null | undefined, active: string | null | undefined) => row === active,
      fetch: () => (url: string, init: { body: string }) => { requests.push({ url, body: init.body }); return Promise.resolve(new Response('{}')) },
    } as unknown as RelayPublisherDeps
    const publisher = (await initializeStore(new RelayPublisher({ url: 'https://relay.example', publisher_id: 'https://contract.example', key_id: 'contract-key', private_key_path: keyPath, profiles: { default: { identity: (await testProfileIdentity(home)), profile_id: 'prf_default' } } }, deps)))
    await publisher.publishSnapshot()
    expect(requests).toHaveLength(1)
    expect(requests[0]!.url).toBe(`https://relay.example/v1/publishers/${encodeURIComponent('https://contract.example')}/profiles/prf_default/snapshot`)
    expect(JSON.parse(requests[0]!.body)).toEqual(expected)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// TAL-59: the Relay gate accepts this snapshot (relay/tests/sharedContracts.test.ts) and alerts with the fixture's keys.
it('publishes the shared approval queue head fixture for a pending approval', async () => {
  const { snapshot: expected } = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/relay-approval-alert.json'), 'utf8')) as { snapshot: { states: { startedAt: number; updatedAt: number }[] } }
  const now = expected.states[0]!.updatedAt / 1000
  const home = mkdtempSync(join(tmpdir(), 'talaria-relay-contract-'))
  try {
    const keyPath = join(home, 'publisher.pem')
    writeFileSync(keyPath, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }))
    const registry = new StreamRegistry()
    registry.activeRuns.set('contract-stream', { stream_id: 'contract-stream', session_id: 'contract-session', started_at: expected.states[0]!.startedAt / 1000, phase: 'running', workspace: home, model: null, provider: null, ephemeral: false })
    const requests: { url: string; body: string }[] = []
    const deps = {
      documents: new JsonDocuments(home, () => home), registry, presence: new PresenceLeases(() => now), now: () => now, log: vi.fn(),
      pending: { approvalPending: () => ({ pending: { approval_id: 'contract-approval', command: 'private command', tool: { name: 'terminal', kind: 'shell', target: 'npm publish' } }, pending_count: 1 }), clarifyPending: () => ({ pending: null, pending_count: 0 }) },
      store: { sessions: new Map(), backend: { exists: () => Promise.resolve(true) }, get: () => ({ title: 'Contract fixture', profile: 'default' }) },
      background: { sessionIds: () => Promise.resolve([]), snapshot: () => Promise.resolve({ activity_phase: 'waiting_for_approval', worker_count: 0 }) },
      profileHome: () => home,
      profilesMatch: (row: string | null | undefined, active: string | null | undefined) => row === active,
      fetch: () => (url: string, init: { body: string }) => { requests.push({ url, body: init.body }); return Promise.resolve(new Response('{}')) },
    } as unknown as RelayPublisherDeps
    const publisher = (await initializeStore(new RelayPublisher({ url: 'https://relay.example', publisher_id: 'https://contract.example', key_id: 'contract-key', private_key_path: keyPath, profiles: { default: { identity: (await testProfileIdentity(home)), profile_id: 'prf_default' } } }, deps)))
    await publisher.publishSnapshot()
    expect(requests).toHaveLength(1)
    expect(JSON.parse(requests[0]!.body)).toEqual(expected)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// The Relay gate accepts this fixture as the Web publisher's session-started body (relay/tests/sharedContracts.test.ts).
it('publishes exactly the shared publisher-session-started fixture', async () => {
  const expected = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/publisher-session-started.json'), 'utf8')) as { startedAt: number }
  let now = expected.startedAt / 1000 - 10
  const home = mkdtempSync(join(tmpdir(), 'talaria-relay-contract-'))
  try {
    const keyPath = join(home, 'publisher.pem')
    writeFileSync(keyPath, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }))
    const index: Record<string, unknown>[] = []
    const requests: { url: string; body: string }[] = []
    const deps = {
      documents: new JsonDocuments(home, () => home), registry: new StreamRegistry(), presence: new PresenceLeases(() => now), now: () => now, log: vi.fn(),
      store: { readIndexEntries: () => index },
      agentSessions: () => Promise.resolve([]),
      profileHome: () => home,
      profilesMatch: (row: string | null | undefined, active: string | null | undefined) => (row ?? 'default') === active,
      fetch: () => (url: string, init: { body: string }) => { requests.push({ url, body: init.body }); return Promise.resolve(new Response('{}')) },
    } as unknown as RelayPublisherDeps
    const publisher = (await initializeStore(new RelayPublisher({ url: 'https://relay.example', publisher_id: 'https://contract.example', key_id: 'contract-key', private_key_path: keyPath, profiles: { default: { identity: (await testProfileIdentity(home)), profile_id: 'prf_default' } } }, deps)))
    await publisher.publishStarted()
    now += 10
    index.push({ session_id: 'contract-session', created_at: expected.startedAt / 1000, message_count: 1, profile: null })
    await publisher.publishStarted()
    expect(requests).toHaveLength(1)
    expect(requests[0]!.url).toBe(`https://relay.example/v1/publishers/${encodeURIComponent('https://contract.example')}/profiles/prf_default/sessions/contract-session/started`)
    expect(JSON.parse(requests[0]!.body)).toEqual(expected)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// TAL-2665: the Relay gate accepts this fixture as the Web publisher's update-available notice (relay/tests/sharedContracts.test.ts).
it('publishes exactly the shared publisher-server-notice fixture to the selected enrollment', async () => {
  const expected = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/publisher-server-notice.json'), 'utf8')) as { noticeId: string; title: string; body: string; deepLink: string }
  const home = mkdtempSync(join(tmpdir(), 'talaria-relay-contract-'))
  try {
    const keyPath = join(home, 'publisher.pem')
    writeFileSync(keyPath, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }))
    const requests: { url: string; body: string }[] = []
    const deps = {
      documents: new JsonDocuments(home, () => home), registry: new StreamRegistry(), presence: new PresenceLeases(() => 1), now: () => 1, log: vi.fn(),
      profileHome: () => home,
      profilesMatch: (row: string | null | undefined, active: string | null | undefined) => (row ?? 'default') === active,
      fetch: () => (url: string, init: { body: string }) => { requests.push({ url, body: init.body }); return Promise.resolve(new Response('{}')) },
    } as unknown as RelayPublisherDeps
    const config = { url: 'https://relay.example', publisher_id: 'https://contract.example', key_id: 'contract-key', private_key_path: keyPath, profiles: { default: { identity: (await testProfileIdentity(home)), profile_id: 'prf_default' } } }
    const notice = { kind: 'update_available' as const, id: expected.noticeId, title: expected.title, body: expected.body, url: expected.deepLink }
    const publisher = await initializeStore(new RelayPublisher(config, deps))
    await publisher.serverNotice(notice, publisher.serverNoticeDestinations()[0]!, () => true)
    expect(requests).toHaveLength(1)
    expect(requests[0]!.url).toBe(`https://relay.example/v1/publishers/${encodeURIComponent('https://contract.example')}/profiles/prf_default/notices/${encodeURIComponent(expected.noticeId)}`)
    expect(JSON.parse(requests[0]!.body)).toEqual(expected)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
