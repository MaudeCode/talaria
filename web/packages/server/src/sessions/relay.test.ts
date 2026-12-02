import { useJsonStorage } from '../test/storage.js'
import { JsonDocuments } from './storage/json-documents.js'
import { testProfileIdentity } from '../test/storage.js'
import { initializeStore } from '../test/storage.js'
import { sessionDirectory, sessionPath } from '../test/storage.js'
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SidecarResult } from '@maudecode/talaria-web-contracts'
import { FakeSidecar } from '../sidecar/fake.js'
import { bootTestServer, type TestServer, openStateDb } from '../test/harness.js'
import { fakeRelay, type FakeRelay } from '../test/notifications.js'
import { StreamRegistry } from './streams.js'
import * as atomic from '../fs/atomic.js'
import { loadRelayConfig, saveRelayConfig, PRESENCE_FENCE_SECONDS, PRESENCE_LEASE_SECONDS, PRESENCE_MAX_LEASES, PresenceLeases, RelayPublisher, validatedOrigin, type RelayConfig } from './relay.js'

useJsonStorage()

type Json = Record<string, unknown>
type Captured = FakeRelay['calls'][number]
it('projects a live Web completion without pairing and keeps terminal failures quiet', async () => {
  const server = await bootTestServer()
  try {
    const session = await server.deps.sessionStore.newSession()
    session.title = 'Release'
    session.messages = [{ role: 'user', content: 'ship it', _turn_id: 'audio-run' }, { role: 'assistant', content: '**Shipped** with ghp_abcdefghij0123456789', _turn_id: 'audio-run' }]
    server.deps.registry.registerActiveRun({ stream_id: 'audio-run', session_id: session.session_id, started_at: 1, phase: 'running', workspace: '', model: null, provider: null, ephemeral: false })
    const sub = server.deps.events.subscribe()
    server.deps.notifications.noteTerminal('audio-run', 'completed')
    const event = await sub.next(AbortSignal.timeout(1500))
    expect(event).toMatchObject({ reason: 'web_completion', web_audio: [{ eligible: true, profile: 'default', identity: expect.any(String) as string, scope: expect.any(String) as string,
      notification: { title: 'Release', body: 'Shipped with ghp_ab...6789', url: `/session/${session.session_id}`, tag: session.session_id } }] })
    sub.close()
    const later = await server.deps.sessionStore.newSession()
    server.deps.registry.registerActiveRun({ stream_id: 'later-run', session_id: later.session_id, started_at: 2, phase: 'running', workspace: '', model: null, provider: null, ephemeral: false })
    const failed = server.deps.events.subscribe()
    server.deps.notifications.noteTerminal('audio-run', 'failed')
    server.deps.notifications.noteTerminal('later-run', 'completed')
    // A failed terminal projects nothing, so the later run's completion is the first event to arrive.
    expect(await failed.next(AbortSignal.timeout(1500))).toMatchObject({ reason: 'web_completion', web_audio: [{ notification: { tag: later.session_id } }] })
    failed.close()
  } finally { await server.close() }
})
const RELAY = 'https://relay.talaria.kil.dev'
const post = (s: TestServer, path: string, body: unknown): Promise<Response> => s.get(path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
const json = async (res: Response): Promise<Json> => (await res.json()) as Json
// The background publisher and sidecar runs outlast vi.waitFor's 1 s default on a loaded CI runner.
const waitForRelay = <T>(check: () => T | Promise<T>): Promise<T> => vi.waitFor(check, { timeout: 5000 })
const deletedViews = (s: TestServer): Json[] => (JSON.parse(readFileSync(join(s.state, 'talaria-relay-deleted.json'), 'utf8')) as { views: Json[] }).views

function verifySigned(relay: FakeRelay, call: Captured, path: string): void {
  const raw = JSON.stringify(call.body)
  expect(call.url).toBe(RELAY + path)
  const signed = [call.method, path, call.headers['x-talaria-timestamp'], call.headers['x-talaria-nonce'], createHash('sha256').update(raw, 'utf8').digest('base64url')].join('\n')
  const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: relay.publicKey!.toString('base64url') }, format: 'jwk' })
  expect(cryptoVerify(null, Buffer.from(signed, 'utf8'), key, Buffer.from(call.headers['x-talaria-signature'] ?? '', 'base64url'))).toBe(true)
  expect(call.headers['x-talaria-key-id']).toBe('key-1')
}

