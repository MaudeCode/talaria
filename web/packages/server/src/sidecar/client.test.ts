import { StartupTiming } from '../startup-timing.js'
import type { ChildProcess } from 'node:child_process'
import { delimiter } from 'node:path'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { EventEmitter, getEventListeners } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SidecarClient, SidecarError, sidecarSpawnEnv } from './client.js'
import { redactText } from '../redact.js'
import { launchSidecar } from './discover.js'
import { FakeSidecar } from './fake.js'
import { tempDir } from '../test/temp-dir.js'

/** `spawnBoundary.next` replaces the next spawned child with an in-process fake; every other test spawns for real. */
const spawnBoundary = vi.hoisted(() => ({ next: null as (() => ChildProcess) | null }))
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const spawn = (...args: unknown[]) => {
    const fake = spawnBoundary.next
    spawnBoundary.next = null
    return fake ? fake() : (actual.spawn as (...a: unknown[]) => ChildProcess)(...args)
  }
  return { ...actual, spawn }
})

const agentDir = process.env.TALARIA_WEB_AGENT_DIR ?? resolve(homedir(), '.hermes/hermes-agent')
const python = process.env.TALARIA_WEB_PYTHON ?? resolve(agentDir, 'venv/bin/python')
const sidecarDir = resolve(import.meta.dirname, '../../../../sidecar')
const agentAvailable = existsSync(resolve(agentDir, 'run_agent.py')) && existsSync(python)

const handshake = (JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../contracts/fixtures/sidecar/runtime.json'), 'utf8')) as Record<string, { result: Record<string, unknown> }[]>)['runtime.handshake']![0]!.result

/**
 * An in-process child that answers the handshake with the fixture plus `overrides`; no process starts. It exits 0 when
 * its stdin ends, unless `drainsForever`, and records each signal it is killed with.
 */
const fakeChild = (overrides: Record<string, unknown>, { drainsForever = false } = {}) => {
  const signals: unknown[] = []
  const child = Object.assign(new EventEmitter(), { signals, stdout: new PassThrough(), stderr: new PassThrough(), kill: (signal: unknown) => { signals.push(signal); child.emit('exit', null, signal); return true } })
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      const req = JSON.parse(String(chunk)) as { id: number; method: string }
      if (req.method === 'runtime.handshake') child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { ...handshake, ...overrides } }) + '\n')
      callback()
    },
    final(callback) { callback(); if (!drainsForever) { child.stdout.end(); child.emit('exit', 0, null) } },
  })
  return Object.assign(child, { stdin }) as unknown as ChildProcess & { signals: unknown[] }
}

describe('SidecarClient graceful recycle (TAL-3134)', () => {
  let client: SidecarClient | null = null
  afterEach(async () => { vi.useRealTimers(); spawnBoundary.next = null; await client?.close(); client = null })

  /** A ready client whose crash backoff is a minute, so only a graceful recycle's immediate restart spawns at once. */
  const readyClient = async (first: ChildProcess) => {
    const spawned: ChildProcess[] = []
    spawnBoundary.next = () => { spawned.push(first); return first }
    client = new SidecarClient({ python: 'fake-python', agentDir: '', sidecarDir: '', hermesHome: '', log: () => undefined, backoffMs: [60_000] })
    await client.start()
    const next = fakeChild({})
    spawnBoundary.next = () => { spawned.push(next); return next }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    return { spawned, next }
  }

  it('ends stdin so the sidecar drains and exits, then starts its replacement without the crash backoff', async () => {
    const first = fakeChild({})
    const { spawned, next } = await readyClient(first)
    client!.recycle('synthetic plugin change', { graceful: true })
    expect(first.stdin!.writableEnded).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(spawned).toEqual([first, next])
    expect(first.signals).toEqual([])
    vi.useRealTimers()
    await vi.waitFor(() => { expect(client?.status).toBe('ready') })
  })

  it('kills a sidecar that is still draining after the grace period, then starts its replacement at once', async () => {
    const first = fakeChild({}, { drainsForever: true })
    const { spawned, next } = await readyClient(first)
    client!.recycle('synthetic plugin change', { graceful: true })
    await vi.advanceTimersByTimeAsync(4_999)
    expect(first.signals).toEqual([])
    expect(spawned).toEqual([first])
    await vi.advanceTimersByTimeAsync(1)
    expect(first.signals).toEqual(['SIGKILL'])
    // The fake clock runs a 0 ms timer created inside a firing timer 1 ms later; the crash backoff is a minute.
    await vi.advanceTimersByTimeAsync(1)
    expect(spawned).toEqual([first, next])
  })

  it('a plain recycle still kills at once and restarts on the crash backoff', async () => {
    const first = fakeChild({})
    const { spawned } = await readyClient(first)
    client!.recycle('synthetic environment change')
    expect(first.signals).toEqual(['SIGKILL'])
    await vi.advanceTimersByTimeAsync(59_999)
    expect(spawned).toEqual([first])
  })
})

