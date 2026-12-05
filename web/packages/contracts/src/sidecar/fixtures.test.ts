import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SIDECAR_METHODS, type SidecarMethodName } from './methods.js'
import { GATEWAY_METHODS } from './namespaces.js'
import { SIDECAR_SERVER_METHODS } from './server.js'
import { SIDECAR_RPC_VERSION } from './version.js'

const fixtureDir = resolve(import.meta.dirname, '../../fixtures/sidecar')
interface Recorded { params: unknown; result: unknown; stream?: { event: string; data: unknown }[] }
const recorded: [SidecarMethodName, Recorded][] = []
for (const file of readdirSync(fixtureDir).filter((name) => name.endsWith('.json'))) {
  const byMethod = JSON.parse(readFileSync(resolve(fixtureDir, file), 'utf8')) as Record<string, Recorded[]>
  for (const [method, entries] of Object.entries(byMethod)) for (const entry of entries) recorded.push([method as SidecarMethodName, entry])
}

describe('sidecar method fixtures (recorded from the pinned Agent)', () => {
  it('keeps context-window credentials out of the server-to-sidecar params', () => {
    const params = { profile_home: '/synthetic', model: 'synthetic-model', base_url: 'https://fallback.invalid/v1' }
    expect(SIDECAR_METHODS['models.context_length'].params.parse({ ...params, api_key: 'sk-synthetic' })).toEqual(params)
  })

  it.each(recorded)('%s parses with its method schemas', (method, fixture) => {
    const methods = { ...SIDECAR_METHODS, ...SIDECAR_SERVER_METHODS }
    expect(methods).toHaveProperty(method)
    const definition = methods[method as keyof typeof methods] as { params: { parse: (v: unknown) => unknown }; result: { parse: (v: unknown) => unknown }; stream?: { parse: (v: unknown) => unknown } }
    expect(definition.params.parse(fixture.params)).toBeTruthy()
    expect(definition.result.parse(fixture.result)).toBeTruthy()
    for (const frame of fixture.stream ?? []) {
      expect(definition.stream, `${method} streamed frames but declares no stream schema`).toBeDefined()
      expect(definition.stream!.parse(frame)).toBeTruthy()
    }
  })

  it('records every method that is not credential, network, or process bound', () => {
    const seen = new Set(recorded.map(([method]) => method))
    const unexercised = new Set(['rpc.cancel', 'rpc.methods', 'runtime.shutdown', 'goals.restore', 'commands.exec', 'providers.resolve_runtime', 'oauth.start', 'oauth.poll', 'oauth.cancel', 'oauth.submit_redirect', 'plugins.oauth_logout', 'aux.complete', 'skills.replay_case', 'stt.transcribe', 'stt.stream', 'stt.stream_audio', 'tts.dialogue_stream', 'tts.dialogue_push', 'display.view', 'display.lease.acquire', 'display.lease.release', 'gateway.control', 'gateway.restart', 'backup.create', 'backup.restore_available', 'backup.restore', 'mcp.reload', 'cron.run', 'worktree.create', 'worktree.retain', 'chat.start', 'chat.interrupt', 'chat.steer', 'chat.steer_withdraw', 'chat.steer_now', 'chat.evict_agent', 'chat.commit_memory', 'chat.refine', 'chat.compress', 'chat.compress_finalize', 'approval.respond', 'approval.pending', 'approval.set_yolo', 'clarify.respond', 'config.set'])
    const missing = [...Object.keys(SIDECAR_METHODS), ...Object.keys(SIDECAR_SERVER_METHODS)].filter((m) => !seen.has(m as SidecarMethodName) && !unexercised.has(m))
    expect(missing).toEqual([])
  })

  it('declares every gateway.session watch frame the sidecar emits (TAL-1271)', () => {
    const stream = GATEWAY_METHODS['gateway.session'].stream
    expect(stream.parse({ event: 'clarify_batch', data: { request_id: 'srq-1', questions: [{ qid: 'q0', question: 'Pick a color', choices: ['green'], multi_select: false }] } }).event).toBe('clarify_batch')
    const initial = { state: 'attached', reason: null, snapshot: null, receipt: null, replaying: true }
    expect(stream.parse({ event: 'snapshot', data: initial }).data).toEqual(initial)
    expect(stream.parse({ event: 'replay_complete', data: {} }).event).toBe('replay_complete')
    expect(stream.parse({ event: 'restarting', data: { restarting: true } }).event).toBe('restarting')
    expect(stream.safeParse({ event: 'clarify_batch', data: { request_id: 'srq-1', questions: [] } }).success).toBe(false)
  })
  it('pins the RPC version the Python package declares', () => {
    const init = readFileSync(resolve(import.meta.dirname, '../../../../sidecar/talaria_sidecar/__init__.py'), 'utf8')
    expect(init).toMatch(new RegExp(`^SIDECAR_RPC_VERSION = ${SIDECAR_RPC_VERSION}$`, 'm'))
  })
})