describe('Talaria relay pairing and publishing', () => {
  let s: TestServer
  let relay: FakeRelay
  beforeEach(async () => {
    s = await bootTestServer()
    relay = fakeRelay()
    s.deps.fetch = relay.fetch
  })
  afterEach(() => { s.deps.relay.stop(); return s.close() })
  /** Pairs this test's server with its own fake relay as the default profile. */
  const paired = async (): Promise<void> => {
    expect((await post(s, '/api/talaria/relay/pair', { relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'invite-1' })).status).toBe(200)
  }

  it('rejects untrusted relays and malformed fields before touching the network', async () => {
    expect((await post(s, '/api/talaria/relay/pair', { relay_url: 'https://evil.example', publisher_id: 'https://pub.example', publisher_invitation: 'inv' })).status).toBe(400)
    expect((await post(s, '/api/talaria/relay/pair', { relay_url: RELAY, publisher_id: 'https://pub.example/path', publisher_invitation: 'inv' })).status).toBe(400)
    expect((await post(s, '/api/talaria/relay/pair', { relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: '' })).status).toBe(400)
    expect(relay.calls).toHaveLength(0)
  })

  it('registers the publisher, persists the key at 0600, and publishes a signed initial snapshot', async () => {
    const res = await post(s, '/api/talaria/relay/pair', { relay_url: RELAY + '/', publisher_id: 'https://pub.example', publisher_invitation: 'invite-1', label: 'Test box' })
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({ ok: true, publisher_id: 'https://pub.example' })
    const redeem = relay.calls[0]!
    expect(redeem.body).toMatchObject({ invitation: 'invite-1', publisherId: 'https://pub.example', label: 'Test box' })
    expect(String(redeem.body.profileId)).toMatch(/^prf_[0-9a-f]{32}$/)
    const config = (await loadRelayConfig(new JsonDocuments(s.state)))!
    expect(config).toMatchObject({ url: RELAY, publisher_id: 'https://pub.example', key_id: 'key-1' })
    expect(config.profiles.default).toEqual({ identity: (await testProfileIdentity(s.state)), profile_id: redeem.body.profileId })
    expect(statSync(config.private_key_path).mode & 0o777).toBe(0o600)
    expect(readFileSync(config.private_key_path, 'utf8')).toContain('BEGIN PRIVATE KEY')
    expect(Object.keys(JSON.parse(readFileSync(join(s.state, 'talaria-relay.json'), 'utf8')) as Json)).toEqual(['key_id', 'private_key_path', 'profiles', 'publisher_id', 'url', 'version'])
    const snapshot = relay.snapshots()[0]!
    verifySigned(relay, snapshot, `/v1/publishers/${encodeURIComponent('https://pub.example')}/profiles/${String(redeem.body.profileId)}/snapshot`)
    expect(String(snapshot.body.snapshotId)).toMatch(/^webui:[0-9a-f]{32}$/)
    expect(snapshot.body.states).toEqual([])
    expect(s.deps.relay.current()).not.toBeNull()
  })

  it('re-pairing to a different relay or publisher answers 409', async () => {
    await paired()
    const res = await post(s, '/api/talaria/relay/pair', { relay_url: RELAY, publisher_id: 'https://other.example', publisher_invitation: 'x' })
    expect(res.status).toBe(409)
  })

  it('publishes active runs, pending prompts, and terminal phases for the enrolled profile', async () => {
    await paired()
    const sid = String(((await json(await post(s, '/api/session/new', { title: 'Relay run' }))).session as Json).session_id)
    const before = relay.snapshots().length
    s.deps.registry.activeRuns.set('stream-a', { stream_id: 'stream-a', session_id: sid, started_at: 1, phase: 'agent_starting', workspace: s.state, model: null, provider: null, ephemeral: false })
    s.deps.registry.activeRuns.set('stream-h', { stream_id: 'stream-h', session_id: 'ghost', started_at: 1, phase: 'running', workspace: s.state, model: null, provider: null, ephemeral: false, health_only: true } as never)
    const publisher = s.deps.relay.current()!
    await publisher.publishSnapshot()
    let states = relay.snapshots()[before]!.body.states as Json[]
    expect(states).toHaveLength(1)
    expect(states[0]).toMatchObject({ sessionId: sid, streamId: 'stream-a', phase: 'starting', deepLink: `/sessions/${sid}` })
    expect(String(states[0]!.eventId)).toBe(`snapshot:${String(states[0]!.revision)}:${sid}`)
    expect(states[0]).not.toHaveProperty('alertEligible')
    expect(readFileSync(join(s.state, 'talaria-relay-revision'), 'utf8').trim()).toBe(String(states[0]!.revision))

    s.deps.registry.activeRuns.get('stream-a')!.phase = 'running'
    s.deps.pending.submitApproval(sid, { request_id: 'r1', tool: 'shell' })
    await publisher.publishSnapshot()
    states = relay.snapshots().at(-1)!.body.states as Json[]
    expect(states[0]!.phase).toBe('waiting_for_approval')
    s.deps.pending.resolveApproval(sid, 'r1')

    // A browser lease on the profile mutes alerts for every transition in the snapshot.
    expect(await json(await post(s, '/api/talaria/presence', { tab_id: 'tab_00000001', active: true, seq: 1 }))).toEqual({ ok: true, lease_seconds: PRESENCE_LEASE_SECONDS })
    await publisher.publishSnapshot()
    expect((relay.snapshots().at(-1)!.body.states as Json[])[0]!.alertEligible).toBe(false)
    expect(await json(await post(s, '/api/talaria/presence', { tab_id: 'tab_00000001', active: false, seq: 2 }))).toEqual({ ok: true, lease_seconds: 0 })

    // Terminal state outlives the active-run teardown.
    s.deps.notifications.noteTerminal('stream-a', 'completed')
    s.deps.registry.activeRuns.delete('stream-a')
    await publisher.publishSnapshot()
    states = relay.snapshots().at(-1)!.body.states as Json[]
    expect(states[0]).toMatchObject({ sessionId: sid, phase: 'completed' })
    expect(states[0]).not.toHaveProperty('alertEligible')
    s.deps.registry.activeRuns.delete('stream-h')
  })

  it('names the approval queue head with an opaque id that holds across snapshots and changes with the head (TAL-59)', async () => {
    await paired()
    const sid = String(((await json(await post(s, '/api/session/new', { title: 'Private approval title' }))).session as Json).session_id)
    s.deps.registry.activeRuns.set('stream-heads', { stream_id: 'stream-heads', session_id: sid, started_at: 1, phase: 'running', workspace: s.state, model: null, provider: null, ephemeral: false })
    const publisher = s.deps.relay.current()!
    const head = async () => {
      await publisher.publishSnapshot()
      const state = (relay.snapshots().at(-1)!.body.states as Json[]).find((row) => row.sessionId === sid)!
      return { phase: state.phase, approvalHeadId: state.approvalHeadId }
    }
    try {
      expect(await head()).toEqual({ phase: 'running', approvalHeadId: undefined })
      s.deps.pending.submitApproval(sid, { request_id: 'first-approval', command: 'rm -rf /private/path' })
      s.deps.pending.submitApproval(sid, { request_id: 'second-approval', command: 'cat /private/secret' })
      const first = await head()
      expect(first.phase).toBe('waiting_for_approval')
      expect(String(first.approvalHeadId)).toMatch(/^[A-Za-z0-9_-]{22}$/)
      expect(await head()).toEqual(first)
      // TAL-1463: the App's pending read names the same head, so a Live Activity answers only the approval it showed.
      const pendingHead = async () => ((await json(await s.get(`/api/approval/pending?session_id=${sid}`))).pending as Json).head_id
      expect(await pendingHead()).toBe(first.approvalHeadId)

      s.deps.pending.resolveApproval(sid, 'first-approval')
      const second = await head()
      expect(second.phase).toBe('waiting_for_approval')
      expect(second.approvalHeadId).not.toBe(first.approvalHeadId)
      expect(await pendingHead()).toBe(second.approvalHeadId)
      expect(JSON.stringify(relay.snapshots().at(-1)!.body)).not.toMatch(/second-approval|private\/secret/)

      s.deps.pending.resolveApproval(sid, 'second-approval')
      expect(await head()).toEqual({ phase: 'running', approvalHeadId: undefined })
    } finally {
      s.deps.pending.clearApprovals(sid)
      s.deps.registry.activeRuns.delete('stream-heads')
    }
  })

  it('names the question queue head the way it names approvals, and gives Allow only the whole text it approves (TAL-1469)', async () => {
    await paired()
    const sid = String(((await json(await post(s, '/api/session/new', { title: 'Private question title' }))).session as Json).session_id)
    s.deps.registry.activeRuns.set('stream-inputs', { stream_id: 'stream-inputs', session_id: sid, started_at: 1, phase: 'running', workspace: s.state, model: null, provider: null, ephemeral: false })
    const publisher = s.deps.relay.current()!
    const state = async () => {
      await publisher.publishSnapshot()
      return (relay.snapshots().at(-1)!.body.states as Json[]).find((row) => row.sessionId === sid)!
    }
    const pending = async (kind: string) => (await json(await s.get(`/api/${kind}/pending?session_id=${sid}`))).pending as Json
    try {
      s.deps.pending.submitClarify(sid, { clarify_id: 'first-question', question: 'Which private branch?' })
      s.deps.pending.submitClarify(sid, { clarify_id: 'second-question', question: 'Which private tag?' })
      const first = await state()
      expect(first.phase).toBe('waiting_for_input')
      expect(String(first.inputHeadId)).toMatch(/^[A-Za-z0-9_-]{22}$/)
      expect((await pending('clarify')).head_id).toBe(first.inputHeadId)
      s.deps.pending.resolveClarify(sid, 'first-question')
      const second = await state()
      expect(second.inputHeadId).not.toBe(first.inputHeadId)
      expect((await pending('clarify')).head_id).toBe(second.inputHeadId)
      expect(JSON.stringify(relay.snapshots().at(-1)!.body)).not.toMatch(/second-question|private tag/)
      s.deps.pending.resolveClarify(sid, 'second-question')
      expect(await state()).not.toHaveProperty('inputHeadId')

      for (const [approval, actionText] of [
        [{ command: '  git push\n  origin main ', description: 'Push' }, 'git push origin main'],
        [{ description: 'Deploy the site' }, 'Deploy the site'],
        // A command too long to show whole is never replaced by its shorter description.
        [{ command: 'x'.repeat(81), description: 'short' }, undefined],
        [{ command: 'x'.repeat(80) }, 'x'.repeat(80)],
        [{ command: 'ls', allowed_choices: ['deny'] }, undefined],
      ] as const) {
        s.deps.pending.submitApproval(sid, { request_id: 'action-text', ...approval })
        expect((await pending('approval')).action_text).toBe(actionText)
        s.deps.pending.clearApprovals(sid)
      }
    } finally {
      s.deps.pending.clearApprovals(sid)
      s.deps.pending.clearClarifies(sid)
      s.deps.registry.activeRuns.delete('stream-inputs')
    }
  })

  it('names the session\'s newest decision review by creation and its title (TAL-1966)', async () => {
    await paired()
    const sid = String(((await json(await post(s, '/api/session/new', { title: 'Decision session' }))).session as Json).session_id)
    s.deps.registry.activeRuns.set('stream-decisions', { stream_id: 'stream-decisions', session_id: sid, started_at: 1, phase: 'running', workspace: s.state, model: null, provider: null, ephemeral: false })
    const publisher = s.deps.relay.current()!
    const row = async () => {
      await publisher.publishSnapshot()
      const state = (relay.snapshots().at(-1)!.body.states as Json[]).find((candidate) => candidate.sessionId === sid)!
      return { decisionReviewId: state.decisionReviewId, decisionReviewTitle: state.decisionReviewTitle }
    }
    try {
      expect(await row()).toEqual({ decisionReviewId: undefined, decisionReviewTitle: undefined })
      const { review_id: id } = await s.deps.decisions.put({ session_id: sid }, { title: 'Release choices', items: [{ id: 'a', title: 'Decision a', question: 'Keep a?', explanation: 'Why.', current: 'As is.', recommendation: 'Keep it.', recommended_choice: 'keep', choices: [{ value: 'keep', label: 'Keep', effect: 'Nothing.' }, { value: 'change', label: 'Change', effect: 'It changes.' }] }] })
      expect(await row()).toEqual({ decisionReviewId: id, decisionReviewTitle: 'Release choices' })
      // Closing it keeps the name, so an older open review is never announced again; a newer one replaces it.
      await s.deps.decisions.cancel(id)
      expect(await row()).toEqual({ decisionReviewId: id, decisionReviewTitle: 'Release choices' })
      const { review_id: newer } = await s.deps.decisions.put({ session_id: sid }, { title: 'Storage choices', items: [{ id: 'a', title: 'Decision a', question: 'Keep a?', explanation: 'Why.', current: 'As is.', recommendation: 'Keep it.', recommended_choice: 'keep', choices: [{ value: 'keep', label: 'Keep', effect: 'Nothing.' }, { value: 'change', label: 'Change', effect: 'It changes.' }] }] })
      expect(await row()).toEqual({ decisionReviewId: newer, decisionReviewTitle: 'Storage choices' })
    } finally {
      s.deps.registry.activeRuns.delete('stream-decisions')
    }
  })

  it('keeps the session activity running after its parent reply completes while a background command runs (TAL-1520)', async () => {
    await paired()
    const sid = String(((await json(await post(s, '/api/session/new', { title: 'Background liveness' }))).session as Json).session_id)
    const publisher = s.deps.relay.current()!
    s.deps.registry.activeRuns.set('parent-bg', { stream_id: 'parent-bg', session_id: sid, started_at: 1, phase: 'running', workspace: s.state, model: null, provider: null, ephemeral: false })
    s.deps.registry.liveIds.add('command-bg')
    try {
      await s.deps.background.trackCommand(sid, 'bg-command', 'Check synthetic data')
      await s.deps.background.setCommandStream(sid, 'bg-command', 'command-bg')
      s.deps.notifications.noteTerminal('parent-bg', 'completed')
      s.deps.registry.activeRuns.delete('parent-bg')
      const state = (await publisher.buildStates('default')).find((state) => state.sessionId === sid)
      expect(state).toMatchObject({ phase: 'completed', activityPhase: 'running', streamId: 'parent-bg' })
    } finally {
      s.deps.registry.liveIds.delete('command-bg')
      await s.deps.background.settleCommand(sid, 'bg-command', 'completed', 'Done')
    }
  })

  it('publishes a finished turn with the origin of its run, so the relay can mute background completions (TAL-873)', async () => {
    await paired()
    const publisher = s.deps.relay.current()!
    const published = async (origin: 'user' | 'background' | undefined): Promise<Json> => {
      const sid = String(((await json(await post(s, '/api/session/new', { title: `Origin ${String(origin)}` }))).session as Json).session_id)
      s.deps.registry.activeRuns.set(`origin-${String(origin)}`, { stream_id: `origin-${String(origin)}`, session_id: sid, started_at: 1, phase: 'running', workspace: s.state, model: null, provider: null, ephemeral: false, ...(origin ? { origin } : {}) })
      s.deps.notifications.noteTerminal(`origin-${String(origin)}`, 'completed')
      s.deps.registry.activeRuns.delete(`origin-${String(origin)}`)
      await publisher.publishSnapshot()
      return (relay.snapshots().at(-1)!.body.states as Json[]).find((state) => state.sessionId === sid)!
    }
    expect(await published('background')).toMatchObject({ phase: 'completed', origin: 'background' })
    expect(await published('user')).toMatchObject({ phase: 'completed', origin: 'user' })
    expect(await published(undefined)).toMatchObject({ phase: 'completed', origin: 'user' })
  })

  it('acknowledges a viewed session on the relay after the snapshot carrying its terminal state', async () => {
    await paired()
    const sid = String(((await json(await post(s, '/api/session/new', { title: 'Viewed run' }))).session as Json).session_id)
    const profileId = (await loadRelayConfig(new JsonDocuments(s.state)))!.profiles.default!.profile_id
    s.deps.registry.activeRuns.set('stream-v', { stream_id: 'stream-v', session_id: sid, started_at: 1, phase: 'running', workspace: s.state, model: null, provider: null, ephemeral: false })
    s.deps.notifications.noteTerminal('stream-v', 'completed')
    s.deps.registry.activeRuns.delete('stream-v')
    const before = relay.calls.length
    const res = await post(s, '/api/talaria/viewed', { session_id: sid })
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({ ok: true })
    await waitForRelay(() => { expect(relay.views().some((c) => c.url.includes(sid))).toBe(true) })
    const calls = relay.calls.slice(before)
    const viewedIndex = calls.findIndex((c) => c.url.endsWith(`/sessions/${sid}/viewed`))
    const snapshot = calls.slice(0, viewedIndex).reverse().find((c) => c.url.endsWith('/snapshot'))!
    const terminal = (snapshot.body.states as Json[]).find((state) => state.sessionId === sid)!
    expect(terminal.phase).toBe('completed')
    const viewed = calls[viewedIndex]!
    verifySigned(relay, viewed, `/v1/publishers/${encodeURIComponent('https://pub.example')}/profiles/${profileId}/sessions/${sid}/viewed`)
    expect(Object.keys(viewed.body)).toEqual(['through'])
    expect(Number(viewed.body.through)).toBeGreaterThanOrEqual(Number(terminal.updatedAt))
    expect((await post(s, '/api/talaria/viewed', { session_id: 'missing_session_0001' })).status).toBe(404)
  })

  it('clears a deleted session\'s finished runs on the relay once, and an orphan left by an earlier deletion on first lookup', async () => {
    await paired()
    const profileId = (await loadRelayConfig(new JsonDocuments(s.state)))!.profiles.default!.profile_id
    const viewedPath = (sid: string): string => `/v1/publishers/${encodeURIComponent('https://pub.example')}/profiles/${profileId}/sessions/${sid}/viewed`
    const viewsOf = (sid: string): Captured[] => relay.views().filter((c) => c.url.endsWith(viewedPath(sid)))
    const finishedSession = async (title: string, stream: string): Promise<string> => {
      const sid = String(((await json(await post(s, '/api/session/new', { title }))).session as Json).session_id)
      s.deps.registry.activeRuns.set(stream, { stream_id: stream, session_id: sid, started_at: 1, phase: 'running', workspace: s.state, model: null, provider: null, ephemeral: false })
      s.deps.notifications.noteTerminal(stream, 'completed')
      s.deps.registry.activeRuns.delete(stream)
      await waitForRelay(() => { expect(relay.snapshots().some((c) => (c.body.states as Json[]).some((state) => state.sessionId === sid && state.phase === 'completed'))).toBe(true) })
      return sid
    }

    const deleted = await finishedSession('Deleted run', 'stream-d')
    const deletedAt = Date.now()
    expect((await post(s, '/api/session/delete', { session_id: deleted })).status).toBe(200)
    await waitForRelay(() => { expect(viewsOf(deleted)).toHaveLength(1) })
    verifySigned(relay, viewsOf(deleted)[0]!, viewedPath(deleted))
    expect(Number(viewsOf(deleted)[0]!.body.through)).toBeGreaterThanOrEqual(deletedAt)

    // A deletion from before this fix left its run on the relay; the first lookup of the tombstoned id clears it.
    const orphan = await finishedSession('Orphaned run', 'stream-o')
    expect((await s.deps.sessionStore.delete(orphan))).toBe(true)
    expect((await s.get(`/api/session?session_id=${orphan}&messages=0`)).status).toBe(404)
    await waitForRelay(() => { expect(viewsOf(orphan)).toHaveLength(1) })

    // Later lookups, an already-cleared deletion, and an id that never existed send nothing more. A real view queued
    // afterwards flushes in the same loop, so once it lands any stray acknowledgement would have landed too.
    expect((await s.get(`/api/session?session_id=${orphan}&messages=0`)).status).toBe(404)
    expect((await s.get(`/api/session?session_id=${deleted}&messages=0`)).status).toBe(404)
    expect((await s.get('/api/session?session_id=neverexisted0001&messages=0')).status).toBe(404)
    const marker = await finishedSession('Marker run', 'stream-m')
    expect((await post(s, '/api/talaria/viewed', { session_id: marker })).status).toBe(200)
    await waitForRelay(() => { expect(viewsOf(marker)).toHaveLength(1) })
    expect(viewsOf(orphan)).toHaveLength(1)
    expect(viewsOf(deleted)).toHaveLength(1)
    expect(viewsOf('neverexisted0001')).toHaveLength(0)
  })

  it('validates presence payloads and ignores stale sequence numbers', async () => {
    expect((await post(s, '/api/talaria/presence', { tab_id: 'short', active: true, seq: 1 })).status).toBe(400)
    expect((await post(s, '/api/talaria/presence', { tab_id: 'tab_00000002', active: 'yes', seq: 1 })).status).toBe(400)
    expect((await post(s, '/api/talaria/presence', { tab_id: 'tab_00000002', active: true, seq: 1.5 })).status).toBe(400)
    let now = 1000
    const leases = new PresenceLeases(() => now)
    leases.renew('default', 'tab_00000003', 5)
    leases.revoke('default', 'tab_00000003', 3)
    expect(leases.has('default')).toBe(true)
    leases.revoke('default', 'tab_00000003', 6)
    expect(leases.has('default')).toBe(false)
    leases.renew('default', 'tab_00000003', 4)
    expect(leases.has('default')).toBe(false)
    leases.renew('work', 'tab_00000004', 1)
    now += PRESENCE_LEASE_SECONDS + 1
    expect(leases.has('work')).toBe(false)
  })

  it('keeps a presence sequence fence after its lease expires', () => {
    let now = 1000
    const leases = new PresenceLeases(() => now)
    leases.renew('default', 'tab_00000005', 9)
    leases.revoke('default', 'tab_00000005', 10)
    now += PRESENCE_LEASE_SECONDS + 1
    leases.renew('default', 'tab_00000005', 9)
    expect(leases.has('default')).toBe(false)
    leases.renew('default', 'tab_00000005', 11)
    expect(leases.has('default')).toBe(true)
    // Fences stay scoped to their profile and tab.
    leases.renew('default', 'tab_00000006', 1)
    leases.renew('work', 'tab_00000005', 1)
    expect(leases.has('work')).toBe(true)
    leases.revoke('default', 'tab_00000005', 12)
    expect(leases.has('default')).toBe(true)
    // A restart starts alert-eligible with no fences.
    expect(new PresenceLeases(() => now).has('default')).toBe(false)
  })

  it('drops a presence fence after its retention so a reloaded tab with an earlier clock recovers', () => {
    let now = 1000
    const leases = new PresenceLeases(() => now)
    leases.revoke('default', 'tab_00000007', 50)
    now += PRESENCE_LEASE_SECONDS + PRESENCE_FENCE_SECONDS - 1
    leases.renew('default', 'tab_00000007', 40)
    expect(leases.has('default')).toBe(false)
    now += 1
    leases.renew('default', 'tab_00000007', 40)
    expect(leases.has('default')).toBe(true)
  })

  it('bounds presence state by evicting the least recently updated tab', () => {
    let now = 1000
    const leases = new PresenceLeases(() => now)
    leases.revoke('default', 'tab_00000000', 5)
    for (let i = 1; i < PRESENCE_MAX_LEASES; i++) leases.revoke('default', `tab_${String(i).padStart(8, '0')}`, 1)
    now += PRESENCE_LEASE_SECONDS + 1
    leases.renew('default', 'tab_00000000', 4)
    expect(leases.has('default')).toBe(false)
    leases.revoke('other', 'tab_99999999', 1)
    leases.renew('default', 'tab_00000000', 4)
    expect(leases.has('default')).toBe(true)
  })

  it('enrolls another profile with a signed request on the existing key', async () => {
    await paired()
    const config = (await loadRelayConfig(new JsonDocuments(s.state)))!
    const before = relay.calls.length
    await s.deps.relay.pair({ relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'invite-2' }, 'default', false)
    const redeem = relay.calls[before]!
    verifySigned(relay, redeem, '/v1/pairings/profile/redeem')
    expect(redeem.body).toEqual({ invitation: 'invite-2', publisherId: 'https://pub.example', profileId: config.profiles.default!.profile_id })
    expect((await loadRelayConfig(new JsonDocuments(s.state)))!.profiles.default).toEqual(config.profiles.default)
  })

  it('signs owner re-registration with the stored key after Relay refuses enrollment', async () => {
    await paired()
    const originalKey = relay.publicKey
    s.deps.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith('/v1/pairings/profile/redeem')) return Promise.resolve(new Response(null, { status: 401 }))
      return relay.fetch(input, init)
    }
    const before = relay.calls.length
    const body = { relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'recovery' }
    await expect(s.deps.relay.pair(body, 'default', false)).rejects.toMatchObject({ status: 409 })
    expect(relay.calls).toHaveLength(before)
    await expect(s.deps.relay.pair(body, 'default', true)).resolves.toEqual({ ok: true, publisher_id: 'https://pub.example' })
    verifySigned({ ...relay, publicKey: originalKey }, relay.calls[before]!, '/v1/pairings/publisher/redeem')
  })

  it('registers with a fresh invitation when the owner lost the local private key', async () => {
    await paired()
    const before = (await loadRelayConfig(new JsonDocuments(s.state)))!
    rmSync(before.private_key_path)
    const calls = relay.calls.length
    const body = { relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'recovery' }
    await expect(s.deps.relay.pair(body, 'default', true)).resolves.toEqual({ ok: true, publisher_id: 'https://pub.example' })
    expect(relay.calls[calls]).toMatchObject({
      url: RELAY + '/v1/pairings/publisher/redeem', body: { invitation: 'recovery' },
    })
    expect(relay.calls[calls]!.headers['x-talaria-key-id']).toBeUndefined()
  })

  it('surfaces relay rejections as 409/502 without persisting a broken registration', async () => {
    await paired()
    relay.snapshotStatus = 503
    const before = (await loadRelayConfig(new JsonDocuments(s.state)))!
    await expect(s.deps.relay.pair({ relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'invite-3' }, 'default', true)).rejects.toMatchObject({ status: 502 })
    expect((await loadRelayConfig(new JsonDocuments(s.state)))).toEqual(before)
    relay.snapshotStatus = 200
  })
})