describe('SidecarClient handshake recovery', () => {
  let client: SidecarClient | null = null
  afterEach(async () => { await client?.close(); client = null })

  it('kills and restarts a child whose handshake hangs instead of parking it as incompatible', async () => {
    const dir = tempDir('talaria-sidecar-hs-')
    const marker = resolve(dir, 'answer')
    const fixture = resolve(import.meta.dirname, '../../../contracts/fixtures/sidecar/runtime.json')
    // Answers the handshake only once the marker exists; before that it swallows every request.
    const script = `const fs=require('fs');const [marker,fixture]=process.argv.slice(1);require('readline').createInterface({input:process.stdin}).on('line',(line)=>{const req=JSON.parse(line);if(req.method==='runtime.handshake'&&fs.existsSync(marker)){const result=JSON.parse(fs.readFileSync(fixture,'utf8'))['runtime.handshake'][0].result;process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result})+'\\n')}})`
    client = new SidecarClient({ python: process.execPath, command: [process.execPath, '-e', script, marker, fixture], agentDir: '', sidecarDir: dir, hermesHome: dir, log: () => undefined, backoffMs: [50], handshakeTimeoutMs: 200 })
    await expect(client.start()).rejects.toMatchObject({ condition: 'sidecar_timeout' })
    expect(client.status).toBe('restarting')
    await expect(client.call('rpc.methods', {})).rejects.toMatchObject({ condition: 'sidecar_unavailable' })
    writeFileSync(marker, '')
    // The restart backoff and handshake timeout are real timers.
    await vi.waitFor(() => { expect(client?.status).toBe('ready') }, { timeout: 15_000 })
  })
})

