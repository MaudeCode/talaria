/**
 * Recycles the sidecar once it is idle after installed Agent plugins change on disk (TAL-3134).
 *
 * `discover_plugins(force=True)` cannot replace modules a plugin already imported, so an updated plugin (by the
 * gateway's auto-updater, `hermes plugins update`, or Web's own Plugins page) keeps running its old code in the
 * long-lived sidecar. This watcher stats each profile's plugins directory, and when it drifts from what the running
 * sidecar loaded, it restarts the sidecar gracefully as soon as no sidecar-backed work is in flight. Turns are never
 * refused while the restart waits.
 */
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { SidecarLike } from './client.js'

/** The manifests the Agent's discovery reads; a top-level directory with none is a category (`model-providers`). */
const MANIFESTS = ['plugin.yaml', 'plugin.yml', 'plugin.json']
/** The files whose stats stand for a plugin's identity: its manifest and entry point. */
const PLUGIN_FILES = [...MANIFESTS, '__init__.py']

export interface PluginWatchOptions {
  sidecar: SidecarLike
  /** Every Agent home whose `plugins` directory the sidecar may load. */
  homes: () => string[]
  /** Whether sidecar-backed work (a stream, run, cron job or profile operation) is active; Node-owned terminals are not. */
  busy: () => boolean
  /** Runs once a replacement sidecar loaded changed plugins, so model-provider plugins list their current models. */
  pluginsReloaded: () => void
  log: (line: string) => void
  pollMs?: number
  debounceMs?: number
  /** How often an armed restart rechecks for idle. */
  idleRetryMs?: number
}

/**
 * A stat line per path; a missing path counts, so an added or removed plugin changes the result. A directory counts by
 * its inode alone: an update swaps the whole directory, while Python writing `__pycache__` into it moves its mtime.
 */
function statLine(path: string): string {
  try {
    const s = statSync(path)
    return `${path}\t${s.isDirectory() ? s.ino : `${s.ino}:${s.size}:${s.mtimeMs}`}`
  } catch {
    return `${path}\t-`
  }
}

/** Each plugin directory directly under `root`, with its manifest and entry stats; `category` descends one level. */
function pluginLines(root: string, category: boolean): string[] {
  let names: string[]
  try { names = readdirSync(root).sort() } catch { return [] }
  return names.flatMap((name) => {
    const dir = join(root, name)
    // A symlinked plugin (a development checkout) counts by its target, like the Agent's loader sees it.
    try { if (!statSync(dir).isDirectory()) return [] } catch { return [] }
    const lines = [statLine(dir), ...PLUGIN_FILES.map((file) => statLine(join(dir, file)))]
    // As the Agent's discovery does, a top-level directory without a manifest holds plugins one level down.
    if (category && !lines.slice(1, 1 + MANIFESTS.length).some((line) => !line.endsWith('\t-'))) lines.push(...pluginLines(dir, false))
    return lines
  })
}

/** Stats of `<home>/plugins`, its install metadata, each plugin (in a category too) and its manifest files; no deep walk. */
export function pluginFingerprint(homes: string[]): string {
  const lines: string[] = []
  for (const home of [...new Set(homes)].sort()) {
    const root = join(home, 'plugins')
    lines.push(statLine(root), statLine(join(root, '.install-metadata.json')), ...pluginLines(root, true))
  }
  return lines.join('\n')
}

export class PluginWatch {
  /** Installed plugins changed since the running sidecar loaded them; it restarts once idle. */
  pluginRestartNeeded = false
  /** What the running sidecar loaded; null until a compatible sidecar is up. */
  private baseline: string | null = null
  /** This watcher restarted the sidecar; its replacement's handshake reloads the model catalog. */
  private recycling = false
  private readonly pollTimer: ReturnType<typeof setInterval>
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private readonly unsubscribe: () => void

  constructor(private readonly opts: PluginWatchOptions) {
    this.unsubscribe = opts.sidecar.onHandshake?.((runtime) => { this.loaded(runtime.compatible && !runtime.stale) }) ?? (() => undefined)
    // A sidecar that finished its handshake before this watcher existed loaded the plugins on disk now.
    if (opts.sidecar.status === 'ready') this.baseline = this.fingerprint()
    this.pollTimer = setInterval(() => {
      // A timer callback that throws would take the server down; an unreadable profile list waits for the next poll.
      try { this.check() } catch (error) { opts.log(`[plugins] plugin check failed: ${(error as Error).message}`) }
    }, opts.pollMs ?? 30_000)
    this.pollTimer.unref()
  }

  /** Compare the plugins on disk with the loaded ones; a difference arms one restart after the debounce. */
  check(): void {
    if (this.baseline === null) {
      // A runtime recovered in place turned ready without a handshake.
      if (this.opts.sidecar.status === 'ready') this.baseline = this.fingerprint()
      return
    }
    // A restart this watcher started rebaselines on its replacement's handshake.
    if (this.debounceTimer || this.pluginRestartNeeded || this.recycling || this.fingerprint() === this.baseline) return
    // Batch updates replace several plugins in a row; they coalesce into one restart.
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      if (this.baseline === null || this.fingerprint() === this.baseline) return
      this.pluginRestartNeeded = true
      this.opts.log('[plugins] installed plugins changed on disk; the sidecar restarts once idle')
      this.recycleWhenIdle()
    }, this.opts.debounceMs ?? 2_000)
    this.debounceTimer.unref()
  }

  /** Whether sidecar-backed work would be cut off by a restart now. */
  blocked(): boolean {
    return this.opts.sidecar.status !== 'ready' || this.opts.sidecar.pendingCount > 0 || this.opts.busy()
  }

  stop(): void {
    this.unsubscribe()
    clearInterval(this.pollTimer)
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.debounceTimer = this.idleTimer = null
  }

  private fingerprint(): string {
    return pluginFingerprint(this.opts.homes())
  }

  private recycleWhenIdle(): void {
    this.idleTimer = null
    if (!this.pluginRestartNeeded) return
    if (this.blocked()) {
      this.idleTimer = setTimeout(() => { this.recycleWhenIdle() }, this.opts.idleRetryMs ?? 1_000)
      this.idleTimer.unref()
      return
    }
    this.pluginRestartNeeded = false
    this.recycling = true
    this.opts.sidecar.recycle('installed plugins changed on disk', { graceful: true })
  }

  /** Every new sidecar process loads the plugins on disk now, whoever restarted it. */
  private loaded(compatible: boolean): void {
    const reloaded = this.recycling || this.pluginRestartNeeded
    this.recycling = this.pluginRestartNeeded = false
    if (this.debounceTimer) { clearTimeout(this.debounceTimer); this.debounceTimer = null }
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null }
    this.baseline = compatible ? this.fingerprint() : null
    if (compatible && reloaded) this.opts.pluginsReloaded()
  }
}