describe('relay publisher failure handling', () => {
  it('retains cleanup when session existence cannot be inspected', async () => {
    const s = await bootTestServer()
    const relay = fakeRelay()
    s.deps.fetch = relay.fetch
    const sid = 'restricted-deletion'
    try {
      await s.deps.relay.pair({ relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'x' }, 'default', true)
      s.deps.relay.stop()
      mkdirSync(sessionDirectory(s.deps.sessionStore), { recursive: true })
      await s.deps.relay.clearDeleted(sid, 'default')
      chmodSync(sessionDirectory(s.deps.sessionStore), 0o000)
      expect((await s.deps.relay.start())).toBe(true)
      await waitForRelay(() => { expect(s.logs.some((line) => line.includes('EACCES')) || relay.views().some((call) => call.url.includes(sid))).toBe(true) })
      expect(relay.views().filter((call) => call.url.includes(sid))).toEqual([])
      expect(deletedViews(s)).toHaveLength(1)
      chmodSync(sessionDirectory(s.deps.sessionStore), 0o700)
      s.deps.relay.current()!.changed()
      await waitForRelay(() => { expect(deletedViews(s)).toEqual([]) })
      expect(relay.views().filter((call) => call.url.includes(sid))).toHaveLength(1)
    } finally {
      chmodSync(sessionDirectory(s.deps.sessionStore), 0o700)
      s.deps.relay.stop()
      await s.close()
    }
  })

  it.each(['write failure', 'corrupt outbox'])('preserves the session for retry after an outbox %s', async (failure) => {
    const s = await bootTestServer()
    const relay = fakeRelay()
    s.deps.fetch = relay.fetch
    let restore = (): void => undefined
    try {
      await s.deps.relay.pair({ relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'x' }, 'default', true)
      const sid = String(((await json(await post(s, '/api/session/new', { title: 'Retryable delete' }))).session as Json).session_id)
      await s.deps.sessionStore.save((await s.deps.sessionStore.get(sid)))
      const publisher = s.deps.relay.current()!
      s.deps.relay.stop()
      await publisher.idle()
      const outbox = join(s.state, 'talaria-relay-deleted.json')
      if (failure === 'corrupt outbox') writeFileSync(outbox, '{"version":1,"views":[{"sessionId":"pending"}]}')
      else {
        const write = atomic.atomicWriteTextAsync
        const spy = vi.spyOn(atomic, 'atomicWriteTextAsync').mockImplementation(async (path, text, opts) => {
          if (path === outbox) throw new Error('synthetic disk-full failure')
          await write(path, text, opts)
        })
        restore = () => { spy.mockRestore() }
      }
      expect((await post(s, '/api/session/delete', { session_id: sid })).status).toBe(500)
      expect(existsSync(sessionPath(s.deps.sessionStore, sid))).toBe(true)
      expect((await s.deps.sessionStore.get(sid)).profile).toBe('default')
      expect(relay.views().some((call) => call.url.includes(sid))).toBe(false)
      restore()
      if (failure === 'corrupt outbox') rmSync(outbox)
      expect((await post(s, '/api/session/delete', { session_id: sid })).status).toBe(200)
      expect(deletedViews(s)).toMatchObject([{ sessionId: sid }])
      expect(await s.deps.relay.start()).toBe(true)
      await s.deps.relay.current()!.idle()
      expect(relay.views().filter((call) => call.url.includes(sid))).toHaveLength(1)
      expect(deletedViews(s)).toEqual([])
    } finally {
      restore()
      s.deps.relay.stop()
      await s.close()
    }
  })

  it('holds a staged deletion through failed removal and Web restart, then covers the successful retry cutoff', async () => {
    let clock = 1_800_000_000
    const s = await bootTestServer({ now: () => clock })
    const relay = fakeRelay()
    s.deps.fetch = relay.fetch
    let restarted: TestServer | undefined
    try {
      await s.deps.relay.pair({ relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'x' }, 'default', true)
      const sid = String(((await json(await post(s, '/api/session/new', { title: 'Failed removal' }))).session as Json).session_id)
      await s.deps.sessionStore.save((await s.deps.sessionStore.get(sid)))
      const remove = vi.spyOn(s.deps.sessionStore, 'delete').mockResolvedValueOnce(false)
      try { expect((await post(s, '/api/session/delete', { session_id: sid })).status).toBe(500) } finally { remove.mockRestore() }
      expect(deletedViews(s)).toHaveLength(1)
      expect(deletedViews(s)[0]!.through).toBe(clock * 1000)
      s.deps.relay.stop()
      restarted = await bootTestServer({
        env: { HERMES_HOME: s.state, TALARIA_WEB_STATE_DIR: s.state }, now: () => clock,
        deps: (deps) => { deps.fetch = relay.fetch },
      })
      expect((await restarted.deps.relay.start())).toBe(true)
      const marker = String(((await json(await post(restarted, '/api/session/new', { title: 'Replay barrier' }))).session as Json).session_id)
      await post(restarted, '/api/talaria/viewed', { session_id: marker })
      await waitForRelay(() => { expect(relay.views().some((call) => call.url.includes(marker))).toBe(true) })
      expect(relay.views().some((call) => call.url.includes(sid))).toBe(false)
      expect(existsSync(sessionPath(s.deps.sessionStore, sid))).toBe(true)
      clock += 600
      expect((await post(restarted, '/api/session/delete', { session_id: sid })).status).toBe(200)
      await waitForRelay(() => { expect(deletedViews(s)).toEqual([]) })
      const calls = relay.views().filter((call) => call.url.includes(sid))
      expect(calls).toHaveLength(1)
      expect(calls[0]!.body.through).toBe(clock * 1000)
    } finally {
      restarted?.deps.relay.stop()
      await restarted?.close()
      s.deps.relay.stop()
      await s.close()
    }
  })

  it('replays deleted-session cleanup after a failed delivery and a Web restart with the original cutoff', async () => {
    let clock = 1_800_000_000
    const s = await bootTestServer({ now: () => clock })
    const relay = fakeRelay()
    s.deps.fetch = relay.fetch
    let restarted: TestServer | undefined
    try {
      await s.deps.relay.pair({ relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'x' }, 'default', true)
      const sid = String(((await json(await post(s, '/api/session/new', { title: 'Deleted during outage' }))).session as Json).session_id)
      const profileId = (await loadRelayConfig(new JsonDocuments(s.state)))!.profiles.default!.profile_id
      s.deps.registry.activeRuns.set('deleted-run', { stream_id: 'deleted-run', session_id: sid, started_at: clock, phase: 'running', workspace: s.state, model: null, provider: null, ephemeral: false })
      s.deps.notifications.noteTerminal('deleted-run', 'completed')
      s.deps.registry.activeRuns.delete('deleted-run')
      await waitForRelay(() => { expect(relay.snapshots().some((c) => (c.body.states as Json[]).some((state) => state.sessionId === sid && state.phase === 'completed'))).toBe(true) })
      relay.viewedStatus = 503
      expect((await post(s, '/api/session/delete', { session_id: sid })).status).toBe(200)
      await waitForRelay(() => { expect(relay.views().some((c) => c.url.includes(sid))).toBe(true) })
      const original = relay.views().find((c) => c.url.includes(sid))!
      expect(original.body.through).toBe(clock * 1000)
      s.deps.relay.stop()
      const before = relay.views().length
      clock += 600
      relay.viewedStatus = 200
      restarted = await bootTestServer({
        env: { HERMES_HOME: s.state, TALARIA_WEB_STATE_DIR: s.state }, now: () => clock,
        deps: (deps) => { deps.fetch = relay.fetch },
      })
      expect((await restarted.deps.relay.start())).toBe(true)
      await waitForRelay(() => { expect(relay.views().slice(before).some((c) => c.url.includes(sid))).toBe(true) })
      const replay = relay.views().slice(before).find((c) => c.url.includes(sid))!
      verifySigned(relay, replay, `/v1/publishers/${encodeURIComponent('https://pub.example')}/profiles/${profileId}/sessions/${sid}/viewed`)
      expect(replay.body).toEqual(original.body)
      expect(replay.headers['x-talaria-nonce']).not.toBe(original.headers['x-talaria-nonce'])
      await waitForRelay(() => { expect(deletedViews(s)).toEqual([]) })
      restarted.deps.relay.stop()
      const delivered = relay.views().length
      expect((await restarted.deps.relay.start())).toBe(true)
      // A later ordinary view acts as a barrier for another publisher pass.
      const marker = String(((await json(await post(restarted, '/api/session/new', { title: 'Marker' }))).session as Json).session_id)
      await post(restarted, '/api/talaria/viewed', { session_id: marker })
      await waitForRelay(() => { expect(relay.views().slice(delivered).some((c) => c.url.includes(marker))).toBe(true) })
      expect(relay.views().slice(delivered).some((c) => c.url.includes(sid))).toBe(false)
    } finally {
      restarted?.deps.relay.stop()
      await restarted?.close()
      s.deps.relay.stop()
      await s.close()
    }
  })

  it.each([404, 403])('retains deleted-session cleanup after HTTP %i until a replacement publisher accepts it', async (status) => {
    const s = await bootTestServer()
    const relay = fakeRelay()
    s.deps.fetch = relay.fetch
    try {
      await s.deps.relay.pair({ relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'x' }, 'default', true)
      const sid = String(((await json(await post(s, '/api/session/new', { title: 'Rejected cleanup' }))).session as Json).session_id)
      relay.viewedStatus = status
      expect((await post(s, '/api/session/delete', { session_id: sid })).status).toBe(200)
      await waitForRelay(() => { expect(s.logs.some((l) => l.includes(status === 404 ? 'does not support viewed' : 'rejected a viewed'))).toBe(true) })
      const before = relay.views().length
      relay.viewedStatus = 200
      await s.deps.relay.pair({ relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'again' }, 'default', true)
      await waitForRelay(() => { expect(relay.views().slice(before).some((c) => c.url.includes(sid))).toBe(true) })
      await waitForRelay(() => { expect(deletedViews(s)).toEqual([]) })
    } finally {
      s.deps.relay.stop()
      await s.close()
    }
  })

  it('persists bulk deletions without configuration, then delivers only the captured profile scope', async () => {
    const s = await bootTestServer()
    const relay = fakeRelay()
    s.deps.fetch = relay.fetch
    try {
      mkdirSync(s.deps.profileHome('work'), { recursive: true })
      const ids: string[] = []
      for (const profile of ['default', 'default', 'work']) {
        const sid = String(((await json(await post(s, '/api/session/new', { title: profile }))).session as Json).session_id)
        const session = (await s.deps.sessionStore.get(sid))
        session.profile = profile
        await s.deps.sessionStore.save(session)
        ids.push(sid)
      }
      const result = await json(await post(s, '/api/sessions/bulk', { action: 'delete', session_ids: ids.slice(0, 2) }))
      expect(result.results).toMatchObject(ids.slice(0, 2).map((session_id) => ({ session_id, ok: true })))
      expect(await s.deps.sessions.delete(ids[2]!)).toMatchObject({ ok: true })
      expect(relay.views()).toEqual([])
      expect(deletedViews(s).map((v) => v.profile)).toEqual(['default', 'default', 'work'])
      expect(statSync(join(s.state, 'talaria-relay-deleted.json')).mode & 0o777).toBe(0o600)
      await s.deps.relay.pair({ relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'x' }, 'default', true)
      await waitForRelay(() => { expect(deletedViews(s).map((v) => v.profile)).toEqual(['work']) })
      expect(relay.views().map((c) => c.url.split('/sessions/')[1]?.split('/')[0])).toEqual(ids.slice(0, 2))
      await s.deps.relay.pair({ relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'work' }, 'work', true)
      await waitForRelay(() => { expect(deletedViews(s)).toEqual([]) })
      const config = (await loadRelayConfig(new JsonDocuments(s.state)))!
      const call = relay.views().find((c) => c.url.includes(ids[2]!))!
      verifySigned(relay, call, `/v1/publishers/${encodeURIComponent('https://pub.example')}/profiles/${config.profiles.work!.profile_id}/sessions/${ids[2]!}/viewed`)
    } finally {
      s.deps.relay.stop()
      await s.close()
    }
  })

  it.each(['disabled', 'missing', 'identity', 'scope', 'publisher', 'origin'] as const)('keeps %s profile cleanup until its original configuration recovers', async (condition) => {
    const s = await bootTestServer()
    const relay = fakeRelay()
    s.deps.fetch = relay.fetch
    try {
      await s.deps.relay.pair({ relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'x' }, 'default', true)
      const config = (await loadRelayConfig(new JsonDocuments(s.state)))!
      s.deps.relay.stop()
      const sid = String(((await json(await post(s, '/api/session/new', { title: 'Paused cleanup' }))).session as Json).session_id)
      expect((await post(s, '/api/session/delete', { session_id: sid })).status).toBe(200)
      const pending = deletedViews(s)
      expect(pending).toHaveLength(1)
      if (condition === 'disabled') relay.snapshotStatus = 403
      if (condition === 'missing') (await saveRelayConfig(new JsonDocuments(s.state), { ...config, profiles: { other: { identity: config.profiles.default!.identity, profile_id: 'prf_other' } } }))
      if (condition === 'identity') writeFileSync(join(s.state, '.talaria-relay-profile-id'), 'pfi_11111111111111111111111111111111\n')
      if (condition === 'scope') (await saveRelayConfig(new JsonDocuments(s.state), { ...config, profiles: { default: { ...config.profiles.default!, profile_id: 'prf_different' } } }))
      if (condition === 'publisher') (await saveRelayConfig(new JsonDocuments(s.state), { ...config, publisher_id: 'https://other-publisher.example' }))
      if (condition === 'origin') (await saveRelayConfig(new JsonDocuments(s.state), { ...config, url: 'https://other-relay.example' }))
      expect((await s.deps.relay.start())).toBe(true)
      const pass = vi.spyOn(s.deps.relay.current()!, 'publishStarted')
      await waitForRelay(() => { expect(pass).toHaveBeenCalled() })
      expect(deletedViews(s)).toEqual(pending)
      expect(relay.views().some((c) => c.url.includes(sid))).toBe(false)
      pass.mockRestore()
      s.deps.relay.stop()
      relay.snapshotStatus = 200
      await saveRelayConfig(new JsonDocuments(s.state), config)
      writeFileSync(join(s.state, '.talaria-relay-profile-id'), config.profiles.default!.identity + '\n')
      expect((await s.deps.relay.start())).toBe(true)
      await waitForRelay(() => { expect(deletedViews(s)).toEqual([]) })
      expect(relay.views().filter((c) => c.url.includes(sid))).toHaveLength(1)
    } finally {
      s.deps.relay.stop()
      await s.close()
    }
  })

  it('refuses to overwrite corrupt durable cleanup when a deletion is attempted', async () => {
    const s = await bootTestServer()
    try {
      const path = join(s.state, 'talaria-relay-deleted.json')
      const corrupt = '{"version":1,"views":[{"sessionId":"pending"}]}'
      writeFileSync(path, corrupt)
      await expect(async () => { (await s.deps.relay.clearDeleted('another-deletion', 'default')) }).rejects.toThrow()
      expect(readFileSync(path, 'utf8')).toBe(corrupt)
      rmSync(path)
    } finally { await s.close() }
  })

  it('converges when a publisher is replaced while a deletion acknowledgement is in flight', async () => {
    const s = await bootTestServer()
    const relay = fakeRelay()
    s.deps.fetch = relay.fetch
    let release: () => void = () => undefined
    try {
      await s.deps.relay.pair({ relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'x' }, 'default', true)
      s.deps.relay.stop()
      await s.deps.relay.clearDeleted('inflight-deletion', 'default')
      const cutoff = deletedViews(s)[0]!.through
      const stalled = new Promise<void>((resolve) => { release = resolve })
      s.deps.fetch = async (input, init) => {
        const response = await relay.fetch(input, init)
        if (relay.views().length === 1 && (typeof input === 'string' && input.endsWith('/inflight-deletion/viewed'))) await stalled
        return response
      }
      expect((await s.deps.relay.start())).toBe(true)
      const previous = s.deps.relay.current()!
      const completedPass = vi.spyOn(previous, 'publishStarted')
      await waitForRelay(() => { expect(relay.views()).toHaveLength(1) })
      await s.deps.relay.pair({ relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'replace' }, 'default', true)
      expect(s.deps.relay.current()).not.toBe(previous)
      await waitForRelay(() => { expect(deletedViews(s)).toEqual([]) })
      release()
      await waitForRelay(() => { expect(completedPass).toHaveBeenCalled() })
      completedPass.mockRestore()
      expect(deletedViews(s)).toEqual([])
      expect(relay.views()).toHaveLength(2)
      expect(relay.views().map((c) => c.body.through)).toEqual([cutoff, cutoff])
    } finally {
      release()
      s.deps.relay.stop()
      await s.close()
    }
  })

  it('retries an accepted deletion after local persistence fails without losing a deletion queued in flight', async () => {
    const s = await bootTestServer()
    const relay = fakeRelay()
    s.deps.fetch = relay.fetch
    let release: () => void = () => undefined
    let failed = false
    const write = atomic.atomicWriteTextAsync
    const spy = vi.spyOn(atomic, 'atomicWriteTextAsync').mockImplementation(async (path, text, opts) => {
      if (!failed && path.endsWith('talaria-relay-deleted.json') && (JSON.parse(text) as { views: Json[] }).views.length === 1 && text.includes('second-deletion')) {
        failed = true
        throw new Error('synthetic acknowledgement persistence failure')
      }
      await write(path, text, opts)
    })
    try {
      await s.deps.relay.pair({ relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'x' }, 'default', true)
      s.deps.relay.stop()
      await s.deps.relay.clearDeleted('first-deletion', 'default')
      const first = deletedViews(s)[0]!
      const stalled = new Promise<void>((resolve) => { release = resolve })
      s.deps.fetch = async (input, init) => {
        const response = await relay.fetch(input, init)
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.includes('/first-deletion/viewed') && relay.views().filter((c) => c.url.includes('first-deletion')).length === 1) await stalled
        return response
      }
      expect((await s.deps.relay.start())).toBe(true)
      await waitForRelay(() => { expect(relay.views()).toHaveLength(1) })
      await s.deps.relay.clearDeleted('second-deletion', 'default')
      expect(deletedViews(s)).toHaveLength(2)
      release()
      await waitForRelay(() => { expect(failed).toBe(true) })
      expect(deletedViews(s)).toHaveLength(2)
      s.deps.relay.stop()
      expect((await s.deps.relay.start())).toBe(true)
      await waitForRelay(() => { expect(deletedViews(s)).toEqual([]) })
      const firstCalls = relay.views().filter((c) => c.url.includes('first-deletion'))
      expect(firstCalls.length).toBeGreaterThanOrEqual(2)
      expect(firstCalls.every((c) => c.body.through === first.through)).toBe(true)
      expect(new Set(firstCalls.map((c) => c.headers['x-talaria-nonce'])).size).toBe(firstCalls.length)
      expect(relay.views().some((c) => c.url.includes('second-deletion'))).toBe(true)
    } finally {
      release()
      spy.mockRestore()
      s.deps.relay.stop()
      await s.close()
    }
  })

  it('isolates a permanent failure to one profile and raises retryable ones', async () => {
    const s = await bootTestServer()
    const relay = fakeRelay()
    s.deps.fetch = relay.fetch
    try {
      await s.deps.relay.pair({ relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'x' }, 'default', true)
      const base = (await loadRelayConfig(new JsonDocuments(s.state)))!
      const config: RelayConfig = { ...base, profiles: { ...base.profiles, other: { identity: '', profile_id: 'prf_other' } } }
      const publisher = (await initializeStore(new RelayPublisher(config, { documents: new JsonDocuments(s.state, s.deps.profileHome), registry: s.deps.registry, pending: s.deps.pending, store: s.deps.sessionStore, presence: s.deps.relay.presence, profileHome: s.deps.profileHome, profilesMatch: s.deps.profilesMatch, agentSessions: () => Promise.resolve([]), fetch: () => s.deps.fetch, now: () => Date.now() / 1000, log: (l) => s.logs.push(l) })))
      relay.failOnly = 'prf_other'
      relay.snapshotStatus = 403
      await publisher.publishSnapshot(true)
      expect(relay.snapshots().filter((c) => c.url.includes('prf_other'))).toHaveLength(1)
      relay.snapshotStatus = 200
      await publisher.publishSnapshot(true)
      expect(relay.snapshots().filter((c) => c.url.includes('prf_other'))).toHaveLength(1)
      expect(s.logs.some((l) => l.includes('disabled profile after permanent HTTP 403'))).toBe(true)
      relay.failOnly = null
      relay.snapshotStatus = 503
      await expect(publisher.publishSnapshot(true)).rejects.toThrow('HTTP 503')
      await expect(publisher.publishSnapshot()).rejects.toThrow('HTTP 503')
    } finally {
      s.deps.relay.stop()
      await s.close()
    }
  })

  it('stamps a terminal row with the moment its turn ended, not the snapshot build time', async () => {
    const s = await bootTestServer()
    const relay = fakeRelay()
    s.deps.fetch = relay.fetch
    try {
      await s.deps.relay.pair({ relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'x' }, 'default', true)
      let clock = 1_800_000_000
      const publisher = (await initializeStore(new RelayPublisher((await loadRelayConfig(new JsonDocuments(s.state)))!, { documents: new JsonDocuments(s.state, s.deps.profileHome), registry: s.deps.registry, pending: s.deps.pending, store: s.deps.sessionStore, presence: s.deps.relay.presence, profileHome: s.deps.profileHome, profilesMatch: s.deps.profilesMatch, agentSessions: () => Promise.resolve([]), fetch: () => s.deps.fetch, now: () => clock, log: (l) => s.logs.push(l) })))
      const sid = String(((await json(await post(s, '/api/session/new', { title: 'Ended run' }))).session as Json).session_id)
      s.deps.registry.activeRuns.set('stream-t', { stream_id: 'stream-t', session_id: sid, started_at: 1, phase: 'running', workspace: s.state, model: null, provider: null, ephemeral: false })
      publisher.noteTerminal('stream-t', 'completed')
      s.deps.registry.activeRuns.delete('stream-t')
      clock += 5
      await publisher.publishSnapshot()
      expect((relay.snapshots().at(-1)!.body.states as Json[])[0]).toMatchObject({ sessionId: sid, phase: 'completed', updatedAt: 1_800_000_000_000 })
    } finally {
      s.deps.relay.stop()
      await s.close()
    }
  })

  it('treats viewed as a no-op without a relay and logs an old relay once', async () => {
    const s = await bootTestServer()
    const relay = fakeRelay()
    s.deps.fetch = relay.fetch
    try {
      const sid = String(((await json(await post(s, '/api/session/new', { title: 'Unpaired' }))).session as Json).session_id)
      expect(await json(await post(s, '/api/talaria/viewed', { session_id: sid }))).toEqual({ ok: true })
      expect(relay.calls).toHaveLength(0)
      await s.deps.relay.pair({ relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'x' }, 'default', true)
      relay.viewedStatus = 404
      for (let i = 0; i < 2; i++) {
        expect(await json(await post(s, '/api/talaria/viewed', { session_id: sid }))).toEqual({ ok: true })
        await waitForRelay(() => { expect(relay.views()).toHaveLength(i + 1) })
      }
      await waitForRelay(() => { expect(s.logs.filter((l) => l.includes('does not support viewed acknowledgements'))).toHaveLength(1) })
      expect(s.deps.relay.current()).not.toBeNull()
    } finally {
      s.deps.relay.stop()
      await s.close()
    }
  })

  it('requires an owner registration before profile enrollment and refuses v1 state', async () => {
    const s = await bootTestServer()
    const relay = fakeRelay()
    s.deps.fetch = relay.fetch
    try {
      await expect(s.deps.relay.pair({ relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'x' }, 'default', false)).rejects.toMatchObject({ status: 409 })
      expect(relay.calls).toHaveLength(0)
      expect((await s.deps.relay.start())).toBe(false)
      expect(existsSync(join(s.state, 'talaria-relay.json'))).toBe(false)
    } finally {
      await s.close()
    }
  })

  it('validatedOrigin keeps a bare HTTPS origin and refuses plain HTTP, credentials and paths', () => {
    expect(validatedOrigin('https://a.example/')).toBe('https://a.example')
    expect(() => validatedOrigin('http://a.example', true)).toThrow('HTTPS origin')
    expect(() => validatedOrigin('https://u:p@a.example')).toThrow()
    expect(() => validatedOrigin('https://a.example/x')).toThrow()
  })
})