describe('SidecarClient version mismatch', () => {
  let client: SidecarClient | null = null
  afterEach(async () => { await client?.close(); client = null })

  it('a decoded RPC version mismatch parks the client as incompatible instead of restarting forever', async () => {
    const dir = tempDir('talaria-sidecar-ver-')
    // Answers every handshake with the mismatch error the real sidecar sends, then exits 3 like it does.
    const script = `require('readline').createInterface({input:process.stdin}).on('line',(line)=>{const req=JSON.parse(line);if(req.method==='runtime.handshake'){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,error:{code:-32000,message:'sidecar RPC version mismatch',data:{condition:'sidecar_rpc_version_mismatch'}}})+'\\n',()=>process.exit(3))}})`
    const logs: string[] = []
    client = new SidecarClient({ python: process.execPath, command: [process.execPath, '-e', script], agentDir: '', sidecarDir: dir, hermesHome: dir, log: (l) => logs.push(l), backoffMs: [20], handshakeTimeoutMs: 2_000 })
    await expect(client.start()).rejects.toMatchObject({ condition: 'sidecar_rpc_version_mismatch' })
    expect(client.status).toBe('incompatible')
    // The exit handler decides on a restart in the same turn it logs the exit, so the status after it is the decision.
    await vi.waitFor(() => { expect(logs.filter((l) => l.includes('exited'))).toHaveLength(1) }, { timeout: 15_000 })
    expect(client.status).toBe('incompatible')
    expect(logs.filter((l) => l.includes('restarting'))).toEqual([])
    expect(logs.filter((l) => l.includes('exited')).length).toBeLessThanOrEqual(1)
  })

  it('refuses a successful handshake that advertises the wrong RPC version', async () => {
    const dir = tempDir('talaria-sidecar-wrong-version-')
    const fixture = resolve(import.meta.dirname, '../../../contracts/fixtures/sidecar/runtime.json')
    const script = `const fs=require('fs');const value=JSON.parse(fs.readFileSync(process.argv[1],'utf8'))['runtime.handshake'][0].result;require('readline').createInterface({input:process.stdin}).on('line',line=>{const req=JSON.parse(line);if(req.method==='runtime.handshake')process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result:{...value,rpc_version:value.rpc_version+1}})+'\\n')})`
    client = new SidecarClient({ python: process.execPath, command: [process.execPath, '-e', script, fixture], agentDir: '', sidecarDir: dir, hermesHome: dir, log: () => undefined })
    await expect(client.start()).rejects.toMatchObject({ condition: 'sidecar_rpc_version_mismatch' })
    expect(client.status).toBe('incompatible')
    await expect(client.call('config.get', { profile_home: dir, config_path: resolve(dir, 'config.yaml') })).rejects.toMatchObject({ condition: 'agent_incompatible' })
  })

  it('refuses config reads during startup when the live protocol version does not match', async () => {
    const fixture = resolve(import.meta.dirname, '../../../contracts/fixtures/sidecar/runtime.json')
    const logs: string[] = []
    const script = `const fs=require('fs');const value=JSON.parse(fs.readFileSync(process.argv[1],'utf8'))['runtime.handshake'][0].result;require('readline').createInterface({input:process.stdin}).on('line',line=>{const req=JSON.parse(line);process.stderr.write('seen '+req.method+'\\n');if(req.method==='runtime.status')process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result:{...value,rpc_version:value.rpc_version+1}})+'\\n')})`
    client = new SidecarClient({ python: process.execPath, command: [process.execPath, '-e', script, fixture], agentDir: '', sidecarDir, hermesHome: '', log: (line) => logs.push(line) })
    const starting = client.start().catch(() => undefined)
    await expect(client.call('config.get', { profile_home: '/synthetic', config_path: '/synthetic/config.yaml' })).rejects.toMatchObject({ condition: 'sidecar_rpc_version_mismatch' })
    expect(client.status).toBe('starting')
    expect(logs.filter((line) => line.includes('seen config.get'))).toEqual([])
    await client.close()
    await starting
  })

  it('recovers config access when an import-failed sidecar exits', async () => {
    const dir = tempDir('talaria-sidecar-config-restart-')
    const fixture = resolve(import.meta.dirname, '../../../contracts/fixtures/sidecar/runtime.json')
    const starts = resolve(dir, 'starts')
    const script = `const fs=require('fs');const [fixture,starts]=process.argv.slice(1);const value=JSON.parse(fs.readFileSync(fixture,'utf8'))['runtime.handshake'][0].result;fs.appendFileSync(starts,'x');require('readline').createInterface({input:process.stdin}).on('line',line=>{const req=JSON.parse(line);if(req.method==='runtime.handshake')process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result:{...value,compatible:false,import_error:'synthetic Agent import failure'}})+'\\n');if(req.method==='config.get')process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result:{path:req.params.config_path,exists:false,config:{}}})+'\\n',()=>process.exit(1))})`
    client = new SidecarClient({ python: process.execPath, command: [process.execPath, '-e', script, fixture, starts], agentDir: '', sidecarDir: dir, hermesHome: dir, log: () => undefined, backoffMs: [20] })
    await client.start()
    const config_path = resolve(dir, 'config.yaml')
    expect((await client.call('config.get', { profile_home: dir, config_path })).config).toEqual({})
    // The restart backoff is a real timer.
    await vi.waitFor(() => { expect(readFileSync(starts, 'utf8')).toBe('xx'); expect(client?.status).toBe('incompatible') }, { timeout: 15_000 })
    expect((await client.call('config.get', { profile_home: dir, config_path })).config).toEqual({})
  })

  it('a delayed runtime status cannot replace a newer readiness verdict', async () => {
    const dir = tempDir('talaria-sidecar-status-')
    const fixture = resolve(import.meta.dirname, '../../../contracts/fixtures/sidecar/runtime.json')
    const script = `const fs=require('fs');const value=JSON.parse(fs.readFileSync(process.argv[1],'utf8'))['runtime.handshake'][0].result;let count=0;require('readline').createInterface({input:process.stdin}).on('line',line=>{const req=JSON.parse(line);const send=result=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result})+'\\n');if(req.method==='runtime.handshake')send(value);if(req.method==='runtime.status'){if(++count===1)setTimeout(()=>send(value),80);else send({...value,stale:true,agent_source_changed:true})}})`
    client = new SidecarClient({ python: process.execPath, command: [process.execPath, '-e', script, fixture], agentDir: '', sidecarDir: dir, hermesHome: dir, log: () => undefined })
    await client.start()
    const earlier = client.call('runtime.status', {})
    await client.call('runtime.status', {})
    expect(client.status).toBe('incompatible')
    await earlier
    expect(client.status).toBe('incompatible')
    expect(client.describe?.stale).toBe(true)
  })

  it('notifies validated reconnects once and releases its handshake subscription', async () => {
    const dir = tempDir('talaria-sidecar-handshake-listener-')
    const fixture = resolve(import.meta.dirname, '../../../contracts/fixtures/sidecar/runtime.json')
    const starts = resolve(dir, 'starts')
    const script = `const fs=require('fs');const [fixture,starts]=process.argv.slice(1);fs.appendFileSync(starts,'x');const value=JSON.parse(fs.readFileSync(fixture,'utf8'))['runtime.handshake'][0].result;require('readline').createInterface({input:process.stdin}).on('line',line=>{const req=JSON.parse(line);if(req.method==='runtime.handshake')process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result:value})+'\\n')})`
    client = new SidecarClient({ python: process.execPath, command: [process.execPath, '-e', script, fixture, starts], agentDir: '', sidecarDir: dir, hermesHome: dir, log: () => undefined, backoffMs: [10] })
    const listener = vi.fn()
    const unsubscribe = client.onHandshake(listener)
    await client.start()
    expect(listener).toHaveBeenCalledTimes(1)
    client.recycle('synthetic reconnect')
    await vi.waitFor(() => { expect(listener).toHaveBeenCalledTimes(2) })
    unsubscribe()
    client.recycle('synthetic reconnect after unsubscribe')
    await vi.waitFor(() => { expect(readFileSync(starts, 'utf8')).toBe('xxx'); expect(client?.status).toBe('ready') })
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('runs every ready gate after a compatible handshake and before readiness, and a failing gate does not block it', async () => {
    const dir = tempDir('talaria-sidecar-ready-gate-')
    const fixture = resolve(import.meta.dirname, '../../../contracts/fixtures/sidecar/runtime.json')
    const script = `const fs=require('fs');const value=JSON.parse(fs.readFileSync(process.argv[1],'utf8'))['runtime.handshake'][0].result;require('readline').createInterface({input:process.stdin}).on('line',line=>{const req=JSON.parse(line);const send=result=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result})+'\\n');if(req.method==='runtime.handshake')send(value);if(req.method==='worktree.retain')send({results:Object.fromEntries(req.params.paths.map(p=>[p,'retained']))})})`
    client = new SidecarClient({ python: process.execPath, command: [process.execPath, '-e', script, fixture], agentDir: '', sidecarDir: dir, hermesHome: dir, log: () => undefined, backoffMs: [10] })
    const seen: string[] = []
    await client.addReadyGate(() => Promise.reject(new Error('synthetic gate failure')))
    await client.addReadyGate(async (call) => { seen.push(`${client!.status} ${JSON.stringify((await call('worktree.retain', { paths: ['/wt'] })).results)}`) })
    await client.start()
    expect(seen).toEqual(['starting {"/wt":"retained"}'])
    expect(client.status).toBe('ready')
    client.recycle('synthetic restart')
    await vi.waitFor(() => { expect(seen).toHaveLength(2); expect(client?.status).toBe('ready') })
    expect(seen[1]).toBe('starting {"/wt":"retained"}')
    await client.addReadyGate(async (call) => { seen.push(`${client!.status} ${JSON.stringify((await call('worktree.retain', { paths: [] })).results)}`) })
    expect(seen[2]).toBe('ready {}')
  })

  it('runs the ready gates before a runtime recovered in place turns ready through runtime.status', async () => {
    const dir = tempDir('talaria-sidecar-ready-gate-recovery-')
    const fixture = resolve(import.meta.dirname, '../../../contracts/fixtures/sidecar/runtime.json')
    const script = `const fs=require('fs');const value=JSON.parse(fs.readFileSync(process.argv[1],'utf8'))['runtime.handshake'][0].result;require('readline').createInterface({input:process.stdin}).on('line',line=>{const req=JSON.parse(line);const send=result=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result})+'\\n');if(req.method==='runtime.handshake')send({...value,stale:true,agent_source_changed:true});if(req.method==='runtime.status')send(value);if(req.method==='worktree.retain')send({results:{}})})`
    client = new SidecarClient({ python: process.execPath, command: [process.execPath, '-e', script, fixture], agentDir: '', sidecarDir: dir, hermesHome: dir, log: () => undefined })
    const seen: string[] = []
    await client.start()
    await client.addReadyGate(async (call) => { await call('worktree.retain', { paths: [] }); seen.push(client!.status) })
    expect(client.status).toBe('incompatible')
    expect(seen).toEqual([])
    await client.call('runtime.status', {})
    expect(seen).toEqual(['incompatible'])
    expect(client.status).toBe('ready')
    await client.call('runtime.status', {})
    expect(seen).toHaveLength(1)
  })

  it('a closed client cannot publish a late handshake or notify recovery', async () => {
    const dir = tempDir('talaria-sidecar-closed-handshake-')
    const fixture = resolve(import.meta.dirname, '../../../contracts/fixtures/sidecar/runtime.json')
    const script = `const fs=require('fs');const value=JSON.parse(fs.readFileSync(process.argv[1],'utf8'))['runtime.handshake'][0].result;require('readline').createInterface({input:process.stdin}).on('line',line=>{const req=JSON.parse(line);if(req.method==='runtime.handshake')setTimeout(()=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result:value})+'\\n'),80)})`
    client = new SidecarClient({ python: process.execPath, command: [process.execPath, '-e', script, fixture], agentDir: '', sidecarDir: dir, hermesHome: dir, log: () => undefined })
    const listener = vi.fn()
    client.onHandshake(listener)
    const pending = expect(client.start()).rejects.toMatchObject({ condition: 'sidecar_unavailable' })
    await client.close()
    await pending
    expect(client.status).toBe('stopped')
    expect(client.describe).toBeNull()
    expect(listener).not.toHaveBeenCalled()
  })

  it('a spawn failure schedules the same backoff restart as a crash instead of parking the client', async () => {
    const dir = tempDir('talaria-sidecar-spawn-')
    const logs: string[] = []
    client = new SidecarClient({ python: resolve(dir, 'missing-interpreter'), agentDir: '', sidecarDir: dir, hermesHome: dir, log: (l) => logs.push(l), backoffMs: [20], handshakeTimeoutMs: 2_000 })
    await expect(client.start()).rejects.toMatchObject({ condition: 'sidecar_unavailable' })
    expect(client.status).toBe('restarting')
    // Each attempt fails the same way and re-arms the real backoff timer; exactly one restart is scheduled per failure.
    await vi.waitFor(() => {
      expect(logs.filter((l) => l.includes('spawn error')).length).toBeGreaterThanOrEqual(2)
      expect(client?.status).toBe('restarting')
    }, { timeout: 15_000 })
  })
})

describe('sidecarSpawnEnv', () => {
  it('forwards the configured environment to the sidecar while keeping its identity keys', () => {
    const env = sidecarSpawnEnv({ env: { HERMES_API_KEY: 'k', HTTPS_PROXY: 'http://proxy:3128', PYTHONPATH: '/extra', HERMES_HOME: '/spoofed' }, hermesHome: '/home/u/.hermes', agentDir: '/agent', sidecarDir: '/web/sidecar' })
    expect(env).toMatchObject({ HERMES_API_KEY: 'k', HTTPS_PROXY: 'http://proxy:3128', HERMES_HOME: '/home/u/.hermes', TALARIA_SIDECAR_AGENT_DIR: '/agent', PYTHONPATH: `/web/sidecar${delimiter}/extra`, PYTHONUNBUFFERED: '1' })
    // A getter is read at spawn time, so a runtime `.env` edit reaches a restarted child instead of the launch snapshot.
    const live: Record<string, string> = { OPENAI_API_KEY: 'sk-old' }
    const opts = { env: () => ({ ...live }), hermesHome: '/h', agentDir: '/a', sidecarDir: '/s' }
    expect(sidecarSpawnEnv(opts).OPENAI_API_KEY).toBe('sk-old')
    delete live.OPENAI_API_KEY
    expect(sidecarSpawnEnv(opts)).not.toHaveProperty('OPENAI_API_KEY')
  })

  it('binds the repair-intent directory before changing the sidecar working directory', () => {
    const base = { hermesHome: '/synthetic/hermes', agentDir: '/agent', sidecarDir: '/sidecar' }
    for (const [env, expected] of [
      [{ TALARIA_WEB_STATE_DIR: 'relative-web-state' }, resolve('relative-web-state')],
      [{ HOME: '/synthetic', TALARIA_WEB_STATE_DIR: '~/web-state' }, resolve('/synthetic/web-state')],
      [{}, resolve('/synthetic/hermes/webui')],
    ] as const) {
      expect(sidecarSpawnEnv({ ...base, env })).toMatchObject({ TALARIA_WEB_STATE_DIR: expected, TALARIA_SIDECAR_WEB_STATE_DIR: expected })
    }
  })

  it('keeps Web operator secrets out of the sidecar environment', () => {
    const env = sidecarSpawnEnv({
      env: {
        TALARIA_WEB_PASSWORD: 'synthetic-pw', TALARIA_WEB_OIDC_CLIENT_SECRET: 'synthetic-oidc', TALARIA_WEB_PASSKEY: 'synthetic-passkey',
        TALARIA_WEB_GATEWAY_API_KEY: 'synthetic-gateway', TALARIA_RELEASE_TOKEN: 'synthetic-release',
        TALARIA_WEB_AGENT_DIR: '/agent', TALARIA_WEB_PYTHON: '/venv/bin/python', TALARIA_SIDECAR_LOG_LEVEL: 'debug',
        OPENAI_API_KEY: 'sk-synthetic', HTTPS_PROXY: 'http://proxy:3128',
      },
      hermesHome: '/h', agentDir: '/a', sidecarDir: '/s',
    })
    for (const key of ['TALARIA_WEB_PASSWORD', 'TALARIA_WEB_OIDC_CLIENT_SECRET', 'TALARIA_WEB_PASSKEY', 'TALARIA_WEB_GATEWAY_API_KEY', 'TALARIA_RELEASE_TOKEN']) {
      expect(env).not.toHaveProperty(key)
    }
    expect(env).toMatchObject({ TALARIA_WEB_AGENT_DIR: '/agent', TALARIA_WEB_PYTHON: '/venv/bin/python', TALARIA_SIDECAR_LOG_LEVEL: 'debug', OPENAI_API_KEY: 'sk-synthetic', HTTPS_PROXY: 'http://proxy:3128' })
  })

  it('disables Agent lazy installs even when the configured environment enables them', () => {
    expect(sidecarSpawnEnv({ env: { HERMES_DISABLE_LAZY_INSTALLS: '0' }, hermesHome: '/h', agentDir: '/a', sidecarDir: '/s' }).HERMES_DISABLE_LAZY_INSTALLS).toBe('1')
  })

})

describe('FakeSidecar fidelity', () => {
  it('rejects a responder result that violates the contract', async () => {
    const fake = new FakeSidecar()
    fake.respond('runtime.ensure_current', () => ({ current: true, agent_revision: 42 as unknown as string }))
    await expect(fake.call('runtime.ensure_current', {})).rejects.toThrow()
  })

  it('fails closed when not ready', async () => {
    const fake = new FakeSidecar({ status: 'restarting' })
    await expect(fake.call('rpc.methods', {})).rejects.toMatchObject({ condition: 'sidecar_unavailable' })
  })

  it('streams frames to the caller in order', async () => {
    const fake = new FakeSidecar()
    fake.respond('runtime.status', (_params, emit) => {
      emit({ event: 'progress', data: { step: 1 } })
      emit({ event: 'progress', data: { step: 2 } })
      return fake.describe!
    })
    const seen: number[] = []
    await fake.call('runtime.status', {}, { onStream: (frame) => { seen.push(frame.seq) } })
    expect(seen).toEqual([1, 2])
  })
})

describe.skipIf(!agentAvailable)('SidecarClient against the pinned Agent', () => {
  let client: SidecarClient | null = null
  afterEach(async () => { await client?.close(); client = null })

  it('handshakes, lists methods, and fails closed on unknown methods', async () => {
    const hermesHome = tempDir('talaria-sidecar-')
    client = new SidecarClient({ python, agentDir, sidecarDir, hermesHome, log: () => undefined })
    const describe = await client.start()
    expect(describe.compatible).toBe(true)
    expect(client.status).toBe('ready')
    const methods = await client.call('rpc.methods', {})
    expect(methods.methods).toContain('runtime.handshake')
    await expect(client.call('runtime.env', { set: 'x' as unknown as Record<string, string> })).rejects.toThrow()
  })

  it('stops restarting after a version-mismatch exit', async () => {
    const hermesHome = tempDir('talaria-sidecar-')
    client = new SidecarClient({ python, agentDir, sidecarDir, hermesHome, log: () => undefined, backoffMs: [10] })
    await client.start()
    // A handshake for an RPC version the sidecar does not speak makes it exit 3, as a version mismatch at startup does.
    await expect(client.call('runtime.handshake', { rpc_version: 999_999 })).rejects.toMatchObject({ condition: 'sidecar_rpc_version_mismatch' })
    await expect.poll(() => client?.status, { timeout: 5_000 }).toBe('incompatible')
    await expect(client.call('rpc.methods', {})).rejects.toBeInstanceOf(SidecarError)
  })
})


describe('SidecarClient support warning against the verified Agent window (TAL-947)', () => {
  const UNSUPPORTED = '[sidecar] This Agent version is not officially supported by Talaria and may cause issues.'
  const PIN = 'a'.repeat(40)
  const WINDOW_REVISION = 'b'.repeat(40)
  let client: SidecarClient | null = null
  afterEach(async () => { spawnBoundary.next = null; await client?.close(); client = null })

  /** A test-owned web root whose `sidecar/agent_support.json` lists `releases`. */
  const webRoot = (releases: unknown[]) => {
    const root = tempDir('talaria-sidecar-window-')
    mkdirSync(resolve(root, 'sidecar'))
    writeFileSync(resolve(root, 'sidecar', 'agent_support.json'), JSON.stringify({ schemaVersion: 1, releases }))
    return root
  }
  const window = [
    { releaseTag: 'v0.21.4', version: '0.21.4', sourceRevision: PIN },
    { releaseTag: 'v0.21.5', version: '0.21.5', sourceRevision: WINDOW_REVISION },
  ]

  /** Launch through the runtime seam (`launchSidecar`) so the server's window reaches the client, and return the logged lines. */
  const startWith = async (root: string, overrides: Record<string, unknown>) => {
    const logs: string[] = []
    spawnBoundary.next = () => fakeChild({ pinned_revision: PIN, pinned_version: '0.21.4', ...overrides })
    client = launchSidecar({ env: { TALARIA_WEB_SIDECAR_COMMAND: '["fake-sidecar"]' }, hermesHome: root, webRoot: root, home: root, log: (l) => logs.push(l) })
    await client!.start()
    expect(client!.status).toBe('ready')
    return logs
  }

  it('the first handshake reporting an Agent import failure logs the launcher error', async () => {
    const root = webRoot(window)
    const agent = resolve(root, 'agent')
    mkdirSync(agent)
    writeFileSync(resolve(agent, 'run_agent.py'), '')
    const logs: string[] = []
    spawnBoundary.next = () => fakeChild({ compatible: false, import_error: "ModuleNotFoundError: No module named 'yaml'", python: '/agent/venv/bin/python' })
    client = launchSidecar({ env: { TALARIA_WEB_AGENT_DIR: agent, TALARIA_WEB_PYTHON: '/agent/venv/bin/python' }, hermesHome: root, webRoot: root, home: root, log: (l) => logs.push(l) })
    await client!.start()
    expect(client!.status).toBe('incompatible')
    expect(logs).toContain("[sidecar] Python environment at /agent/venv/bin/python cannot import Hermes Agent (ModuleNotFoundError: No module named 'yaml'). For an Agent installed by its package manager, unset TALARIA_WEB_PYTHON; otherwise set it to the Agent venv interpreter.")
  })

  it('a window revision other than the pin logs no warning', async () => {
    expect(await startWith(webRoot(window), { agent_revision: WINDOW_REVISION, agent_version: '0.21.5' })).not.toContain(UNSUPPORTED)
  })

  it('a revision outside the window logs the warning', async () => {
    expect(await startWith(webRoot(window), { agent_revision: 'c'.repeat(40), agent_version: '0.21.5' })).toContain(UNSUPPORTED)
  })

  it('no revision and a window version logs no warning', async () => {
    expect(await startWith(webRoot(window), { agent_revision: null, agent_version: '0.21.5' })).not.toContain(UNSUPPORTED)
  })

  it('an empty window logs the warning even for the pin', async () => {
    expect(await startWith(webRoot([]), { agent_revision: PIN, agent_version: '0.21.4' })).toContain(UNSUPPORTED)
  })
})

/** The real client over an in-process child boundary: every request line is recorded, and `writeError` fails the next write. */
const transport = () => {
  const client = new SidecarClient({ python: '', sidecarDir: '', agentDir: '', hermesHome: '', log: () => undefined })
  const requests: { id: number; trace_id?: string; method: string; params?: { id?: number } }[] = []
  const boundary = { writeError: null as Error | null }
  const child = { stdin: { writable: true, write: (line: string, callback?: (error?: Error) => void) => {
    requests.push(JSON.parse(line) as { id: number; trace_id?: string; method: string })
    const error = boundary.writeError ?? undefined
    boundary.writeError = null
    callback?.(error)
  } } } as unknown as ChildProcess
  const internal = client as unknown as { child: ChildProcess; closed: boolean; pending: Map<number, unknown>; onLine: (line: string) => void; onExit: (child: ChildProcess, code: number | null, signal: NodeJS.Signals | null) => void }
  internal.child = child
  client.status = 'ready'
  return { client, internal, child, requests, boundary }
}

describe('startup timing at the RPC transport boundary', () => {
  afterEach(() => { vi.useRealTimers() })

  it.each(['before_dispatch', 'timeout', 'exit'] as const)('records %s without changing cancellation or pending-call semantics', async (scenario) => {
    vi.useFakeTimers()
    const { client, internal, child, requests } = transport()
    const logs: string[] = []
    const timing = new StartupTiming((line) => logs.push(line))
    const controller = new AbortController()
    if (scenario === 'before_dispatch') controller.abort()
    const result = client.call('runtime.ensure_current', {}, { timing, signal: controller.signal, timeoutMs: 25 })
    const condition = scenario === 'before_dispatch' ? 'cancelled' : scenario === 'timeout' ? 'sidecar_timeout' : 'sidecar_unavailable'
    const rejected = expect(result).rejects.toMatchObject({ condition })
    if (scenario === 'timeout') await vi.advanceTimersByTimeAsync(25)
    if (scenario === 'exit') { internal.closed = true; internal.onExit(child, 1, null) }
    await rejected
    timing.finish()
    const record = JSON.parse(logs[0]!.slice(logs[0]!.indexOf('{'))) as { outcome: string; spans: Record<string, { outcome: string }> }
    expect(record.outcome).toBe(scenario === 'before_dispatch' ? 'cancelled' : scenario === 'timeout' ? 'timeout' : 'unknown')
    expect(record.spans.sidecar_call?.outcome).toBe(record.outcome)
    if (scenario === 'before_dispatch') expect(requests).toHaveLength(0)
    if (scenario === 'timeout') expect(requests.map((r) => r.method)).toEqual(['runtime.ensure_current', 'rpc.cancel'])
  })

  it.each(['draining', 'overdue'] as const)('TAL-1429: a declared gateway drain keeps a %s Agent mutation lease only until its bounded deadline', async (scenario) => {
    vi.useFakeTimers()
    const { client, internal, requests } = transport()
    const progress = { phase: 'gateway_drain', deadline_seconds: 1875, services: ['ai.hermes.gateway'] }
    const frames: unknown[] = []
    let outcome: { value?: unknown; error?: unknown } | null = null
    void client.call('runtime.agent_mutation', { action: 'begin', agent_dir: '/agent', revision: 'a'.repeat(40), homes: ['/home'] }, {
      timeoutMs: 330_000,
      onStream: (frame) => frames.push(frame.data),
      renewTimeout: (frame) => frame.event === 'progress' ? ((frame.data as typeof progress).deadline_seconds + 330) * 1000 : undefined,
    }).then((value) => { outcome = { value } }, (error: unknown) => { outcome = { error } })
    const id = requests[0]!.id
    await vi.advanceTimersByTimeAsync(10_000)
    internal.onLine(JSON.stringify({ jsonrpc: '2.0', method: 'stream', params: { id, seq: 1, event: 'progress', data: progress } }))
    expect(frames).toEqual([progress])
    if (scenario === 'draining') {
      await vi.advanceTimersByTimeAsync(1_000_000)
      expect(outcome, 'the lease timed out inside the declared native drain').toBeNull()
      const result = { ok: true, skipped: false, detail: '', token: 'b'.repeat(32) }
      internal.onLine(JSON.stringify({ jsonrpc: '2.0', id, result }))
      await vi.advanceTimersByTimeAsync(0)
      expect(outcome).toEqual({ value: result })
      return
    }
    await vi.advanceTimersByTimeAsync((1875 + 330) * 1000 - 1)
    expect(outcome).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(outcome).toMatchObject({ error: { condition: 'sidecar_timeout' } })
    expect(requests.map((r) => r.method)).toEqual(['runtime.agent_mutation', 'rpc.cancel'])
  })

  it('binds interleaved pending calls to their own trace and first output', async () => {
    const { client, internal, requests } = transport()
    const first = new StartupTiming(() => undefined)
    const second = new StartupTiming(() => undefined)
    const calls = [client.call('runtime.ensure_current', {}, { timing: first }), client.call('runtime.ensure_current', {}, { timing: second })]
    expect(requests.map((r) => r.trace_id)).toEqual([first.traceId, second.traceId])
    internal.onLine(JSON.stringify({ jsonrpc: '2.0', method: 'stream', params: { id: requests[1]!.id, seq: 1, event: 'token', data: { text: 'SECRET' } } }))
    expect(first.snapshot().observations.first_sidecar_output).toBeUndefined()
    expect(second.snapshot().observations.first_sidecar_output).toBeTypeOf('number')
    for (const request of [...requests].reverse()) internal.onLine(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { current: true, agent_revision: null } }))
    await Promise.all(calls)
    expect(first.rpcId).toBe(requests[0]!.id)
    expect(second.rpcId).toBe(requests[1]!.id)
  })
})

