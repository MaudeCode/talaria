/**
 * Listener lifecycle (Python `server.py` main): port exclusivity probe, HTTP or
 * TLS 1.2+ server (fail-closed, TAL-2222), keep-alive tuning, and orderly
 * SIGTERM/SIGINT/SIGHUP shutdown.
 */
import { createServer as createHttpServer, type Server } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect } from 'node:net'
import { readFileSync } from 'node:fs'
import type { App } from './app.js'
import type { ServerConfig } from './config.js'
import { fixCredentialPermissions, refuseUnauthenticatedBind, StartupConfigError, warnForwardedForWithoutProxy, warnTrustedHeaderWithoutProxy } from './startup.js'
import { stopStateDbWorker } from './sessions/state-db.js'
import { closeTranscribeStreams } from './api/transcribe-stream.js'
import { releaseDisplaySettings } from './sessions/display-settings.js'
import { RUN_DRAIN_MS, RUN_SETTLE_MS, watchRetirement } from './cli/supervise.js'
import type { DrainOptions } from './sessions/turn.js'

export async function isAlreadyServing(host: string, port: number): Promise<boolean> {
  const probeHost = ['0.0.0.0', '', '::'].includes(host) ? '127.0.0.1' : host
  return new Promise((resolve) => {
    const socket = connect({ host: probeHost, port })
    let done = false
    const finish = (value: boolean) => {
      if (done) return
      done = true
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(2000, () => { finish(false) })
    socket.on('error', () => { finish(false) })
    socket.on('connect', () => { socket.write('GET /health HTTP/1.0\r\nHost: localhost\r\n\r\n') })
    socket.on('data', (data: Buffer) => { finish(data.length > 0) })
    socket.on('close', () => { finish(false) })
  })
}

export const REQUEST_TIMEOUT_MS = 120_000
const CONNECTIONS_CHECKING_INTERVAL_MS = 5_000

export interface RunningServer {
  server: Server
  scheme: 'http' | 'https'
  port: number
  close: () => Promise<void>
  /** TAL-1628: a repeated stop; the local-run drain stops waiting for runs to finish on their own. */
  escalate: () => void
}

export interface StartServerOptions {
  log?: (line: string) => void
  signals?: boolean
  /** Leave the shared readers to a longer-lived owner that awaits stopStateDbWorker at teardown. */
  keepStateDbWorkers?: boolean
  /** TAL-1628: the local-run drain budget; the default fits the worker's shutdown deadline. */
  drain?: DrainOptions
}

export async function startServer(app: App, config: ServerConfig, opts: StartServerOptions = {}): Promise<RunningServer> {
  const log = opts.log ?? ((line) => { console.log(line) })
  if (await isAlreadyServing(config.host, config.port)) {
    throw new Error(`Another server is already responding on ${config.host}:${config.port}. Stop the existing instance first.`)
  }
  const bindAddress = await refuseUnauthenticatedBind(config.host, config.env, app.deps.auth, log)
  fixCredentialPermissions(config, log)
  let scheme: 'http' | 'https' = 'http'
  let server: Server
  const listener = (req: Parameters<App['handler']>[0], res: Parameters<App['handler']>[1]) => { void app.handler(req, res) }
  if (config.tlsCert && config.tlsKey) {
    // TAL-2222: a TLS pair that does not load stops startup; a plain-HTTP fallback would send passwords and session
    // cookies in clear text. Errors name the setting and path, never file contents (Node and OpenSSL messages carry none).
    const refuse = (what: string, error: unknown): never => {
      throw new StartupConfigError(`Refusing to start: ${what} (${(error as Error).message}). Fix the file, or unset both TALARIA_WEB_TLS_CERT and TALARIA_WEB_TLS_KEY to serve plain HTTP.`)
    }
    const read = (name: string, path: string): Buffer => { try { return readFileSync(path) } catch (error) { return refuse(`${name} ${path} cannot be read`, error) } }
    const cert = read('TALARIA_WEB_TLS_CERT', config.tlsCert)
    const key = read('TALARIA_WEB_TLS_KEY', config.tlsKey)
    try {
      server = createHttpsServer({ cert, key, minVersion: 'TLSv1.2', connectionsCheckingInterval: CONNECTIONS_CHECKING_INTERVAL_MS }, listener)
    } catch (error) { return refuse(`the TLS certificate ${config.tlsCert} and key ${config.tlsKey} do not load as a pair`, error) }
    scheme = 'https'
    log(`  TLS enabled: cert=${config.tlsCert}, key=${config.tlsKey}`)
  } else {
    server = createHttpServer({ connectionsCheckingInterval: CONNECTIONS_CHECKING_INTERVAL_MS }, listener)
  }
  server.keepAliveTimeout = 30_000
  server.headersTimeout = 35_000
  // Bounds receiving the request (headers and body) only; a streamed response outlives it. A client that drips or
  // stalls an in-limit body therefore holds a socket for at most this long (Python's handler timeout was 30 s).
  server.requestTimeout = REQUEST_TIMEOUT_MS
  server.on('upgrade', (req: Parameters<App['upgrade']>[0], socket: Parameters<App['upgrade']>[1], head: Buffer) => { void app.upgrade(req, socket, head) })
  server.on('connection', (socket) => {
    socket.setNoDelay(true)
    socket.setKeepAlive(true, 10_000)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, bindAddress, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : config.port
  log(`  Talaria Web listening on ${scheme}://${config.host}:${port}`)
  warnForwardedForWithoutProxy(config.env, log)
  warnTrustedHeaderWithoutProxy(config.env, app.deps.auth)
  const close = async () => {
    const began = Date.now()
    // One failed step must not skip the persistence after it; each failure is logged and fails the close.
    const failures: string[] = []
    const settle = async (step: string, work: () => Promise<unknown> | undefined): Promise<void> => {
      try { await work() } catch (error) {
        failures.push(step)
        log(`[webui] shutdown: ${step} failed: ${(error as Error).message}`)
      }
    }
    // TAL-2341: the Tool calls switches go back to the server booted before this one (a test process runs several).
    releaseDisplaySettings(app.deps.settings)
    await settle('prompt queues', () => app.deps.promptQueues.close())
    await settle('message queues', () => app.deps.messageQueues.close())
    await settle('groups', () => app.deps.groups.close())
    app.deps.updates.stopAutoApply()
    // TAL-3134: a plugin change seen during the drain must not restart the sidecar under the closing runs.
    app.deps.pluginWatch?.stop()
    // TAL-1628: no new turn starts from here; this server's own runs finish or are saved as interrupted before storage
    // closes. Gateway-owned runs keep running in their owner; only their observation detaches below.
    const drained = settle('local runs', async () => {
      const budget = opts.drain ?? { waitMs: RUN_DRAIN_MS, settleMs: RUN_SETTLE_MS }
      // The budget counts from the start of the close, which the worker's shutdown deadline also measures.
      const result = await app.deps.turns.drain({ waitMs: Math.max(0, budget.waitMs - (Date.now() - began)), settleMs: budget.settleMs })
      if (result.unresolved.length) throw new Error(`no saved outcome for ${result.unresolved.join(', ')}`)
    })
    // TAL-953: start no post-update gateway restart, and let one in flight finish before the sidecar goes away.
    const gatewayRestarts = settle('gateway restart', () => app.deps.gatewayRestarts.quiesce())
    // A retention sweep finishes its current file step before the process exits.
    const hygiene = settle('retention sweep', () => app.deps.hygiene.stop())
    // TAL-2601: an owed post-update check runs `git fetch` in the Agent checkout; one left running holds its lock. It
    // never rejects: the check logs its own failure.
    const updateCheck = app.deps.updates.settled()
    // Stop listening at once; an open stream still receives its run's last frames while the drain runs.
    const stopped = new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    server.closeIdleConnections()
    await drained
    server.closeAllConnections()
    // Upgraded sockets left the HTTP server's connection list.
    closeTranscribeStreams()
    app.deps.screens.close()
    await stopped
    await hygiene
    await gatewayRestarts
    await updateCheck
    // Auth state is persisted write-behind: land pending session and login-attempt writes before the process exits.
    await settle('auth persistence', () => app.deps.auth.flushPersistence())
    if (!opts.keepStateDbWorkers) await settle('state database', stopStateDbWorker)
    await settle('session owner', () => app.deps.sessions.owner?.close())
    await settle('session store', () => app.deps.sessionStore.close())
    await settle('blob store', () => app.deps.blobs.close())
    if (failures.length) throw new Error(`shutdown incomplete: ${failures.join(', ')}`)
  }
  // SIGHUP is handled too: its default action would exit before auth writes land.
  const escalate = (): void => { app.deps.turns.escalateDrain() }
  if (opts.signals ?? true) watchRetirement({ log }).attach(close, escalate)
  return { server, scheme, port, close, escalate }
}