describe('session-started events from the running server', () => {
  it('announces a new chat and a new Agent session once each, and a stalled relay never blocks chat or the list', async () => {
    const sidecar = new FakeSidecar()
    const s = await bootTestServer({ sidecar })
    const relay = fakeRelay()
    const attempts: string[] = []
    let release: () => void = () => undefined
    const stalled = new Promise<void>((resolve) => { release = resolve })
    s.deps.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (!url.endsWith('/started')) return relay.fetch(input, init)
      attempts.push(url)
      return stalled.then(() => relay.fetch(input, init))
    }
    const reply = (params: Record<string, unknown>): SidecarResult<'chat.start'> => ({
      status: 'completed', messages: [{ role: 'user', content: String(params.user_message) }, { role: 'assistant', content: 'Hi' }], final_response: 'Hi', error: null, failed: false, partial: false,
      compression_exhausted: false, tool_limit_reached: false, max_iterations_summary_request: '', usage: null, context: { context_length: 200000 }, model: 'test-model', provider: 'test', compressed: false,
      agent_session_id: 'x', token_sent: true, pending_steer: '', live_tool_calls: [],
    } as unknown as SidecarResult<'chat.start'>)
    sidecar.respond('chat.start', reply)
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Hello"', usage: null }))
    const chat = async (message: string): Promise<string> => {
      const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
      expect((await post(s, '/api/chat/start', { session_id: sid, message })).status).toBe(200)
      await waitForRelay(async () => { expect(((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages).toHaveLength(2) })
      return sid
    }
    try {
      await s.deps.relay.pair({ relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'x' }, 'default', true)
      const profileId = (await loadRelayConfig(new JsonDocuments(s.state)))!.profiles.default!.profile_id
      const startedPath = (sid: string): string => `/v1/publishers/${encodeURIComponent('https://pub.example')}/profiles/${profileId}/sessions/${sid}/started`
      // A publisher pass ends before the next one's snapshot, so two snapshots mean tracking began before these sessions.
      const passes = async (): Promise<void> => {
        for (let i = 0; i < 2; i++) {
          const before = relay.snapshots().length
          s.deps.relay.current()!.changed()
          await waitForRelay(() => { expect(relay.snapshots().length).toBeGreaterThan(before) })
        }
      }
      await passes()

      const first = await chat('hello there')
      await waitForRelay(() => { expect(attempts).toEqual([RELAY + startedPath(first)]) })
      // The relay has not answered: another chat still starts and the list still reads.
      const second = await chat('and again')
      expect(((await json(await s.get('/api/sessions'))).sessions as Json[]).map((row) => row.session_id)).toEqual(expect.arrayContaining([first, second]))

      const db = openStateDb(join(s.state, 'state.db'))
      db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, model TEXT, started_at REAL NOT NULL, message_count INTEGER DEFAULT 0, title TEXT, parent_session_id TEXT, ended_at REAL, end_reason TEXT);
        CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL)`)
      const startedAt = Date.now() / 1000
      db.prepare('INSERT INTO sessions (id, source, started_at, message_count, title) VALUES (?, ?, ?, ?, ?)').run('cli_session_0001', 'cli', startedAt, 1, 'From the terminal')
      db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run('cli_session_0001', 'user', 'hi', startedAt)
      db.close()

      release()
      const started = (): Captured[] => relay.calls.filter((c) => c.url.endsWith('/started'))
      await waitForRelay(() => {
        s.deps.relay.current()!.changed()
        expect(started().map((c) => c.body.sessionId)).toEqual(expect.arrayContaining([first, second, 'cli_session_0001']))
      })
      const firstCall = started().find((c) => c.body.sessionId === first)!
      verifySigned(relay, firstCall, startedPath(first))
      expect(firstCall.body).toEqual({ version: 1, eventId: `started:${first}`, publisherId: 'https://pub.example', profileId, sessionId: first, startedAt: firstCall.body.startedAt })

      // Another turn and further publisher passes announce nothing more.
      expect((await post(s, '/api/chat/start', { session_id: first, message: 'one more' })).status).toBe(200)
      await waitForRelay(async () => { expect(((await json(await s.get(`/api/session?session_id=${first}`))).session as Json).messages).toHaveLength(4) })
      await passes()
      expect(started().map((c) => c.body.sessionId).sort()).toEqual([first, second, 'cli_session_0001'].sort())
    } finally {
      release()
      s.deps.relay.stop()
      await s.close()
    }
  })
})


describe('session activity lifecycle (TAL-1520)', () => {
  it('tombstones deleted activity after acknowledgement and persists its revision fence', async () => {
    const server = await bootTestServer()
    const remote = fakeRelay()
    server.deps.fetch = remote.fetch
    try {
      await post(server, '/api/talaria/relay/pair', { relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'synthetic' })
      const session = await server.deps.sessionStore.newSession()
      await server.deps.sessionStore.save(session)
      server.deps.registry.activeRuns.set('deleted-parent', { stream_id: 'deleted-parent', session_id: session.session_id, started_at: 1, phase: 'running', workspace: server.state, model: null, provider: null, ephemeral: false })
      server.deps.notifications.noteTerminal('deleted-parent', 'completed')
      server.deps.registry.activeRuns.delete('deleted-parent')
      await server.deps.relay.current()!.publishSnapshot()
      expect((await post(server, '/api/session/delete', { session_id: session.session_id })).status).toBe(200)
      await waitForRelay(() => { expect(deletedViews(server)).toEqual([]) })
      const tombstones = remote.calls.filter((call) => call.url.endsWith(`/sessions/${session.session_id}/activity`) && call.body.state === null)
      expect(tombstones).toHaveLength(1)
      const tombstone = tombstones[0]!
      verifySigned(remote, tombstone, new URL(tombstone.url).pathname)
      expect(remote.calls.indexOf(tombstone)).toBeGreaterThan(remote.calls.findIndex((call) => call.url.endsWith(`/sessions/${session.session_id}/viewed`)))
      const revision = Number(tombstone.body.revision)
      expect(Number(readFileSync(join(server.state, 'talaria-relay-revision'), 'utf8'))).toBeGreaterThanOrEqual(revision)
      server.deps.relay.stop()
      expect(await server.deps.relay.start()).toBe(true)
      const next = await server.deps.sessionStore.newSession()
      server.deps.registry.activeRuns.set('next-parent', { stream_id: 'next-parent', session_id: next.session_id, started_at: 2, phase: 'running', workspace: server.state, model: null, provider: null, ephemeral: false })
      expect((await server.deps.relay.current()!.buildStates('default')).find((state) => state.sessionId === next.session_id)?.revision).toBeGreaterThan(revision)
    } finally { server.deps.registry.activeRuns.delete('next-parent'); server.deps.relay.stop(); await server.close() }
  })

  it('publishes only the parent activity for an actual background command (TAL-1520)', async () => {
    const sidecar = new FakeSidecar()
    const completed = new FakeSidecar()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let entered!: () => void
    const running = new Promise<void>((resolve) => { entered = resolve })
    sidecar.respond('chat.start', async (params) => { entered(); await gate; return completed.call('chat.start', params) })
    const server = await bootTestServer({ sidecar })
    server.deps.fetch = fakeRelay().fetch
    let streamId = ''
    try {
      await post(server, '/api/talaria/relay/pair', { relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'synthetic' })
      const session = await server.deps.sessionStore.newSession()
      session.messages = [{ role: 'user', content: 'Start', _turn_id: 'parent', timestamp: 100 }, { role: 'assistant', content: 'Started', _turn_id: 'parent', timestamp: 101 }]
      await server.deps.sessionStore.save(session)
      const response = await post(server, '/api/background', { session_id: session.session_id, prompt: 'Synthetic work' })
      expect(response.status).toBe(200)
      const started = await json(response)
      streamId = String(started.stream_id)
      await running
      const states = await server.deps.relay.current()!.buildStates('default')
      expect(states.find((state) => state.sessionId === session.session_id)).toMatchObject({ activityPhase: 'running' })
      expect(states.map((state) => state.sessionId)).toEqual([session.session_id])
    } finally { release(); if (streamId) await server.deps.turns.finished(streamId); server.deps.relay.stop(); await server.close() }
  })

  it.each(['delegation', 'process', 'watch', 'background_command'] as const)('keeps %s work after retention/reload, goes stale on lost ownership, and respects session fences', async (kind) => {
    let clock = 10_000
    const sidecar = new FakeSidecar()
    const server = await bootTestServer({ sidecar, now: () => clock })
    const remote = fakeRelay()
    server.deps.fetch = remote.fetch
    let available = true
    let running = true
    try {
      await post(server, '/api/talaria/relay/pair', { relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'synthetic' })
      const sid = String(((await json(await post(server, '/api/session/new', { title: 'Synthetic background' }))).session as Json).session_id)
      const session = await server.deps.sessionStore.get(sid)
      session.messages = [{ role: 'user', content: 'Start work', _turn_id: 'parent', timestamp: clock }, { role: 'assistant', content: 'Started', _turn_id: 'parent', timestamp: clock }]
      await server.deps.sessionStore.save(session)
      sidecar.respond('process.background_list', () => {
        if (!available) throw new Error('synthetic Agent unavailable')
        return {
          delegations: kind === 'delegation' ? [{ delegation_id: 'unit-1', origin_ui_session_id: sid, state: running ? 'running' : 'completed', dispatched_at: 10_000, completed_at: running ? null : clock, updated_at: clock, goals: ['One', 'Two'], child_statuses: running ? [] : ['completed', 'completed'], has_result: !running, live_status: running ? 'running' : null }] : [],
          processes: kind === 'process' || kind === 'watch' ? [{ process_id: 'proc_fixture', session_key: sid, command: 'synthetic', started_at: 10_000, exited: !running, exited_at: running ? null : clock, exit_code: running ? null : 0, completion_reason: '', watched: kind === 'watch' }] : [],
        }
      })
      if (kind === 'background_command') {
        await server.deps.background.trackCommand(sid, 'command', 'Synthetic command')
        await server.deps.background.setCommandStream(sid, 'command', 'background-stream')
        server.deps.registry.liveIds.add('background-stream')
      }
      server.deps.registry.activeRuns.set('parent', { stream_id: 'parent', session_id: sid, started_at: clock, phase: 'running', workspace: server.state, model: null, provider: null, ephemeral: false })
      server.deps.notifications.noteTerminal('parent', 'completed')
      server.deps.registry.activeRuns.delete('parent')
      const read = async () => (await server.deps.relay.current()!.buildStates('default')).find((row) => row.sessionId === sid)
      expect(await read()).toMatchObject({ phase: 'completed', activityPhase: 'running', streamId: 'parent' })
      expect(await server.deps.requestScope.run({ requestProfile: 'other' }, read)).toMatchObject({ activityPhase: 'running' })
      const call = sidecar.calls.filter((call) => call.method === 'process.background_list').at(-1)!
      expect(call.params).toMatchObject({ profile_home: server.deps.profileHome('default') })
      clock += 901
      expect(await read()).toMatchObject({ activityPhase: 'running' })
      server.deps.relay.stop()
      expect(await server.deps.relay.start()).toBe(true)
      expect(await read()).toMatchObject({ phase: 'completed', streamId: 'parent', activityPhase: 'running' })
      available = false
      if (kind === 'background_command') server.deps.registry.liveIds.delete('background-stream')
      expect(await read()).toMatchObject({ activityPhase: 'stale' })
      available = true
      if (kind === 'background_command') server.deps.registry.liveIds.add('background-stream')
      expect(await read()).toMatchObject({ activityPhase: 'running' })
      server.deps.pending.submitApproval(sid, { request_id: 'approval', tool: 'shell' })
      expect(await read()).toMatchObject({ activityPhase: 'waiting_for_approval' })
      server.deps.pending.resolveApproval(sid, 'approval')
      server.deps.pending.submitClarify(sid, { clarify_id: 'input', question: 'Which?' })
      expect(await read()).toMatchObject({ activityPhase: 'waiting_for_input' })
      server.deps.pending.resolveClarify(sid, 'input')
      server.deps.registry.activeRuns.set('wake', { stream_id: 'wake', session_id: sid, started_at: clock, phase: 'running', workspace: server.state, model: null, provider: null, ephemeral: false })
      running = false
      if (kind === 'background_command') await server.deps.background.settleCommand(sid, 'command', 'completed', 'Done')
      expect(await read()).toMatchObject({ activityPhase: 'running', streamId: 'wake' })
      server.deps.notifications.noteTerminal('wake', 'completed')
      server.deps.registry.activeRuns.delete('wake')
      expect(await read()).toMatchObject({ activityPhase: 'completed', streamId: 'wake' })
      session.profile = 'other'
      await server.deps.sessionStore.save(session)
      expect(await read()).toBeUndefined()
      session.profile = null
      await server.deps.sessionStore.save(session)
      await server.deps.sessionStore.delete(sid)
      expect(await read()).toBeUndefined()
    } finally { server.deps.registry.liveIds.delete('background-stream'); server.deps.relay.stop(); await server.close() }
  })

  it.each(['failed', 'cancelled'] as const)('retains the parent %s outcome when rebuilding a background-only session', async (phase) => {
    const server = await bootTestServer()
    server.deps.fetch = fakeRelay().fetch
    try {
      const session = await server.deps.sessionStore.newSession()
      session.messages = [{ role: 'user', content: 'Start', _turn_id: 'parent', timestamp: 100 }, { role: 'assistant', content: '', _turn_id: 'parent', _error: true, _terminal_state: phase === 'failed' ? 'error' : 'cancelled', timestamp: 101 }]
      await server.deps.sessionStore.save(session)
      await server.deps.background.trackCommand(session.session_id, 'command', 'Synthetic')
      await server.deps.background.setCommandStream(session.session_id, 'command', 'command-stream')
      server.deps.registry.liveIds.add('command-stream')
      await post(server, '/api/talaria/relay/pair', { relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'synthetic' })
      const read = async () => (await server.deps.relay.current()!.buildStates('default')).find((row) => row.sessionId === session.session_id)
      expect(await read()).toMatchObject({ phase, activityPhase: 'running', streamId: 'parent' })
      await server.deps.background.settleCommand(session.session_id, 'command', 'completed', 'Done')
      expect(await read()).toMatchObject({ phase, activityPhase: phase, streamId: 'parent' })
    } finally { server.deps.registry.liveIds.delete('command-stream'); server.deps.relay.stop(); await server.close() }
  })
})

describe('relay activity of a running turn (TAL-874)', () => {
  it('counts the run\'s tool calls and keeps its last activity when the run is republished unchanged', async () => {
    let clock = 1_800_000_000
    const sidecar = new FakeSidecar()
    const steps: (() => void)[] = []
    const step = (): Promise<void> => new Promise((resolve) => { steps.push(resolve) })
    const tool = (event: 'tool' | 'tool_complete', tid: string) => ({ event, data: { event_type: event === 'tool' ? 'tool.started' : 'tool.completed', name: 'terminal', preview: null, args: { command: 'ls' }, tid } })
    sidecar.respond('chat.start', async (_params, emit, opts) => {
      emit(tool('tool', 'call-1'))
      await step()
      emit(tool('tool_complete', 'call-1'))
      emit(tool('tool', 'call-2'))
      await new Promise((resolve) => opts.signal?.addEventListener('abort', resolve))
      return { status: 'cancelled', messages: [], final_response: '', error: null, failed: false, partial: false, compression_exhausted: false, tool_limit_reached: false, max_iterations_summary_request: '', usage: {}, context: {}, model: 'test-model', provider: 'test', compressed: false, agent_session_id: 'x', token_sent: false, pending_steer: '', live_tool_calls: [] } as unknown as SidecarResult<'chat.start'>
    })
    const server = await bootTestServer({ sidecar, now: () => clock })
    const relay = fakeRelay()
    server.deps.fetch = relay.fetch
    // The registry batches tool activity before waking the publisher; the test wakes it at once.
    server.deps.registry.toolWakeMs = 0
    let streamId = ''
    try {
      await post(server, '/api/talaria/relay/pair', { relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'synthetic' })
      const sid = String(((await json(await post(server, '/api/session/new', { title: 'Tool run' }))).session as Json).session_id)
      const response = await post(server, '/api/chat/start', { session_id: sid, message: 'List the files' })
      expect(response.status, await response.clone().text()).toBe(200)
      streamId = String((await json(response)).stream_id)
      const row = async () => (await server.deps.relay.current()!.buildStates('default')).find((state) => state.sessionId === sid)
      await waitForRelay(async () => { expect(await row()).toMatchObject({ phase: 'running', toolCount: 1, activityAt: 1_800_000_000_000 }) })
      await waitForRelay(() => { expect((relay.snapshots().at(-1)?.body.states as Json[] | undefined)?.find((state) => state.sessionId === sid)).toMatchObject({ toolCount: 1 }) })
      clock += 30
      await waitForRelay(() => { expect(steps).toHaveLength(1) })
      steps[0]!()
      // Tool activity alone wakes the publisher, well before its idle refresh.
      await waitForRelay(() => { expect((relay.snapshots().at(-1)?.body.states as Json[] | undefined)?.find((state) => state.sessionId === sid)).toMatchObject({ toolCount: 2, activityAt: 1_800_000_030_000 }) })
      // A republish of the unchanged run moves updatedAt but never the last activity.
      clock += 60
      expect(await row()).toMatchObject({ toolCount: 2, activityAt: 1_800_000_030_000, updatedAt: 1_800_000_090_000 })
      // A phase change is activity.
      server.deps.pending.submitApproval(sid, { request_id: 'approval', tool: 'shell' })
      expect(await row()).toMatchObject({ phase: 'waiting_for_approval', toolCount: 2, activityAt: 1_800_000_090_000 })
      clock += 60
      expect(await row()).toMatchObject({ activityAt: 1_800_000_090_000 })
      server.deps.pending.resolveApproval(sid, 'approval')
    } finally {
      for (const release of steps) release()
      if (streamId) { await server.get(`/api/chat/cancel?stream_id=${streamId}`); await server.deps.turns.finished(streamId) }
      server.deps.relay.stop()
      await server.close()
    }
  })
})

describe('the current call on a relay row (TAL-2336)', () => {
  it('names the latest running call, else the last finished one, and the call an approval holds, redacted and capped', async () => {
    const sidecar = new FakeSidecar()
    const steps: (() => void)[] = []
    let ended = false
    const step = (): Promise<void> => ended ? Promise.resolve() : new Promise((resolve) => { steps.push(resolve) })
    const start = (tid: string, name: string, args: Json) => ({ event: 'tool', data: { event_type: 'tool.started', name, preview: null, args, tid } })
    const complete = (tid: string, name: string, args: Json, raw_result: Json) => ({ event: 'tool_complete', data: { event_type: 'tool.completed', name, preview: 'done', args, tid, raw_result } })
    const long = `echo ${'x'.repeat(100)}`
    sidecar.respond('chat.start', async (params, emit, opts) => {
      emit(start('a', 'terminal', { command: 'npm test' }))
      await step()
      // A later call that finishes leaves the earlier running one current.
      emit(start('b', 'read_file', { path: 'README.md' }))
      emit(complete('b', 'read_file', { path: 'README.md' }, { content: '1|hi', total_lines: 1 }))
      await step()
      emit(complete('a', 'terminal', { command: 'npm test' }, { output: '', exit_code: 1, error: 'failed' }))
      await step()
      emit(start('c', 'terminal', { command: long }))
      await step()
      emit(start('d', 'terminal', { command: 'npm publish --token ghp_abcdefghij0123456789' }))
      emit({ event: 'approval', data: { request_id: 'req-1', approval_id: 'approval-1', tool_call_id: 'd', command: 'npm publish', session_id: params.session_id } })
      await new Promise((resolve) => opts.signal?.addEventListener('abort', resolve))
      return { status: 'cancelled', messages: [], final_response: '', error: null, failed: false, partial: false, compression_exhausted: false, tool_limit_reached: false, max_iterations_summary_request: '', usage: {}, context: {}, model: 'test-model', provider: 'test', compressed: false, agent_session_id: 'x', token_sent: false, pending_steer: '', live_tool_calls: [] } as unknown as SidecarResult<'chat.start'>
    })
    const server = await bootTestServer({ sidecar })
    const relay = fakeRelay()
    server.deps.fetch = relay.fetch
    server.deps.registry.toolWakeMs = 0
    let streamId = ''
    try {
      await post(server, '/api/talaria/relay/pair', { relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'synthetic' })
      const sid = String(((await json(await post(server, '/api/session/new', { title: 'Tool run' }))).session as Json).session_id)
      const response = await post(server, '/api/chat/start', { session_id: sid, message: 'Test and publish' })
      expect(response.status, await response.clone().text()).toBe(200)
      streamId = String((await json(response)).stream_id)
      const tool = async () => (await server.deps.relay.current()!.buildStates('default')).find((state) => state.sessionId === sid)?.currentTool
      const next = async (count: number) => { await waitForRelay(() => { expect(steps).toHaveLength(count) }); steps[count - 1]!() }
      await waitForRelay(async () => { expect(await tool()).toEqual({ kind: 'shell', target: 'npm test', done: false }) })
      // The publisher sends it on the row.
      await waitForRelay(() => { expect((relay.snapshots().at(-1)?.body.states as Json[] | undefined)?.find((state) => state.sessionId === sid)).toMatchObject({ currentTool: { kind: 'shell', target: 'npm test', done: false } }) })
      await next(1)
      await waitForRelay(() => { expect(steps).toHaveLength(2) })
      expect(await tool()).toEqual({ kind: 'shell', target: 'npm test', done: false })
      await next(2)
      await waitForRelay(async () => { expect(await tool()).toEqual({ kind: 'shell', target: 'npm test', done: true, failed: true, outcome: { key: 'exit', tone: 'error', count: 1 } }) })
      // TAL-2341: the transcript's outcome switch leaves the activity's outcome alone.
      await post(server, '/api/settings', { tool_row_outcomes: false })
      expect((await tool())?.outcome).toEqual({ key: 'exit', tone: 'error', count: 1 })
      await post(server, '/api/settings', { tool_row_outcomes: true })
      await next(3)
      await waitForRelay(async () => { expect((await tool())?.target).toBe(`${long.slice(0, 63)}…`) })
      await next(4)
      await waitForRelay(async () => { expect(await tool()).toMatchObject({ kind: 'shell', done: false, outcome: { key: 'pending_approval', tone: 'attention' } }) })
      // Redacted as the call's transcript row is.
      expect((await tool())?.target).toBe('npm publish --token ***')
      // With call details off, the row carries the call's kind and outcome but no text it named.
      const off = await post(server, '/api/settings', { activity_call_details: false })
      expect(off.status, await off.clone().text()).toBe(200)
      expect(await tool()).toEqual({ kind: 'shell', target: '', done: false, outcome: { key: 'pending_approval', tone: 'attention' } })
      // TAL-2341: with the Live Activity switch off the row names no call.
      await post(server, '/api/settings', { live_activity_current_tool: false })
      expect(await tool()).toBeUndefined()
    } finally {
      ended = true
      for (const release of steps) release()
      if (streamId) { await server.get(`/api/chat/cancel?stream_id=${streamId}`); await server.deps.turns.finished(streamId) }
      server.deps.relay.stop()
      await server.close()
    }
  })
})

describe('plan and worker counts on activity rows (TAL-1422)', () => {
  const todos = (...states: string[]) => JSON.stringify({ todos: states.map((status, index) => ({ id: String(index), content: `Step ${String(index)}`, status })) })

  it('counts the run\'s plan and the session\'s workers, and clears them on plan completion, finish and turn replacement', async () => {
    let clock = 1_800_000_000
    const sidecar = new FakeSidecar()
    const steps: (() => void)[] = []
    // Once the test ends, every later step passes at once, so a failed assertion never leaves the run waiting.
    let ended = false
    const step = (): Promise<void> => ended ? Promise.resolve() : new Promise((resolve) => { steps.push(resolve) })
    const todo = (tid: string, result: string) => [
      { event: 'tool', data: { event_type: 'tool.started', name: 'todo', preview: null, args: {}, tid } },
      { event: 'tool_complete', data: { event_type: 'tool.completed', name: 'todo', preview: null, args: {}, tid, todo_result: result } },
    ]
    sidecar.respond('chat.start', async (_params, emit, opts) => {
      for (const frame of todo('todo-1', todos('completed', 'in_progress', 'pending', 'cancelled'))) emit(frame)
      await step()
      for (const frame of todo('todo-2', todos('completed', 'completed', 'in_progress', 'cancelled'))) emit(frame)
      await step()
      for (const frame of todo('todo-3', todos('completed', 'completed', 'completed', 'cancelled'))) emit(frame)
      await new Promise((resolve) => opts.signal?.addEventListener('abort', resolve))
      return { status: 'cancelled', messages: [], final_response: '', error: null, failed: false, partial: false, compression_exhausted: false, tool_limit_reached: false, max_iterations_summary_request: '', usage: {}, context: {}, model: 'test-model', provider: 'test', compressed: false, agent_session_id: 'x', token_sent: false, pending_steer: '', live_tool_calls: [] } as unknown as SidecarResult<'chat.start'>
    })
    // Two running subagents of one delegation and one running process; a finished process and lost work never count.
    let subagents = 2
    sidecar.respond('process.background_list', ({ session_ids: [listed = ''] }) => ({
      delegations: [{ delegation_id: 'unit-1', origin_ui_session_id: listed, state: subagents ? 'running' : 'completed', dispatched_at: clock, completed_at: subagents ? null : clock, updated_at: clock, goals: ['One', 'Two'], child_statuses: subagents ? [] : ['completed', 'completed'], has_result: !subagents, live_status: subagents ? 'running' : null }],
      processes: [
        { process_id: 'proc_live', session_key: listed, command: 'serve', started_at: clock, exited: false, exited_at: null, exit_code: null, completion_reason: '', watched: false },
        { process_id: 'proc_done', session_key: listed, command: 'build', started_at: clock, exited: true, exited_at: clock, exit_code: 0, completion_reason: 'exited', watched: false },
      ],
    }))
    const server = await bootTestServer({ sidecar, now: () => clock })
    const relay = fakeRelay()
    server.deps.fetch = relay.fetch
    server.deps.registry.toolWakeMs = 0
    let streamId = ''
    try {
      await post(server, '/api/talaria/relay/pair', { relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'synthetic' })
      const sid = String(((await json(await post(server, '/api/session/new', { title: 'Plan run' }))).session as Json).session_id)
      const row = async () => (await server.deps.relay.current()!.buildStates('default')).find((state) => state.sessionId === sid)
      const published = () => (relay.snapshots().at(-1)?.body.states as Json[] | undefined)?.find((state) => state.sessionId === sid)
      const response = await post(server, '/api/chat/start', { session_id: sid, message: 'Plan the work' })
      expect(response.status, await response.clone().text()).toBe(200)
      streamId = String((await json(response)).stream_id)
      // Cancelled items leave the plan; the publisher sends what the rows show.
      await waitForRelay(async () => { expect(await row()).toMatchObject({ phase: 'running', planCompleted: 1, planTotal: 3, workerCount: 3 }) })
      await waitForRelay(() => { expect(published()).toMatchObject({ planCompleted: 1, planTotal: 3, workerCount: 3 }) })
      // The in-app background read reports the same worker count.
      expect(await json(await server.get(`/api/background/tasks?session_id=${sid}`))).toMatchObject({ worker_count: 3 })
      await waitForRelay(() => { expect(steps).toHaveLength(1) })
      steps[0]!()
      await waitForRelay(async () => { expect(await row()).toMatchObject({ planCompleted: 2, planTotal: 3 }) })
      subagents = 0
      expect(await row()).toMatchObject({ workerCount: 1 })
      await waitForRelay(() => { expect(steps).toHaveLength(2) })
      steps[1]!()
      // Every open item done: nothing is left to track, so the plan clears.
      await waitForRelay(async () => { expect(await row()).toMatchObject({ planCompleted: 0, planTotal: 0, workerCount: 1 }) })
      await server.get(`/api/chat/cancel?stream_id=${streamId}`)
      await server.deps.turns.finished(streamId)
      streamId = ''
      // The finished run keeps no plan; the process still runs.
      expect(await row()).toMatchObject({ phase: 'cancelled', planCompleted: 0, planTotal: 0, workerCount: 1 })
      // A replacement run starts without the old run's plan until it writes its own.
      server.deps.registry.activeRuns.set('old-run', { stream_id: 'old-run', session_id: sid, started_at: clock, phase: 'running', workspace: server.state, model: null, provider: null, ephemeral: false })
      server.deps.registry.notePlan('old-run', { completed: 1, total: 4 })
      expect(await row()).toMatchObject({ streamId: 'old-run', planCompleted: 1, planTotal: 4 })
      clock += 1
      server.deps.registry.activeRuns.set('new-run', { stream_id: 'new-run', session_id: sid, started_at: clock, phase: 'running', workspace: server.state, model: null, provider: null, ephemeral: false })
      expect(await row()).toMatchObject({ streamId: 'new-run', planCompleted: 0, planTotal: 0 })
      server.deps.registry.activeRuns.delete('old-run')
      server.deps.registry.activeRuns.delete('new-run')
    } finally {
      ended = true
      for (const release of steps) release()
      if (streamId) { await server.get(`/api/chat/cancel?stream_id=${streamId}`); await server.deps.turns.finished(streamId) }
      server.deps.relay.stop()
      await server.close()
    }
  })

  it('wakes the publisher only when a run\'s plan changes, and never for another stream', () => {
    vi.useFakeTimers()
    try {
      const registry = new StreamRegistry()
      registry.toolWakeMs = 0
      const wake = vi.fn()
      registry.onToolActivity = wake
      registry.activeRuns.set('run', { stream_id: 'run', session_id: 'sid', started_at: 1, phase: 'running', workspace: '/tmp', model: null, provider: null, ephemeral: false })
      registry.notePlan('run', { completed: 1, total: 3 })
      vi.runAllTimers()
      registry.notePlan('run', { completed: 1, total: 3 })
      registry.notePlan('unknown-run', { completed: 2, total: 3 })
      vi.runAllTimers()
      expect(wake).toHaveBeenCalledTimes(1)
      registry.notePlan('run', { completed: 2, total: 3 })
      vi.runAllTimers()
      expect(wake).toHaveBeenCalledTimes(2)
      expect(registry.activeRuns.get('run')?.plan).toEqual({ completed: 2, total: 3 })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('session-started events under person isolation (TAL-48)', () => {
  it('never announces a person\'s Agent-owned chat to the shared profile scope', async () => {
    const s = await bootTestServer({ sidecar: new FakeSidecar(), env: { TALARIA_WEB_PERSON_ISOLATION: '1' } })
    const relay = fakeRelay()
    s.deps.fetch = relay.fetch
    // Drive the real publisher explicitly; its background loop is covered by the running-server test above.
    const start = vi.spyOn(RelayPublisher.prototype, 'start').mockResolvedValue()
    try {
      await s.deps.relay.pair({ relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: 'x' }, 'default', true)
      const publisher = s.deps.relay.current()!
      await publisher.publishStarted()
      // Alice's private Web chat delegates the subagent below.
      const webChat = await s.deps.sessionStore.newSession({ profile: 'default' })
      webChat.session_id = 'alicewebchat01'
      webChat.owner_person_id = 'oidc:alice'
      await s.deps.sessionStore.save(webChat)
      // Alice starts this diagnostic chat through Web, which records its person before it has any messages.
      expect(await s.deps.sessionStore.recordForeignOwner('diagnostic_alice_01', 'oidc:alice')).toBe(true)
      const db = openStateDb(join(s.state, 'state.db'))
      db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, model TEXT, started_at REAL NOT NULL, message_count INTEGER DEFAULT 0, title TEXT, parent_session_id TEXT, ended_at REAL, end_reason TEXT);
        CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL)`)
      const startedAt = Date.now() / 1000
      for (const [id, source, parent] of [['diagnostic_alice_01', 'cli', null], ['cli_unowned_0001', 'cli', null], ['subagent_alice_01', 'subagent', 'alicewebchat01']] as const) {
        db.prepare('INSERT INTO sessions (id, source, started_at, message_count, title, parent_session_id) VALUES (?, ?, ?, ?, ?, ?)').run(id, source, startedAt, 1, id, parent)
        db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(id, 'user', 'hi', startedAt)
      }
      db.close()
      const started = (): string[] => relay.calls.filter((c) => c.url.endsWith('/started')).map((c) => String(c.body.sessionId))
      await publisher.publishStarted()
      expect(started()).toContain('cli_unowned_0001')
      expect(started()).not.toContain('diagnostic_alice_01')
      expect(started()).not.toContain('subagent_alice_01')
    } finally {
      start.mockRestore()
      s.deps.relay.stop()
      await s.close()
    }
  })
})