describe('abort listeners on a shared caller signal', () => {
  afterEach(() => { vi.useRealTimers() })
  const listeners = (signal: AbortSignal) => getEventListeners(signal, 'abort').length
  const cancels = (requests: { method: string; params?: { id?: number } }[]) => requests.filter((r) => r.method === 'rpc.cancel').map((r) => r.params?.id)
  const answer = (internal: ReturnType<typeof transport>['internal'], id: number) => { internal.onLine(JSON.stringify({ jsonrpc: '2.0', id, result: { ok: true } })) }

  it('a dictation stream holds at most its outstanding batch, and a later abort cancels only the still-active request', async () => {
    const { client, internal, requests } = transport()
    const controller = new AbortController()
    for (let batch = 0; batch < 100; batch++) {
      const call = client.call('stt.stream_audio', { stream_id: 's', audio_b64: 'AA==' }, { signal: controller.signal })
      expect(listeners(controller.signal)).toBe(1)
      answer(internal, requests.at(-1)!.id)
      await call
    }
    expect(internal.pending.size).toBe(0)
    expect(listeners(controller.signal)).toBe(0)
    const active = client.call('stt.stream_audio', { stream_id: 's', end: true }, { signal: controller.signal })
    const activeId = requests.at(-1)!.id
    controller.abort()
    expect(cancels(requests)).toEqual([activeId])
    answer(internal, activeId)
    await active
  })

  it.each(['rpc_error', 'timeout', 'write_failure', 'exit'] as const)('a call settled by %s releases its listener and is never cancelled again', async (exit) => {
    vi.useFakeTimers()
    const { client, internal, child, requests, boundary } = transport()
    const controller = new AbortController()
    if (exit === 'write_failure') boundary.writeError = new Error('EPIPE')
    const call = client.call('stt.stream_audio', { stream_id: 's' }, { signal: controller.signal, timeoutMs: 25 })
    const settled = call.catch((error: unknown) => error)
    if (exit === 'rpc_error') internal.onLine(JSON.stringify({ jsonrpc: '2.0', id: requests[0]!.id, error: { code: -32000, message: 'boom' } }))
    if (exit === 'timeout') await vi.advanceTimersByTimeAsync(25)
    if (exit === 'exit') { internal.closed = true; internal.onExit(child, 1, null) }
    expect(await settled).toBeInstanceOf(SidecarError)
    expect(listeners(controller.signal)).toBe(0)
    const before = cancels(requests).length
    controller.abort()
    expect(cancels(requests)).toHaveLength(before)
    if (exit === 'timeout') expect(before).toBe(1)
  })

  it('a pre-aborted call installs no listener and writes nothing', async () => {
    const { client, requests } = transport()
    const controller = new AbortController()
    controller.abort()
    await expect(client.call('stt.stream_audio', { stream_id: 's' }, { signal: controller.signal })).rejects.toMatchObject({ condition: 'cancelled' })
    expect(listeners(controller.signal)).toBe(0)
    expect(requests).toHaveLength(0)
  })
})

