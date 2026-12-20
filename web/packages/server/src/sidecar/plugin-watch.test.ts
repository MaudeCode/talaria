import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { RuntimeDescribe } from '@maudecode/talaria-web-contracts'
import { FakeSidecar } from './fake.js'
import { PluginWatch } from './plugin-watch.js'
import { bootTestServer, post } from '../test/harness.js'
import { tempDir } from '../test/temp-dir.js'

/** A fake sidecar that can announce a new process's handshake, as `SidecarClient` does after every (re)start. */
class HandshakingSidecar extends FakeSidecar {
  private readonly listeners = new Set<(runtime: RuntimeDescribe) => void>()
  onHandshake = (listener: (runtime: RuntimeDescribe) => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  handshake(overrides: Partial<RuntimeDescribe> = {}): void {
    const runtime = { ...this.describe!, ...overrides }
    this.status = runtime.compatible && !runtime.stale ? 'ready' : 'incompatible'
    for (const listener of this.listeners) listener(runtime)
  }
}

const POLL = 30_000
const DEBOUNCE = 2_000
const IDLE = 1_000

/** A root home with one plugin and a named profile with another, watched by a fresh watcher on a ready sidecar. */
function watched(busy = () => false) {
  const root = tempDir('talaria-plugin-watch-')
  const work = join(root, 'profiles', 'work')
  const plugin = (dir: string, name: string) => {
    mkdirSync(join(dir, name), { recursive: true })
    writeFileSync(join(dir, name, 'plugin.yaml'), `name: ${name}\n`)
  }
  plugin(join(root, 'plugins'), 'provider')
  plugin(join(work, 'plugins'), 'tools')
  writeFileSync(join(root, 'plugins', '.install-metadata.json'), '{"provider":"v1"}')
  const sidecar = new HandshakingSidecar()
  const reloaded = vi.fn()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  const watch = new PluginWatch({ sidecar, homes: () => [root, work], busy, pluginsReloaded: reloaded, log: () => undefined, pollMs: POLL, debounceMs: DEBOUNCE, idleRetryMs: IDLE })
  onTestFinished(() => { watch.stop() })
  /** Swap a plugin directory the way `hermes plugins update` does: build the new one beside it, then rename it in. */
  const replace = (dir: string, name: string) => {
    plugin(dir, `.${name}.new`)
    renameSync(join(dir, name), join(dir, `.${name}.old`))
    renameSync(join(dir, `.${name}.new`), join(dir, name))
  }
  return { root, work, sidecar, reloaded, watch, plugin, replace }
}

describe('PluginWatch (TAL-3134)', () => {
  afterEach(() => { vi.useRealTimers() })

  it('restarts the sidecar gracefully once after a batch of plugin updates across profiles', async () => {
    const { root, work, sidecar, watch, replace } = watched()
    writeFileSync(join(root, 'plugins', '.install-metadata.json'), '{"provider":"v2"}')
    watch.check()
    replace(join(work, 'plugins'), 'tools')
    await vi.advanceTimersByTimeAsync(DEBOUNCE - 1)
    watch.check()
    expect(sidecar.recycled).toEqual([])
    // Polls before the replacement's handshake see the same change and start no second restart.
    await vi.advanceTimersByTimeAsync(1 + 2 * POLL)
    expect(sidecar.recycled).toEqual(['installed plugins changed on disk'])
    expect(sidecar.recycleOptions).toEqual([{ graceful: true }])
    expect(watch.pluginRestartNeeded).toBe(false)
  })

  it('sees a provider plugin replaced inside the model-providers category', async () => {
    const { root, sidecar, watch, plugin, replace } = watched()
    const providers = join(root, 'plugins', 'model-providers')
    plugin(providers, 'nested')
    sidecar.handshake()
    replace(providers, 'nested')
    watch.check()
    await vi.advanceTimersByTimeAsync(DEBOUNCE)
    expect(sidecar.recycled).toEqual(['installed plugins changed on disk'])
  })

  it.each([
    ['sidecar-backed work', (s: HandshakingSidecar, work: { active: boolean }) => { work.active = true; return () => { work.active = false } }],
    ['an unanswered sidecar request', (s: HandshakingSidecar) => { s.pendingCount = 1; return () => { s.pendingCount = 0 } }],
    ['a sidecar that is not ready', (s: HandshakingSidecar) => { s.status = 'starting'; return () => { s.status = 'ready' } }],
  ])('waits for %s to finish before restarting, without refusing work', async (_name, hold) => {
    const work = { active: false }
    const { root, sidecar, watch } = watched(() => work.active)
    const release = hold(sidecar, work)
    writeFileSync(join(root, 'plugins', 'provider', '__init__.py'), 'VERSION = 2\n')
    watch.check()
    await vi.advanceTimersByTimeAsync(DEBOUNCE + 5 * IDLE)
    expect(watch.pluginRestartNeeded).toBe(true)
    expect(sidecar.recycled).toEqual([])
    release()
    await vi.advanceTimersByTimeAsync(IDLE)
    expect(sidecar.recycled).toEqual(['installed plugins changed on disk'])
  })

  it('reloads the model catalog when the replacement loads the changed plugins, and rearms only on a later change', async () => {
    const { root, sidecar, reloaded, watch } = watched()
    sidecar.handshake()
    expect(reloaded).not.toHaveBeenCalled()
    writeFileSync(join(root, 'plugins', '.install-metadata.json'), '{"provider":"v2"}')
    watch.check()
    await vi.advanceTimersByTimeAsync(DEBOUNCE)
    sidecar.handshake()
    expect(reloaded).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(POLL + DEBOUNCE)
    expect(sidecar.recycled).toHaveLength(1)
    mkdirSync(join(root, 'plugins', 'added'))
    await vi.advanceTimersByTimeAsync(POLL + DEBOUNCE)
    expect(sidecar.recycled).toHaveLength(2)
  })

  it('leaves the sidecar alone while plugins are unchanged or its runtime is incompatible', async () => {
    const { root, sidecar, reloaded, watch } = watched()
    watch.check()
    await vi.advanceTimersByTimeAsync(POLL + DEBOUNCE)
    sidecar.handshake({ compatible: false })
    writeFileSync(join(root, 'plugins', '.install-metadata.json'), '{"provider":"v2"}')
    await vi.advanceTimersByTimeAsync(POLL + DEBOUNCE)
    expect(sidecar.recycled).toEqual([])
    expect(reloaded).not.toHaveBeenCalled()
  })
})

describe('PluginWatch in the server runtime (TAL-3134)', () => {
  it('a booted test server runs no plugin watch unless its test opts in, so a later profile home never recycles a shared sidecar (TAL-3278)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    onTestFinished(() => { vi.useRealTimers() })
    const sidecar = new FakeSidecar()
    const s = await bootTestServer({ sidecar })
    onTestFinished(() => s.close())
    // An earlier test in the same file made a profile home and left it.
    mkdirSync(join(s.state, 'profiles', 'left-behind'), { recursive: true })
    await vi.advanceTimersByTimeAsync(POLL + DEBOUNCE)
    expect(sidecar.recycled).toEqual([])
    expect(sidecar.status).toBe('ready')
  })

  it('a stream, run, cron job or profile operation holds the restart back; a browser terminal does not', async () => {
    const s = await bootTestServer({ sidecar: new FakeSidecar(), pluginWatch: true })
    onTestFinished(() => s.close())
    const watch = s.deps.pluginWatch!
    const runtime = s.deps.sessions.deps.runtime
    s.deps.terminals.terminals.set('pty', { isAlive: true } as never)
    expect(watch.blocked()).toBe(false)
    s.deps.terminals.terminals.delete('pty')
    const holds: (() => () => void)[] = [
      () => { runtime.activeStreamIds.add('stream'); return () => { runtime.activeStreamIds.delete('stream') } },
      () => { s.deps.registry.activeRuns.set('run', { session_id: 'chat' } as never); return () => { s.deps.registry.activeRuns.delete('run') } },
      () => { runtime.runningCronJobs.set('job', 1); return () => { runtime.runningCronJobs.delete('job') } },
      () => s.deps.profileActivity('work'),
    ]
    for (const hold of holds) {
      const release = hold()
      expect(watch.blocked()).toBe(true)
      release()
      expect(watch.blocked()).toBe(false)
    }
  })

  it("Web's own plugin update checks the plugins on disk at once", async () => {
    const sidecar = new FakeSidecar()
    const s = await bootTestServer({ sidecar, pluginWatch: true })
    onTestFinished(() => s.close())
    sidecar.respond('plugins.update_all', () => ({ results: [], current: 0, restart_required: false }))
    const check = vi.spyOn(s.deps.pluginWatch!, 'check')
    expect((await post(s, '/api/plugins/update-all', {})).status).toBe(200)
    expect(check).toHaveBeenCalledTimes(1)
  })
})