it('publishes the authenticated people and unowned chats to separate Relay scopes', async () => {
  const issuer = 'https://identity.invalid'
  const server = await bootTestServer({
    env: {
      TALARIA_WEB_PERSON_ISOLATION: '1', TALARIA_WEB_OIDC_ISSUER: issuer, TALARIA_WEB_OIDC_CLIENT_ID: 'synthetic-client',
      TALARIA_WEB_OIDC_ALLOW_CLAIM: 'email_verified', TALARIA_WEB_OIDC_ALLOW_VALUES: 'true',
      TALARIA_WEB_OIDC_OWNER_CLAIM: 'groups', TALARIA_WEB_OIDC_OWNER_VALUES: 'admins',
    },
    deps: (deps) => { deps.oidc.sessionBindingIsCurrent = () => Promise.resolve(true) },
  })
  const relay = fakeRelay()
  server.deps.fetch = relay.fetch
  const start = vi.spyOn(RelayPublisher.prototype, 'start').mockResolvedValue()
  const signIn = (subject: string, owner: boolean) => {
    const cookie = server.deps.auth.createSession({ authType: 'oidc', username: subject, oidcBinding: { issuer, subject, owner } })
    const headers = { cookie: `${server.deps.auth.cookieName()}=${cookie}`, origin: server.base, 'X-Hermes-CSRF-Token': server.deps.auth.csrfTokenForSession(cookie)!, 'content-type': 'application/json' }
    return (path: string, body: unknown) => server.get(path, { method: 'POST', headers, body: JSON.stringify(body) })
  }
  try {
    const alice = signIn('alice', true)
    const bob = signIn('bob', false)
    for (const [client, invitation] of [[alice, 'apple-phone-one'], [bob, 'apple-phone-two']] as const) {
      expect((await client('/api/talaria/relay/pair', {
        relay_url: RELAY, publisher_id: 'https://pub.example', publisher_invitation: invitation,
        ...(client === bob ? { person_id: 'client-supplied-value' } : {}),
      })).status).toBe(200)
    }
    const chat = async (client: ReturnType<typeof signIn>, title: string) => {
      const response = await client('/api/session/new', { title })
      expect(response.status).toBe(200)
      return String(((await json(response)).session as Json).session_id)
    }
    const unowned = await server.deps.sessionStore.newSession({ profile: 'default' })
    const ids = [await chat(alice, 'Alice chat'), await chat(bob, 'Bob chat'), unowned.session_id]
    for (const [index, sid] of ids.entries()) {
      const session = sid === unowned.session_id ? unowned : await server.deps.sessionStore.get(sid)
      session.messages = [{ role: 'user', content: 'hello' }]
      await server.deps.sessionStore.save(session)
      const streamId = `isolated-stream-${index}`
      server.deps.registry.registerActiveRun({
        stream_id: streamId, session_id: sid, started_at: 1, phase: 'running', workspace: server.state,
        model: null, provider: null, ephemeral: false,
      })
    }
    const publisher = server.deps.relay.current()!
    const before = relay.snapshots().length
    await publisher.publishSnapshot()
    const redemptions = relay.calls.filter((call) => /\/redeem(?:-device)?$/.test(call.url))
    const [first, second] = redemptions
    const scopes = [first?.body.profileId, second?.body.profileId, first?.body.ownerProfileId]
    const snapshotScope = (call: Captured) => decodeURIComponent(new URL(call.url).pathname.split('/').at(-2)!)
    expect(new Map(relay.snapshots().slice(before).map((call) => [snapshotScope(call), (call.body.states as Json[]).map((row) => row.sessionId)])))
      .toEqual(new Map(ids.map((id, index) => [scopes[index], [id]])))
    await publisher.publishStarted()
    const scopesBySession = new Map(relay.calls.filter((call) => call.url.endsWith('/started')).map((call) => [call.body.sessionId, call.body.profileId]))
    expect(ids.map((id) => scopesBySession.get(id))).toEqual(scopes)
    expect(new Set(scopesBySession.values()).size).toBe(3)
  } finally {
    start.mockRestore()
    server.deps.relay.stop()
    await server.close()
  }
})