describe('SidecarClient redaction policy notifications', () => {
  it('applies a pushed policy before dispatching the following live frame', async () => {
    const text = 'pushacme_0123456789abcdef'
    expect(redactText(text, true)).toBe(text)
    const fixture = resolve(import.meta.dirname, '../../../contracts/fixtures/sidecar/runtime.json')
    const handshake = (JSON.parse(readFileSync(fixture, 'utf8')) as Record<string, { result: Record<string, unknown> }[]>)['runtime.handshake']![0]!.result
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true })
    const send = (value: Record<string, unknown>) => { child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n') }
    const stdin = new Writable({
      write(chunk, _encoding, callback) {
        const req = JSON.parse(String(chunk)) as { id: number; method: string }
        if (req.method === 'runtime.handshake') send({ id: req.id, result: handshake })
        else {
          send({ method: 'redaction.policy', params: { fingerprint: 'pushed-policy', patterns: [{ pattern: 'pushacme_[a-z0-9]{10,}', literal_prefix: 'pushacme_' }] } })
          send({ method: 'stream', params: { id: req.id, seq: 1, event: 'token', data: { text } } })
          send({ id: req.id, result: { methods: [] } })
        }
        callback()
      },
      final(callback) { callback(); child.stdout.end(); child.emit('exit', 0, null) },
    })
    spawnBoundary.next = () => Object.assign(child, { stdin }) as unknown as ChildProcess
    const client = new SidecarClient({ python: '', command: ['fake-sidecar'], agentDir: '', sidecarDir: '', hermesHome: '', log: () => undefined })
    try {
      await client.start()
      const frames: unknown[] = []
      await client.call('rpc.methods', {}, { onStream: (frame) => { frames.push(redactText((frame.data as { text: string }).text, true)) } })
      expect(frames).toEqual(['pushac...cdef'])
    } finally { spawnBoundary.next = null; await client.close() }
  })
})
