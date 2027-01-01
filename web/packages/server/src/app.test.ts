import { createServer, IncomingMessage, request, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { Worker } from 'node:worker_threads'
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { BootstrapSchema, AuthStatusSchema, HealthSchema } from '@maudecode/talaria-web-contracts'
import { bootTestServer, cookieHeader, WEB_ROOT, type TestServer, post, json } from './test/harness.js'
import { bootOwnerAttachment, sid } from './test/gateway-owner.js'
import { readImportableAgentSessionRowsAsync, stateDbSessionReadAsync, stateDbSessionSourcesAsync } from './sessions/state-db.js'
import { FakeSidecar } from './sidecar/fake.js'
import { RequestContext } from './http/context.js'
import { AssetCache, SpaShell } from './spa.js'
import { createApp } from './app.js'
import { AuthStore } from './auth/store.js'
import { initializeStore, useJsonStorage } from './test/storage.js'
import { JsonDocuments } from './sessions/storage/json-documents.js'
import { os } from '@orpc/server'
import { z } from 'zod'
import { tempDir } from './test/temp-dir.js'
import { createStorage } from './runtime.js'
import { SqliteStorage } from './sessions/storage/sqlite.js'

const DIST_INDEX = resolve(WEB_ROOT, 'static/dist/index.html')
type Json = Record<string, unknown>

describe('open server (no auth)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  it('marks unexpected public share read failures retryable without exposing their cause', async () => {
    const loadShare = vi.spyOn(s.deps.sessions, 'loadShare').mockRejectedValueOnce(new Error('private storage detail'))
    try {
      const res = await s.get('/api/share/synthetic-token')
      expect(res.status).toBe(500)
      expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow')
      expect(await res.json()).toEqual({ error: 'Could not load shared conversation', retryable: true })
    } finally {
      loadShare.mockRestore()
    }
  })

  it('/health reports ok with release identity and the accept-loop counters', async () => {
    const res = await s.get('/health')
    expect(res.status).toBe(200)
    const body = HealthSchema.parse(await res.json())
    expect(body.status).toBe('ok')
    expect(body.release?.version).toBe('development')
    expect(body.accept_loop?.requests_total).toBeGreaterThan(0)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(res.headers.get('content-security-policy-report-only')).toContain('report-uri /api/csp-report')
    expect(res.headers.get('report-to')).toContain('csp-endpoint')
  })

  it('/health reports Agent readiness separately from server liveness', async () => {
    const body = HealthSchema.parse(await (await s.get('/health')).json())
    expect(body.status).toBe('ok')
    expect(body.agent).toEqual({ status: 'unavailable' })
    for (const status of ['ready', 'incompatible', 'restarting'] as const) {
      const withSidecar = await bootTestServer({ sidecar: new FakeSidecar({ status }) })
      try {
        const res = await withSidecar.get('/health')
        expect(res.status).toBe(200)
        const health = HealthSchema.parse(await res.json())
        expect(health.status).toBe('ok')
        expect(health.agent).toEqual({ status })
      } finally {
        await withSidecar.close()
      }
    }
  })

  it('/health never names sessions or streams (it is public)', async () => {
    s.deps.registry.registerActiveRun({ stream_id: 'stream-secret', session_id: 'sess-secret', phase: 'running', started_at: 1, workspace: '/w', model: null, provider: null, ephemeral: false })
    try {
      const body = HealthSchema.parse(await (await s.get('/health')).json())
      expect(body.active_runs).toBe(1)
      expect(JSON.stringify(body)).not.toContain('secret')
      expect(body.runs?.[0]).toEqual({ phase: 'running', started_at: 1 })
    } finally {
      s.deps.registry.activeRuns.delete('stream-secret')
    }
  })

  it('/health?deep=1 answers 503 starting while the startup gate is armed', async () => {
    s.deps.startup.arm()
    try {
      const res = await s.get('/health?deep=1')
      expect(res.status).toBe(503)
      expect(res.headers.get('retry-after')).toBe('5')
      const body = HealthSchema.parse(await res.json())
      expect(body.status).toBe('starting')
      expect(body.phase).toBe('session recovery')
    } finally {
      s.deps.startup.release()
    }
    const res = await s.get('/health?deep=1')
    expect(res.status).toBe(200)
    expect(HealthSchema.parse(await res.json()).checks).toBeDefined()
  })

  it('api requests wait on the startup gate and get the retryable 503 once it times out', async () => {
    const gate = s.deps.startup
    const realWait = gate.wait.bind(gate)
    const wait = vi.spyOn(gate, 'wait')
    gate.arm()
    try {
      const pending = s.get('/api/sessions')
      await vi.waitFor(() => { expect(wait).toHaveBeenCalledTimes(1) })
      const settled = await Promise.race([pending.then(() => 'settled'), new Promise((r) => { setImmediate(() => { r('pending') }) })])
      expect(settled).toBe('pending')
      gate.release()
      expect((await pending).status).toBe(200)

      // The gate's own timeout, injected as zero, answers the retryable 503.
      gate.arm()
      wait.mockImplementationOnce(() => realWait(0))
      const timedOut = await s.get('/api/sessions')
      expect(timedOut.status).toBe(503)
      expect(timedOut.headers.get('retry-after')).toBe('5')
      expect(await timedOut.json()).toMatchObject({ phase: 'session recovery', condition: 'startup_recovery' })
    } finally {
      wait.mockRestore()
      gate.release()
    }
    s.deps.startup.arm()
    try {
      // The immediate paths bypass the gate.
      expect((await s.get('/api/csp-report', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).status).toBe(204)
    } finally {
      s.deps.startup.release()
    }
  })

  it('/api/bootstrap has the documented shape without auth', async () => {
    const res = await s.get('/api/bootstrap')
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = BootstrapSchema.parse(await res.json())
    expect(Object.keys(body).sort()).toEqual(['assistant_name', 'auth', 'bot_name', 'browser_language', 'csrf_token', 'features', 'language', 'login_redirect', 'max_upload_bytes', 'onboarding', 'profile', 'webui_version'].sort())
    expect(body.csrf_token).toBe('')
    expect(body.auth.auth_enabled).toBe(false)
    expect(body.login_redirect).toBe(true)
    expect(body.profile).toEqual({ name: 'default', is_default: true })
    expect(body.onboarding).toEqual({ completed: false })
    expect(body.webui_version).toBe('web-v0.0.0-test')
    const text = JSON.stringify(body)
    for (const forbidden of ['password_hash', 'api_key', 'cookie']) expect(text).not.toContain(forbidden)
  })

  it('TAL-2158: an open server reports the no-password warning, and the acknowledgement softens it to a warning', async () => {
    const level = async () => ((await (await s.get('/api/bootstrap')).json()) as { auth?: { no_password_warning?: unknown } }).auth?.no_password_warning
    expect(await level()).toBe('error')
    const write = (on: boolean) => s.get('/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ auth_disabled_acknowledged: on }) })
    expect((await write(true)).status).toBe(200)
    expect(await level()).toBe('warning')
    expect((await write(false)).status).toBe(200)
    expect(await level()).toBe('error')
  })

  it('bootstrap auth block equals /api/auth/status', async () => {
    const boot = BootstrapSchema.parse(await (await s.get('/api/bootstrap')).json())
    const auth = AuthStatusSchema.parse(await (await s.get('/api/auth/status')).json())
    expect(boot.auth).toEqual(auth)
  })

  it('login without auth answers ok and logout is allowed', async () => {
    const res = await s.get('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'x' }) })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, message: 'Auth not enabled', redirect_path: '/' })
    const out = await s.get('/api/auth/logout', { method: 'POST' })
    expect(out.status).toBe(200)
    expect(await out.json()).toEqual({ ok: true })
    const cleared = out.headers.getSetCookie()
    expect(cleared).toContain('hermes_session=""; HttpOnly; Max-Age=0; Path=/; SameSite=Lax')
    expect(cleared).toContain('hermes_profile=""; HttpOnly; Max-Age=0; Path=/; SameSite=Lax')
  })

  it('sandboxed documents (Origin: null) cannot call the API', async () => {
    const res = await s.get('/api/auth/status', { headers: { origin: 'null' } })
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'Sandboxed documents cannot call the API directly' })
  })

  it('unknown API paths answer JSON 404 and unknown pages are not shadowed by the shell', async () => {
    const api = await s.get('/api/definitely-not-a-route')
    expect(api.status).toBe(404)
    expect(await api.json()).toEqual({ error: 'not found' })
    for (const path of ['/definitely-not-a-route', '/settingsx', '/random/path']) expect((await s.get(path)).status, path).toBe(404)
  })

  it('malformed JSON bodies are 400 with the Python error text', async () => {
    const res = await s.get('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'Invalid JSON body' })
  })

  it('rejects an oversized invalid toolset selection without expanding every validation issue', async () => {
    const res = await s.get('/api/session/toolsets', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'synthetic-session', toolsets: Array(10_000).fill(0) }),
    })
    expect(res.status).toBe(400)
    const body = await res.json() as { error: string; issues: unknown[] }
    expect(body.error).toBe('Invalid toolsets.0')
    expect(body.issues.length).toBeGreaterThan(0)
    expect(body.issues.length).toBeLessThan(100)
    expect((await s.get('/health')).status).toBe(200)
  })

  it('preserves valid input transforms, defaults and catches in one validation pass', async () => {
    const transform = vi.fn((value: string) => Promise.resolve(value.toUpperCase()))
    const values: unknown[] = [...Array<unknown>(2000).fill(0), 'valid']
    const schema = z.object({
      values: z.array(z.string().catch('fallback')),
      label: z.string().transform(transform),
      count: z.number().default(7),
    })
    const app = createApp(s.deps, {
      router: { echo: os.route({ method: 'POST', path: '/api/validation-echo' }).input(schema).handler(({ input }) => input) },
    })
    const server = createServer((req, res) => { void app.handler(req, res) })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    try {
      const address = server.address() as { port: number }
      const res = await fetch(`http://127.0.0.1:${String(address.port)}/api/validation-echo`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ values, label: 'hello' }),
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ values: [...Array<string>(2000).fill('fallback'), 'valid'], label: 'HELLO', count: 7 })
      expect(transform).toHaveBeenCalledTimes(1)
    } finally {
      await new Promise<void>((resolve, reject) => { server.close((error) => { if (error) reject(error); else resolve() }) })
    }
  })

  it('OPTIONS preflight echoes only a same-origin Origin', async () => {
    const host = s.base.replace('http://', '')
    const ok = await s.get('/api/auth/status', { method: 'OPTIONS', headers: { origin: s.base, host } })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('access-control-allow-origin')).toBe(s.base)
    expect(ok.headers.get('access-control-allow-methods')).toBe('GET, POST, PUT, PATCH, DELETE, OPTIONS')
    const bad = await s.get('/api/auth/status', { method: 'OPTIONS', headers: { origin: 'https://evil.example', host } })
    expect(bad.status).toBe(200)
    expect(bad.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('every access is logged as one JSON line', async () => {
    await s.get('/health')
    const line = s.logs.findLast((l) => l.startsWith('[webui] {'))
    const record = JSON.parse(line!.slice('[webui] '.length)) as Record<string, unknown>
    expect(record).toMatchObject({ method: 'GET', path: '/health', status: 200 })
    expect(typeof record.ms).toBe('number')
  })

  describe('SPA shell and static assets', () => {
    it.skipIf(!readFileSync(DIST_INDEX, 'utf8'))('shell routes render index.html with substituted placeholders', async () => {
      for (const path of ['/', '/index.html', '/session/abc123', '/tasks', '/settings/providers', '/ext/desktop-companion', '/onboarding', '/login', '/share/tok']) {
        const res = await s.get(path)
        expect(res.status, path).toBe(200)
        expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
        expect(res.headers.get('cache-control')).toBe('no-store')
        const html = await res.text()
        expect(html).not.toContain('__BASE_HREF__')
        expect(html).not.toContain('__LANG__')
        expect(html).not.toContain('__WEBUI_VERSION__')
        expect(html).toContain('<html lang="en">')
        expect(html).toContain(path.split('/').filter(Boolean).length > 1 ? '<base href="../">' : '<base href="./">')
      }
      const share = await s.get('/share/tok')
      expect(share.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    })

    it('serves the service worker, manifest, hashed assets, and the legacy static alias', async () => {
      const sw = await s.get('/sw.js')
      expect(sw.status).toBe(200)
      expect(sw.headers.get('service-worker-allowed')).toBe('/')
      expect(sw.headers.get('cache-control')).toBe('no-store')
      expect((await sw.text()).length).toBeGreaterThan(0)
      for (const path of ['/manifest.json', '/manifest.webmanifest', '/session/manifest.webmanifest']) {
        const res = await s.get(path)
        expect(res.status, path).toBe(200)
        expect(res.headers.get('content-type')).toBe('application/manifest+json; charset=utf-8')
      }
      const html = await (await s.get('/')).text()
      const asset = /\.\/assets\/([A-Za-z0-9._-]+\.js)/.exec(html)?.[1]
      expect(asset).toBeDefined()
      const res = await s.get(`/assets/${asset}`, { headers: { 'accept-encoding': 'gzip' } })
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
      expect(res.headers.get('content-encoding')).toBe('gzip')
      const etag = res.headers.get('etag')
      expect(String(etag)).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/)
      const cached = await s.get(`/assets/${asset}`, { headers: { 'if-none-match': etag! } })
      expect(cached.status).toBe(304)
      expect((await s.get(`/static/dist/assets/${asset}`)).status).toBe(200)
      expect(await s.rawStatus('/static/dist/%2e%2e/index.html')).toBe(404)
      expect(await s.rawStatus('/static/dist/../../server.py')).toBe(404)
      expect(await s.rawStatus('/static/../server.py')).toBe(404)
      expect(await s.rawStatus('/static/dist/index.html')).toBe(200)
      const brand = await s.get('/static/brand/favicon.svg?v=web-v1.2.3')
      expect(brand.status).toBe(200)
      expect(brand.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
      expect((await s.get('/static/brand/favicon.svg?v=unknown')).headers.get('cache-control')).toBe('public, max-age=300')
      expect((await s.get('/session/static/brand/favicon.svg')).status).toBe(200)
      expect((await s.get('/session/static/missing.css')).status).toBe(404)
      expect((await s.get('/favicon.ico')).headers.get('content-type')).toBe('image/x-icon')
    })

    it('serves synthetic cold assets with gzip, ETag, MIME, replacement and path checks', async () => {
      const root = tempDir('talaria-static-')
      mkdirSync(join(root, 'dist', 'assets'), { recursive: true })
      const bundle = 'console.log("cold");\n'.repeat(50_000)
      writeFileSync(join(root, 'dist', 'assets', 'app-cold.js'), bundle)
      writeFileSync(join(root, 'mark.svg'), '<svg/>')
      const synthetic = await bootTestServer({ deps: (deps) => {
        deps.spa = new SpaShell(join(root, 'dist'))
        deps.staticFiles = new AssetCache(root)
      } })
      try {
        const [first, second, health] = await Promise.all([
          synthetic.get('/assets/app-cold.js', { headers: { 'accept-encoding': 'gzip' } }),
          synthetic.get('/static/dist/assets/app-cold.js', { headers: { 'accept-encoding': 'identity' } }),
          synthetic.get('/health'),
        ])
        expect(health.status).toBe(200)
        expect(first.status).toBe(200)
        expect(first.headers.get('content-type')).toBe('application/javascript; charset=utf-8')
        expect(first.headers.get('content-encoding')).toBe('gzip')
        expect(await first.text()).toBe(bundle)
        expect(second.headers.get('content-encoding')).toBeNull()
        expect(await second.text()).toBe(bundle)
        const etag = first.headers.get('etag')
        expect(etag).toBe(second.headers.get('etag'))
        expect((await synthetic.get('/assets/app-cold.js', { headers: { 'if-none-match': etag! } })).status).toBe(304)
        const mark = await synthetic.get('/static/mark.svg')
        expect(mark.headers.get('content-type')).toBe('image/svg+xml')
        expect(await mark.text()).toBe('<svg/>')
        writeFileSync(join(root, 'mark.svg'), '<svg width="1"/>')
        const replaced = await synthetic.get('/static/mark.svg')
        expect(await replaced.text()).toBe('<svg width="1"/>')
        expect(replaced.headers.get('etag')).not.toBe(mark.headers.get('etag'))
        expect((await synthetic.get('/static/missing.css')).status).toBe(404)
        expect((await synthetic.get('/assets/missing.js')).status).toBe(404)
        expect(await synthetic.rawStatus('/static/dist/../../mark.svg')).toBe(404)
        expect(await synthetic.rawStatus('/assets/%2e%2e/%2e%2e/mark.svg')).toBe(404)
      } finally {
        await synthetic.close()
      }
    })

    it('negotiates brotli, gzip and identity under one ETag, and revalidates any of them', async () => {
      const root = tempDir('talaria-static-encoding-')
      mkdirSync(join(root, 'assets'), { recursive: true })
      const bundle = Buffer.from('console.log("encoded");\n'.repeat(1_000))
      writeFileSync(join(root, 'assets', 'app-hash.js'), bundle)
      const synthetic = await bootTestServer({ deps: (deps) => { deps.spa = new SpaShell(root) } })
      // `fetch` decodes transparently and adds its own Accept-Encoding, so read the bytes the server actually sent.
      const rawGet = (headers: Record<string, string>) => new Promise<{ status: number; encoding: string | undefined; vary: string | undefined; etag: string | undefined; body: Buffer }>((done, reject) => {
        const req = request(`${synthetic.base}/assets/app-hash.js`, { headers }, (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () => { done({ status: res.statusCode!, encoding: res.headers['content-encoding'], vary: res.headers.vary, etag: res.headers.etag, body: Buffer.concat(chunks) }) })
          res.on('error', reject)
        })
        req.on('error', reject)
        req.end()
      })
      try {
        const cases: [accept: string | undefined, encoding: string | undefined, decode: (body: Buffer) => Buffer][] = [
          ['br, gzip', 'br', brotliDecompressSync],
          ['gzip, br;q=0.5', 'br', brotliDecompressSync],
          ['gzip', 'gzip', gunzipSync],
          ['br;q=0, gzip', 'gzip', gunzipSync],
          [undefined, undefined, (body) => body],
        ]
        const etags = new Set<string | undefined>()
        for (const [accept, encoding, decode] of cases) {
          const headers: Record<string, string> = accept ? { 'accept-encoding': accept } : {}
          const res = await rawGet(headers)
          expect(res.status, String(accept)).toBe(200)
          expect(res.encoding, String(accept)).toBe(encoding)
          expect(res.vary, String(accept)).toBe('Accept-Encoding')
          expect(decode(res.body).equals(bundle), String(accept)).toBe(true)
          etags.add(res.etag)
          const revalidated = await rawGet({ ...headers, 'if-none-match': res.etag! })
          expect(revalidated.status, String(accept)).toBe(304)
          expect(revalidated.body.length, String(accept)).toBe(0)
        }
        expect(etags.size).toBe(1)
      } finally {
        await synthetic.close()
      }
    })

    it('never marks fingerprinted static files immutable while an update applies or awaits its restart', async () => {
      const root = tempDir('talaria-static-update-')
      writeFileSync(join(root, 'brand.svg'), 'first')
      const synthetic = await bootTestServer({ deps: (deps) => { deps.staticFiles = new AssetCache(root) } })
      const lifecycle = synthetic.deps.updates as unknown as { applying: boolean; autoRestartScheduled: boolean }
      const IMMUTABLE = 'public, max-age=31536000, immutable'
      const url = (prefix: string) => `${prefix}/brand.svg?v=web-v0.0.0-test`
      try {
        expect((await synthetic.get(url('/static'))).headers.get('cache-control')).toBe(IMMUTABLE)
        let body = 'first'
        for (const state of [{ applying: true, autoRestartScheduled: false }, { applying: false, autoRestartScheduled: true }]) {
          Object.assign(lifecycle, state)
          for (const prefix of ['/static', '/session/static']) {
            const res = await synthetic.get(url(prefix))
            expect(await res.text(), `${JSON.stringify(state)} ${prefix}`).toBe(body)
            expect(res.headers.get('cache-control'), `${JSON.stringify(state)} ${prefix}`).toBe('no-cache')
            const revalidated = await synthetic.get(url(prefix), { headers: { 'if-none-match': res.headers.get('etag')! } })
            expect(revalidated.status).toBe(304)
            expect(revalidated.headers.get('cache-control'), `${JSON.stringify(state)} ${prefix} 304`).toBe('no-cache')
          }
          body = 'replacement-longer'
          writeFileSync(join(root, 'brand.svg'), body)
        }
        // A refused or cleared update returns the same URL to the steady-state fingerprint policy.
        Object.assign(lifecycle, { applying: false, autoRestartScheduled: false })
        const steady = await synthetic.get(url('/session/static'))
        expect(steady.headers.get('cache-control')).toBe(IMMUTABLE)
        expect((await synthetic.get(url('/static'), { headers: { 'if-none-match': steady.headers.get('etag')! } })).headers.get('cache-control')).toBe(IMMUTABLE)
        expect((await synthetic.get('/static/brand.svg?v=web-v1.2.3-dirty')).headers.get('cache-control')).toBe('public, max-age=300')
      } finally {
        Object.assign(lifecycle, { applying: false, autoRestartScheduled: false })
        await synthetic.close()
      }
    })
  })
})

describe('password auth', () => {
  let s: TestServer
  const PASSWORD = 'correct horse battery staple'
  beforeAll(async () => { s = await bootTestServer({ env: { TALARIA_WEB_PASSWORD: PASSWORD } }) })
  afterAll(() => s.close())

  const host = () => s.base.replace('http://', '')

  it('protected API routes answer 401 and pages redirect to login with an encoded next', async () => {
    const api = await s.get('/api/sessions?limit=50&offset=0')
    expect(api.status).toBe(401)
    expect(await api.json()).toEqual({ error: 'Authentication required' })
    const page = await s.get('/session/abc?tab=files&x=1')
    expect(page.status).toBe(302)
    expect(page.headers.get('location')).toBe('login?next=/session/abc%3Ftab%3Dfiles%26x%3D1')
    const nested = await s.get('/session/login?next=/tasks')
    expect(nested.headers.get('location')).toBe('../login?next=/tasks')
    // The gate and the router see one canonical path: a trailing slash or dot segment cannot reach a handler ungated.
    for (const path of ['/api/sessions/', '/api/share/create/', '/api/x/../share/create', '/api//share/create', '/api/shutdown/', '/api/updates/apply/']) {
      const res = await s.get(path, path.includes('sessions') ? {} : { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })
      expect(res.status, path).toBe(401)
    }
    expect((await s.get('/health/')).status).toBe(200)
    const loop = await s.get('/session/login?next=/session/login%3Fnext%3D/x')
    expect(loop.headers.get('location')).toBe('../login')
  })

  it('TAL-2216: before sign-in, /health, /api/bootstrap and /api/auth/status name no build, activity or passkey count', async () => {
    const health = await s.get('/health')
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ status: 'ok', agent: { status: 'unavailable' } })
    const status = await json(await s.get('/api/auth/status'))
    expect(status).toMatchObject({ auth_enabled: true, logged_in: false, passkeys_enabled: false })
    expect(status).not.toHaveProperty('passkeys_count')
    const boot = await json(await s.get('/api/bootstrap'))
    expect(boot).not.toHaveProperty('webui_version')
    expect(boot.auth).not.toHaveProperty('passkeys_count')

    const cookie = `${s.deps.auth.cookieName()}=${s.deps.auth.createSession({ authType: 'password' })}`
    const signedIn = HealthSchema.parse(await (await s.get('/health', { headers: { cookie } })).json())
    expect(signedIn.release?.version).toBe('development')
    expect(signedIn.session_find).toBe(true)
    expect(signedIn.accept_loop?.requests_total).toBeGreaterThan(0)
    expect(await json(await s.get('/api/auth/status', { headers: { cookie } }))).toMatchObject({ logged_in: true, passkeys_count: 0 })
    expect(await json(await s.get('/api/bootstrap', { headers: { cookie } }))).toMatchObject({ webui_version: 'web-v0.0.0-test', auth: { passkeys_count: 0 } })
  })

  it('a signed-out /api/auth/status carries the instance_id persisted in the state directory (TAL-2663)', async () => {
    const status = await json(await s.get('/api/auth/status'))
    expect(status).toMatchObject({ auth_enabled: true, logged_in: false })
    expect(status.instance_id).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(status.instance_id).toBe(readFileSync(join(s.state, 'instance_id'), 'utf8'))
  })

  it('public paths stay reachable', async () => {
    for (const path of ['/login', '/health', '/api/bootstrap', '/api/auth/status', '/sw.js', '/manifest.webmanifest']) expect((await s.get(path)).status, path).toBe(200)
    const boot = BootstrapSchema.parse(await (await s.get('/api/bootstrap')).json())
    expect(boot.auth).toMatchObject({ auth_enabled: true, logged_in: false, password_auth_enabled: true, can_manage_server: false, no_password_warning: null })
    expect(boot.profile).toBeNull()
    expect(boot.bot_name).toBe('Hermes')
  })

  it('logs in, receives a signed HttpOnly cookie, and the CSRF token is bound to the session', async () => {
    const bad = await s.get('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'nope' }) })
    expect(bad.status).toBe(401)
    expect(await bad.json()).toEqual({ error: 'Invalid password' })
    const res = await s.get('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, redirect_path: '/' })
    const setCookie = res.headers.getSetCookie()
    expect(setCookie).toHaveLength(1)
    expect(setCookie[0]).toMatch(/^hermes_session=[0-9a-f]{64}\.[0-9a-f]{64}; HttpOnly; Max-Age=2592000; Path=\/; SameSite=Lax$/)
    const cookie = cookieHeader(setCookie, 'hermes_session')!
    const status = AuthStatusSchema.parse(await (await s.get('/api/auth/status', { headers: { cookie } })).json())
    expect(status).toMatchObject({ logged_in: true, can_manage_server: true })
    const boot = BootstrapSchema.parse(await (await s.get('/api/bootstrap', { headers: { cookie } })).json())
    expect(boot.csrf_token).toMatch(/^[0-9a-f]{64}$/)
    expect(boot.profile).toEqual({ name: 'default', is_default: true })

    // Browser writes need the token; non-browser clients (no Origin/Referer) do not.
    const noToken = await s.get('/api/auth/logout', { method: 'POST', headers: { cookie, origin: s.base, host: host() } })
    expect(noToken.status).toBe(403)
    expect(await noToken.json()).toEqual({ error: 'Session expired - reload the page' })
    const crossOrigin = await s.get('/api/auth/logout', { method: 'POST', headers: { cookie, origin: 'https://evil.example', host: host(), 'X-Hermes-CSRF-Token': boot.csrf_token } })
    expect(crossOrigin.status).toBe(403)
    expect(await crossOrigin.json()).toEqual({ error: 'Cross-origin mismatch - check reverse proxy headers' })
    const out = await s.get('/api/auth/logout', { method: 'POST', headers: { cookie, origin: s.base, host: host(), 'X-Hermes-CSRF-Token': boot.csrf_token } })
    expect(out.status).toBe(200)
    expect(out.headers.getSetCookie()[0]).toBe('hermes_session=""; HttpOnly; Max-Age=0; Path=/; SameSite=Lax')
    expect((await s.get('/api/auth/status', { headers: { cookie } })).ok).toBe(true)
    expect(AuthStatusSchema.parse(await (await s.get('/api/auth/status', { headers: { cookie } })).json()).logged_in).toBe(false)
    expect((await s.get('/api/auth/logout', { method: 'POST', headers: { cookie } })).status).toBe(401)
  })

  it('rate-limits failed logins per client', async () => {
    s.deps.auth.clearLoginAttempts('127.0.0.1')
    for (let i = 0; i < 5; i += 1) {
      const res = await s.get('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'nope' }) })
      expect(res.status).toBe(401)
    }
    const blocked = await s.get('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) })
    expect(blocked.status).toBe(429)
    expect(await blocked.json()).toEqual({ error: 'Too many attempts. Try again in a minute.' })
    s.deps.auth.clearLoginAttempts('127.0.0.1')
  })

  it('counts concurrent failed logins before the password check finishes', async () => {
    s.deps.auth.clearLoginAttempts('127.0.0.1')
    const verify = vi.spyOn(s.deps.auth, 'verifyPassword')
    const login = (password: string) => s.get('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) })
    try {
      const statuses = (await Promise.all(Array.from({ length: 20 }, () => login('nope')))).map((res) => res.status)
      expect(verify).toHaveBeenCalledTimes(5)
      expect(statuses.filter((status) => status === 401)).toHaveLength(5)
      expect(statuses.filter((status) => status === 429)).toHaveLength(15)
      // A correct login clears its own reservation, so it leaves all five attempts for later.
      s.deps.auth.clearLoginAttempts('127.0.0.1')
      expect((await login(PASSWORD)).status).toBe(200)
      for (let i = 0; i < 5; i += 1) expect((await login('nope')).status).toBe(401)
    } finally {
      verify.mockRestore()
      s.deps.auth.clearLoginAttempts('127.0.0.1')
    }
  })

  it('a correct login releases only its own reservation, not concurrent failures', async () => {
    s.deps.auth.clearLoginAttempts('127.0.0.1')
    const login = (password: string) => s.get('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) })
    try {
      const statuses = (await Promise.all([login(PASSWORD), ...Array.from({ length: 4 }, () => login('nope'))])).map((res) => res.status)
      expect(statuses.toSorted()).toEqual([200, 401, 401, 401, 401])
      expect((await login('nope')).status).toBe(401)
      expect((await login('nope')).status).toBe(429)
    } finally {
      s.deps.auth.clearLoginAttempts('127.0.0.1')
    }
  })

  // TAL-2930: a deliberate sign-in ends the sign-out window, so the login page sends that browser into the app again.
  it('signing in again ends the sign-out window', async () => {
    const login = (cookie = '') => s.get('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ password: PASSWORD }) })
    const session = cookieHeader((await login()).headers.getSetCookie(), 'hermes_session')!
    const out = await s.get('/api/auth/logout', { method: 'POST', headers: { cookie: session } })
    const marker = cookieHeader(out.headers.getSetCookie(), 'hermes_session_signed_out')!
    expect(out.headers.getSetCookie().find((c) => c.startsWith('hermes_session_signed_out='))).toMatch(/; Max-Age=600; Path=\/; SameSite=Lax/)
    expect(BootstrapSchema.parse(await json(await s.get('/api/bootstrap', { headers: { cookie: marker } })))).toMatchObject({ login_redirect: false, auth: { logged_in: false } })
    const again = await login(marker)
    expect(again.headers.getSetCookie().find((c) => c.startsWith('hermes_session_signed_out='))).toMatch(/^hermes_session_signed_out=""; .*Max-Age=0/)
    const fresh = cookieHeader(again.headers.getSetCookie(), 'hermes_session')!
    expect(BootstrapSchema.parse(await json(await s.get('/api/bootstrap', { headers: { cookie: fresh } })))).toMatchObject({ login_redirect: true, auth: { logged_in: true } })
  })
})

describe('trusted-header auth', () => {
  let s: TestServer
  // The server's clock, which a test moves past the sign-out window (TAL-2930).
  let skew = 0
  beforeAll(async () => {
    s = await bootTestServer({ now: () => Date.now() / 1000 + skew, env: { TALARIA_WEB_TRUSTED_AUTH_HEADER: 'X-Remote-User', TALARIA_WEB_TRUSTED_GROUPS_HEADER: 'X-Remote-Groups', TALARIA_WEB_GROUP_PROFILE_MAP: '{"ops":"work"}', TALARIA_WEB_TRUSTED_AUTH_LOGOUT_URL: 'https://sso.example/logout' } })
  })
  afterAll(() => s.close())

  it('a loopback proxy header mints a trusted session bound to the mapped profile', async () => {
    const anon = await s.get('/api/auth/status')
    expect(AuthStatusSchema.parse(await anon.json())).toMatchObject({ auth_enabled: true, logged_in: false, trusted_auth_enabled: true })
    const res = await s.get('/api/auth/status', { headers: { 'X-Remote-User': 'kim', 'X-Remote-Groups': 'dev, ops' } })
    const status = AuthStatusSchema.parse(await res.json())
    expect(status).toMatchObject({ logged_in: true, auth_type: 'trusted', user: 'kim', bound_profile: 'work', can_manage_server: false })
    const cookies = res.headers.getSetCookie()
    const session = cookieHeader(cookies, 'hermes_session')
    expect(session).toMatch(/^hermes_session=[0-9a-f]{64}\.[0-9a-f]{64}$/)
    expect(cookieHeader(cookies, 'hermes_profile')).toMatch(/^hermes_profile=work\.[0-9a-f]{64}$/)
    const boot = BootstrapSchema.parse(await (await s.get('/api/bootstrap', { headers: { cookie: session!, 'X-Remote-User': 'kim', 'X-Remote-Groups': 'ops' } })).json())
    expect(boot.profile?.name).toBe('work')
    // Profile-bound viewers cannot write plugin settings or update executable plugin code.
    const pluginSave = await s.get('/api/plugins/settings', { method: 'POST', headers: { cookie: session!, 'X-Remote-User': 'kim', 'X-Remote-Groups': 'ops', 'content-type': 'application/json' }, body: JSON.stringify({ key: 'p', values: {} }) })
    expect(pluginSave.status).toBe(403)
    expect(await pluginSave.json()).toEqual({ error: 'Owner session required' })
    const pluginUpdate = await s.get('/api/plugins/update', { method: 'POST', headers: { cookie: session!, 'X-Remote-User': 'kim', 'X-Remote-Groups': 'ops', 'content-type': 'application/json' }, body: JSON.stringify({ key: 'p', accept_caution: true }) })
    expect(pluginUpdate.status).toBe(403)
    expect(await pluginUpdate.json()).toEqual({ error: 'Owner session required' })
    // TAL-2160: the insights sync and the Agent update pause apply to every user of this server.
    for (const patch of [{ sync_to_insights: true }, { ignore_agent_updates: true }]) {
      const refused = await s.get('/api/settings', { method: 'POST', headers: { cookie: session!, 'X-Remote-User': 'kim', 'X-Remote-Groups': 'ops', 'content-type': 'application/json' }, body: JSON.stringify(patch) })
      expect(refused.status, JSON.stringify(patch)).toBe(403)
      expect(await s.deps.settings.load()).toMatchObject({ sync_to_insights: false, ignore_agent_updates: false })
    }
    for (const path of ['/api/plugins/update-all', '/api/plugins/auto-update', '/api/plugins/enabled', '/api/plugins/idle-task']) {
      const pluginWrite = await s.get(path, { method: 'POST', headers: { cookie: session!, 'X-Remote-User': 'kim', 'X-Remote-Groups': 'ops', 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }) })
      expect(pluginWrite.status).toBe(403)
    }
    const out =await s.get('/api/auth/logout', { method: 'POST', headers: { cookie: session!, 'X-Remote-User': 'kim', 'X-Remote-Groups': 'ops' } })
    expect(await out.json()).toEqual({ ok: true, trusted_logout_url: 'https://sso.example/logout' })
  })

  // TAL-2577: the page's first write uses the token from its bootstrap, even when that bootstrap replaced the session.
  it('a bootstrap that mints a new trusted session returns that session\'s CSRF token', async () => {
    const headers = { 'X-Remote-User': 'kim', 'X-Remote-Groups': 'ops' }
    const stale = cookieHeader((await s.get('/api/auth/status', { headers })).headers.getSetCookie(), 'hermes_session')!
    // A request the proxy did not sign ends the trusted session.
    await s.get('/api/auth/status', { headers: { cookie: stale } })
    const boot = await s.get('/api/bootstrap', { headers: { ...headers, cookie: stale } })
    const cookie = cookieHeader(boot.headers.getSetCookie(), 'hermes_session')!
    expect(cookie).not.toBe(stale)
    const csrf = BootstrapSchema.parse(await boot.json()).csrf_token
    const presence = await s.get('/api/talaria/presence', {
      method: 'POST',
      headers: { ...headers, cookie, origin: s.base, host: s.base.replace('http://', ''), 'content-type': 'application/json', 'X-Hermes-CSRF-Token': csrf },
      body: JSON.stringify({ tab_id: '0'.repeat(32), active: true, seq: 1 }),
    })
    expect(await presence.json()).toEqual({ ok: true, lease_seconds: 90 })
  })

  // TAL-2930: the login page Sign Out lands on reads bootstrap and status with the proxy identity still attached.
  describe('sign-out window', () => {
    const proxy = { 'X-Remote-User': 'kim', 'X-Remote-Groups': 'ops' }
    const sessionCookies = (res: Response) => res.headers.getSetCookie().filter((c) => /^hermes_(session|profile)=/.test(c))
    const signOut = async () => {
      const session = cookieHeader((await s.get('/api/auth/status', { headers: proxy })).headers.getSetCookie(), 'hermes_session')!
      const out = await s.get('/api/auth/logout', { method: 'POST', headers: { ...proxy, cookie: session } })
      expect(out.status).toBe(200)
      return { session, marker: cookieHeader(out.headers.getSetCookie(), 'hermes_session_signed_out') ?? '' }
    }

    it('bootstrap and status issue no session until the browser deliberately returns to the app', async () => {
      const { session, marker } = await signOut()
      const boot = await s.get('/api/bootstrap', { headers: { ...proxy, cookie: marker } })
      expect(sessionCookies(boot)).toEqual([])
      expect(BootstrapSchema.parse(await boot.json())).toMatchObject({ csrf_token: '', profile: null, login_redirect: false, auth: { logged_in: false } })
      const status = await s.get('/api/auth/status', { headers: { ...proxy, cookie: marker } })
      expect(sessionCookies(status)).toEqual([])
      expect(AuthStatusSchema.parse(await status.json())).toMatchObject({ logged_in: false, trusted_auth_enabled: true })
      // The revoked session stays revoked, and its cookie does not unlock the marker's window either.
      const revoked = await s.get('/api/bootstrap', { headers: { ...proxy, cookie: `${marker}; ${session}` } })
      expect(sessionCookies(revoked)).toEqual([])
      expect(BootstrapSchema.parse(await revoked.json()).auth.logged_in).toBe(false)
      expect((await s.get('/api/sessions', { headers: { ...proxy, cookie: marker } })).status).toBe(200)

      // Opening the app through the proxy signs in again; the login page then reports that session but keeps its form.
      const app = await s.get('/', { headers: { ...proxy, cookie: marker } })
      const returned = cookieHeader(app.headers.getSetCookie(), 'hermes_session')!
      expect(returned).toBeTruthy()
      const after = await s.get('/api/bootstrap', { headers: { ...proxy, cookie: `${marker}; ${returned}` } })
      expect(sessionCookies(after)).toEqual([])
      const afterBody = BootstrapSchema.parse(await after.json())
      expect(afterBody).toMatchObject({ login_redirect: false, auth: { logged_in: true, user: 'kim', bound_profile: 'work' } })
      expect(afterBody.csrf_token).not.toBe('')
      // That session still has to match the identity the proxy sends now; a mismatch is no login and mints nothing.
      for (const headers of [{ 'X-Remote-User': 'lee', 'X-Remote-Groups': 'ops' }, { 'X-Remote-User': 'kim' }, {}]) {
        const other = await s.get('/api/auth/status', { headers: { ...headers, cookie: `${marker}; ${returned}` } })
        expect(sessionCookies(other), JSON.stringify(headers)).toEqual([])
        expect(AuthStatusSchema.parse(await other.json()).logged_in, JSON.stringify(headers)).toBe(false)
      }
    })

    it('an invalid or expired marker is no marker', async () => {
      const { marker } = await signOut()
      const [, issued] = /=(\d+)\./.exec(marker)!
      const forged = marker.replace(/\.([0-9a-f])/, (_, c: string) => `.${c === '0' ? '1' : '0'}`)
      for (const cookie of [forged, `hermes_session_signed_out=${String(Number(issued) + 1)}${marker.slice(marker.indexOf('.'))}`, 'hermes_session_signed_out=junk']) {
        const boot = await s.get('/api/bootstrap', { headers: { ...proxy, cookie } })
        expect(cookieHeader(boot.headers.getSetCookie(), 'hermes_session'), cookie).toBeTruthy()
        expect(BootstrapSchema.parse(await boot.json()), cookie).toMatchObject({ login_redirect: true, auth: { logged_in: true } })
      }
      skew = 601
      try {
        const boot = await s.get('/api/bootstrap', { headers: { ...proxy, cookie: marker } })
        expect(BootstrapSchema.parse(await boot.json())).toMatchObject({ login_redirect: true, auth: { logged_in: true } })
      } finally { skew = 0 }
    })

    it('returns only an HTTP(S) proxy logout destination', async () => {
      const env: Record<string, string | undefined> = s.deps.config.env
      const configured = env.TALARIA_WEB_TRUSTED_AUTH_LOGOUT_URL
      try {
        for (const [url, expected] of [['https://sso.example/logout', 'https://sso.example/logout'], ['javascript:alert(1)', undefined], ['/relative', undefined], ['', undefined]] as const) {
          env.TALARIA_WEB_TRUSTED_AUTH_LOGOUT_URL = url
          const session = cookieHeader((await s.get('/api/auth/status', { headers: proxy })).headers.getSetCookie(), 'hermes_session')!
          const out = await s.get('/api/auth/logout', { method: 'POST', headers: { ...proxy, cookie: session } })
          expect((await out.json() as { trusted_logout_url?: string }).trusted_logout_url, url).toBe(expected)
        }
      } finally { env.TALARIA_WEB_TRUSTED_AUTH_LOGOUT_URL = configured }
    })
  })

  // TAL-2203: loopback is not implicitly a proxy for identity; a local process or relay could name itself any user.
  describe('proxy list', () => {
    const env = (): Record<string, string | undefined> => s.deps.config.env
    let listed: string | undefined
    beforeAll(() => { listed = env().TALARIA_WEB_TRUSTED_PROXY_CIDRS })
    afterAll(() => { env().TALARIA_WEB_TRUSTED_PROXY_CIDRS = listed })
    const headers = { 'X-Remote-User': 'admin' }

    it('an unlisted loopback peer gets no session from the header', async () => {
      env().TALARIA_WEB_TRUSTED_PROXY_CIDRS = ''
      const res = await s.get('/api/bootstrap', { headers })
      expect(res.headers.getSetCookie().some((c) => c.startsWith('hermes_session='))).toBe(false)
      expect(BootstrapSchema.parse(await res.json())).toMatchObject({ csrf_token: '', auth: { logged_in: false } })
      expect((await s.get('/api/sessions', { headers })).status).toBe(401)
    })

    it('a listed loopback proxy signs in', async () => {
      env().TALARIA_WEB_TRUSTED_PROXY_CIDRS = '127.0.0.1/32'
      const boot = BootstrapSchema.parse(await (await s.get('/api/bootstrap', { headers })).json())
      expect(boot.auth).toMatchObject({ logged_in: true, auth_type: 'trusted', user: 'admin' })
    })

    it('a peer outside the list loses its existing trusted session', async () => {
      env().TALARIA_WEB_TRUSTED_PROXY_CIDRS = '127.0.0.1/32'
      const session = cookieHeader((await s.get('/api/auth/status', { headers })).headers.getSetCookie(), 'hermes_session')!
      const value = session.slice('hermes_session='.length)
      expect(s.deps.auth.getSessionInfo(value)).toMatchObject({ auth_type: 'trusted', username: 'admin' })
      env().TALARIA_WEB_TRUSTED_PROXY_CIDRS = '10.0.0.0/8'
      expect(AuthStatusSchema.parse(await (await s.get('/api/auth/status', { headers: { ...headers, cookie: session } })).json()).logged_in).toBe(false)
      expect(s.deps.auth.getSessionInfo(value)).toBeNull()
    })

    it('only the last groups header field, the one the nearest proxy wrote, maps to a profile', async () => {
      env().TALARIA_WEB_TRUSTED_PROXY_CIDRS = '127.0.0.1/32'
      const body = await new Promise<string>((done, fail) => {
        const req = request(`${s.base}/api/auth/status`, { headers: { 'x-remote-user': 'kim', 'x-remote-groups': ['ops', 'dev'] } }, (res) => {
          let text = ''
          res.setEncoding('utf8').on('data', (chunk: string) => { text += chunk }).on('end', () => { done(text) })
        })
        req.on('error', fail).end()
      })
      expect(AuthStatusSchema.parse(JSON.parse(body))).toMatchObject({ logged_in: true, user: 'kim', bound_profile: 'default' })
    })
  })

  it('warns once at startup when no proxy is listed for the identity header', async () => {
    const warning = (logs: string[]) => logs.filter((line) => line.includes('TALARIA_WEB_TRUSTED_AUTH_HEADER is set') && line.includes('TALARIA_WEB_TRUSTED_PROXY_CIDRS'))
    expect(warning(s.logs)).toEqual([])
    const unlisted = await bootTestServer({ env: { TALARIA_WEB_TRUSTED_AUTH_HEADER: 'X-Remote-User', TALARIA_WEB_TRUSTED_PROXY_CIDRS: '' } })
    try {
      await unlisted.get('/api/bootstrap', { headers: { 'X-Remote-User': 'kim' } })
      expect(warning(unlisted.logs)).toHaveLength(1)
    } finally { await unlisted.close() }
  })
})

describe('trusted-header auth on an isolated profile instance', () => {
  // Every gated route refuses the mismatched binding; the public bootstrap and auth status report it logged out.
  const ROUTES = ['/api/sessions', '/api/profiles', '/api/settings', '/api/crons', '/api/memory']
  let base = ''
  let home = ''
  beforeAll(() => {
    base = tempDir('talaria-isolated-auth-')
    home = join(base, 'profiles', 'alice')
    mkdirSync(home, { recursive: true })
  })
  const boot = (env: Record<string, string> = {}) => bootTestServer({ env: { TALARIA_WEB_ISOLATED_PROFILE: '1', HERMES_HOME: home, TALARIA_WEB_TRUSTED_AUTH_HEADER: 'X-Remote-User', TALARIA_WEB_TRUSTED_GROUPS_HEADER: 'X-Remote-Groups', ...env } })

  // `/api/crons` answers 503 without a sidecar; admission only means the gate let the request through.
  it('refuses a session bound to another profile on every API route and admits the pinned profile', async () => {
    const s = await boot({ TALARIA_WEB_GROUP_PROFILE_MAP: '{"alice-team":"alice","bob-team":"bob"}' })
    try {
      for (const groups of ['bob-team', 'strangers']) {
        const headers = { 'X-Remote-User': 'mallory', 'X-Remote-Groups': groups }
        const boot = BootstrapSchema.parse(await (await s.get('/api/bootstrap', { headers })).json())
        expect(boot, groups).toMatchObject({ csrf_token: '', profile: null, onboarding: null, auth: { logged_in: false } })
        expect(AuthStatusSchema.parse(await (await s.get('/api/auth/status', { headers })).json()).logged_in, groups).toBe(false)
      }
      for (const route of ROUTES) {
        for (const groups of ['bob-team', 'strangers']) {
          const res = await s.get(route, { headers: { 'X-Remote-User': 'mallory', 'X-Remote-Groups': groups } })
          expect(res.status, `${route} as ${groups}`).toBe(403)
          expect(await res.json()).toEqual({ error: 'Profile access forbidden' })
        }
        const ok = await s.get(route, { headers: { 'X-Remote-User': 'alice', 'X-Remote-Groups': 'alice-team' } })
        expect([401, 403], route).not.toContain(ok.status)
      }
      const boot = BootstrapSchema.parse(await (await s.get('/api/bootstrap', { headers: { 'X-Remote-User': 'alice', 'X-Remote-Groups': 'alice-team' } })).json())
      expect(boot.auth.logged_in && boot.profile?.name).toBe('alice')
      expect(boot.csrf_token).not.toBe('')
      expect(s.deps.requestScope.run({ requestProfile: 'bob' }, () => s.deps.activeProfile())).toBe('alice')
    } finally { await s.close() }
  })

  it('admits an unbound session on the pinned profile', async () => {
    const s = await boot()
    try {
      for (const route of ROUTES) expect([401, 403], route).not.toContain((await s.get(route, { headers: { 'X-Remote-User': 'alice' } })).status)
      const res = await s.get('/api/bootstrap', { headers: { 'X-Remote-User': 'alice' } })
      expect(BootstrapSchema.parse(await res.json()).profile?.name).toBe('alice')
    } finally { await s.close() }
  })
})

describe('pre-auth request hardening', () => {
  let s: TestServer
  const password = 'synthetic-login-password'
  beforeAll(async () => { s = await bootTestServer({ env: { TALARIA_WEB_PASSWORD: password } }) })
  afterAll(() => s.close())

  const postBody = (path: string, bytes: number, chunked: boolean, headers: Record<string, string> = {}): Promise<{ status: number; body: string; cookies: string[] }> => new Promise((resolve, reject) => {
    const json = JSON.stringify({ password })
    const body = json + ' '.repeat(bytes - Buffer.byteLength(json))
    const req = request(s.base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(!chunked ? { 'content-length': String(bytes) } : {}), ...headers },
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => { text += chunk })
      res.on('end', () => { resolve({ status: res.statusCode!, body: text, cookies: res.headers['set-cookie'] ?? [] }) })
      res.on('error', reject)
    })
    req.on('error', reject)
    // Multiple individually sub-limit writes exercise cumulative chunked counting.
    for (let offset = 0; offset < body.length; offset += 8192) req.write(body.slice(offset, offset + 8192))
    req.end()
  })

  for (const chunked of [false, true]) {
    const framing = chunked ? 'chunked' : 'declared'
    it.each([
      '/api/auth/login',
      '/api/auth/oidc/native/start',
      '/api/auth/oidc/native/exchange',
      '/api/auth/oidc/native/cancel',
      '/api/auth/passkey/options',
      '/api/auth/passkey/login',
    ])(`rejects a ${framing} public auth body one byte over 64 KiB at %s`, async (path) => {
      const res = await postBody(path, 64 * 1024 + 1, chunked)
      expect(res.status).toBe(413)
      expect((JSON.parse(res.body) as { error: string }).error).toContain('max 65536')
    })

    it(`allows a ${framing} login at exactly 64 KiB and creates a working session`, async () => {
      const res = await postBody('/api/auth/login', 64 * 1024, chunked)
      expect(res.status).toBe(200)
      expect(JSON.parse(res.body)).toMatchObject({ ok: true })
      const cookie = cookieHeader(res.cookies, 'hermes_session')!
      expect(cookie).toBeTruthy()
      const status = await s.get('/api/auth/status', { headers: { cookie } })
      expect(await status.json()).toMatchObject({ logged_in: true })
      const boot = await s.get('/api/bootstrap', { headers: { cookie } })
      const { csrf_token: csrf } = await boot.json() as { csrf_token: string }
      const headers = { cookie, 'X-Hermes-CSRF-Token': csrf }
      expect((await postBody('/api/session/new', 65 * 1024, chunked, headers)).status).toBe(200)
      const oversized = await postBody('/api/session/new', 20 * 1024 * 1024 + 1, chunked, headers)
      expect(oversized.status).toBe(413)
      expect((JSON.parse(oversized.body) as { error: string }).error).toContain('max 20971520')
      const escape = await postBody('/api/escape/authorize', 4097, chunked, headers)
      expect(escape.status).toBe(400)
      expect((JSON.parse(escape.body) as { error: string }).error).toContain('max 4096')
    })
  }

  it('logs forwarded clients only from a validated chain with opt-in and a trusted raw peer', async () => {
    const env = s.deps.config.env
    const lines: string[] = []
    const record = (peer: string, forwarded?: string | string[], realIp?: string): Record<string, unknown> => {
      const socket = new Socket()
      Object.defineProperty(socket, 'remoteAddress', { value: peer })
      const req = new IncomingMessage(socket)
      req.method = 'GET'
      req.url = '/api/auth/status'
      req.headers = { ...(forwarded === undefined ? {} : { 'x-forwarded-for': forwarded }), ...(realIp ? { 'x-real-ip': realIp } : {}) }
      const before = s.logs.length
      new RequestContext(req, new ServerResponse(req), s.deps).logRequest(200)
      lines.push(...s.logs.slice(before))
      return JSON.parse(s.logs.at(-1)!.slice('[webui] '.length)) as Record<string, unknown>
    }
    // Only the forwarding fields, so every assertion also proves the two are mutually exclusive.
    const fields = (rec: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(Object.entries(rec).filter(([key]) => key.startsWith('forwarded_for')))
    const ignored = { forwarded_for_ignored: true }
    const scoped = 'fe80::1%syntheticmarker'
    const oversized = 'x'.repeat(15_000)

    // Opt-in off: a forwarded header is never trusted, but the record says it was dropped.
    expect(fields(record('127.0.0.1', '203.0.113.9'))).toEqual(ignored)
    env.TALARIA_WEB_TRUST_FORWARDED_FOR = '1'
    env.TALARIA_WEB_TRUSTED_PROXY_CIDRS = '10.0.0.0/8'
    try {
      expect(fields(record('10.0.0.1', undefined, '203.0.113.77'))).toEqual({})
      expect(fields(record('10.0.0.1', 'bad', '203.0.113.77'))).toEqual(ignored)
      expect(fields(record('10.0.0.1', scoped))).toEqual(ignored)
      expect(fields(record('10.0.0.1', `203.0.113.9, ${scoped}`))).toEqual(ignored)

      // A valid trusted chain resolves to one canonical address; repeated headers keep wire order.
      expect(record('10.0.0.1', '203.0.113.9, 10.0.0.2')).toMatchObject({ remote: '10.0.0.1', forwarded_for: '203.0.113.9' })
      expect(fields(record('10.0.0.1', ['198.51.100.7', '203.0.113.9, 10.0.0.2']))).toEqual({ forwarded_for: '203.0.113.9' })
      expect(fields(record('10.0.0.1', ['203.0.113.9', '198.51.100.7']))).toEqual({ forwarded_for: '198.51.100.7' })
      expect(fields(record('::ffff:10.0.0.1', '203.0.113.9'))).toEqual({ forwarded_for: '203.0.113.9' })
      expect(fields(record('10.0.0.1', '::ffff:203.0.113.9, ::ffff:10.0.0.2'))).toEqual({ forwarded_for: '203.0.113.9' })
      expect(fields(record('10.0.0.1', '0:0:0:0:0:ffff:cb00:7109'))).toEqual({ forwarded_for: '203.0.113.9' })
      expect(fields(record('10.0.0.1', '2001:0DB8:0000:0000:0000:0000:0000:0001'))).toEqual({ forwarded_for: '2001:db8::1' })
      const client = record('10.0.0.1', '2001:db8:ffff:ffff:ffff:ffff:ffff:ffff').forwarded_for
      expect(client).toBe('2001:db8:ffff:ffff:ffff:ffff:ffff:ffff')

      // A nonblank chain that names no client other than the peer is flagged, never echoed.
      for (const [peer, chain] of [
        ['198.51.100.1', '203.0.113.9'], // untrusted peer
        ['10.0.0.1', 'bad, 10.0.0.2'], // malformed hop
        ['10.0.0.1', '203.0.113.9,'], // trailing comma
        ['10.0.0.1', ' , '], // separators only
        ['10.0.0.1', oversized],
        ['10.0.0.1', '10.0.0.3, 10.0.0.2'], // every hop is a trusted proxy
        ['::ffff:10.0.0.1', '10.0.0.1'], // resolves to the peer itself
      ] as const) expect(fields(record(peer, chain)), `${peer} ${chain.slice(0, 40)}`).toEqual(ignored)

      // No XFF, or only blank values: neither field, so the plain record is unchanged.
      for (const chain of [undefined, [], '', '   ', ['', ' ']]) expect(fields(record('10.0.0.1', chain)), JSON.stringify(chain)).toEqual({})
      expect(fields(record('198.51.100.1', undefined))).toEqual({})

      // One warning per process for an untrusted proxy, however many first requests arrive together.
      await Promise.all(['198.51.100.2', '198.51.100.3', '198.51.100.4'].map(async (peer) => { await Promise.resolve(); record(peer, oversized) }))
      record('198.51.100.5', '203.0.113.9')
      const warnings = lines.filter((line) => line.includes('TALARIA_WEB_TRUSTED_PROXY_CIDRS'))
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('198.51.100.1')
      // Hostile header text never reaches a warning or a record.
      for (const line of lines) {
        expect(line).not.toContain('syntheticmarker')
        expect(line).not.toContain('xxxxxxxx')
        expect(line).not.toContain('bad')
        expect(line).not.toContain('203.0.113.77')
      }
    } finally {
      delete env.TALARIA_WEB_TRUST_FORWARDED_FOR
      delete env.TALARIA_WEB_TRUSTED_PROXY_CIDRS
    }
  })
})

describe('per-request costs (TAL-1727)', () => {
  const localConfig = (params: { config_path: string }) => ({ path: params.config_path, exists: true, config: { terminal: { backend: 'local' } } })

  it('an unchanged config costs API requests a peek, never a cloning read', async () => {
    const sidecar = new FakeSidecar()
    sidecar.respond('config.get', localConfig)
    const s = await bootTestServer({ sidecar })
    try {
      writeFileSync(join(s.state, 'config.yaml'), '# seed\n')
      await s.deps.agentConfig.read(s.state)
      // The auth gate's first request loads the OIDC settings once; that cache has its own owner.
      await s.get('/api/sessions')
      const read = vi.spyOn(s.deps.agentConfig, 'read')
      const peek = vi.spyOn(s.deps.agentConfig, 'peek')
      for (let n = 0; n < 100; n += 1) expect((await s.get('/api/sessions')).status).toBe(200)
      expect(read).not.toHaveBeenCalled()
      expect(peek).toHaveBeenCalled()
    } finally {
      await s.close()
    }
  })

  it('an edited config settles before the next API request reaches its gates, so that request is served', async () => {
    const sidecar = new FakeSidecar()
    sidecar.respond('config.get', localConfig)
    const s = await bootTestServer({ sidecar })
    const post = (path: string, body: unknown) => s.get(path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
    try {
      const config = join(s.state, 'config.yaml')
      writeFileSync(config, '# seed\n')
      await s.deps.agentConfig.read(s.state)
      const { session } = (await (await post('/api/session/new', {})).json()) as { session: { session_id: string } }
      // A real RPC takes real time; an instant answer would land before the gate even if nothing waited for it.
      sidecar.respond('config.get', async (params) => { await new Promise((landed) => setTimeout(landed, 50)); return localConfig(params) })
      writeFileSync(config, '# edited\n')
      expect((await post('/api/file/path', { session_id: session.session_id, path: '.' })).status).toBe(200)
    } finally {
      await s.close()
    }
  })

  it('validates the CSP extras once per app and sends the same policy bytes', async () => {
    const s = await bootTestServer({ env: { TALARIA_WEB_CSP_CONNECT_EXTRA: 'https://api.example:8443 wss://*.relay.example', TALARIA_WEB_CSP_FRAME_EXTRA: 'not-a-source' } })
    try {
      const responses = [await s.get('/health'), await s.get('/health'), await s.get('/api/sessions')]
      expect(s.logs.filter((line) => line.includes('Ignoring invalid TALARIA_WEB_CSP_FRAME_EXTRA'))).toHaveLength(1)
      const policy = (frameAncestors: string) => `default-src 'self' https://*.cloudflareaccess.com; object-src 'none'; frame-ancestors ${frameAncestors}; script-src 'self' https://static.cloudflareinsights.com; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: https: blob:; connect-src 'self' http://127.0.0.1:* http://localhost:* http://ipc.localhost https://127.0.0.1:* https://localhost:* ws://127.0.0.1:* ws://localhost:* blob: https://api.example:8443 wss://*.relay.example; frame-src 'self'; manifest-src 'self' https://*.cloudflareaccess.com; base-uri 'self'; form-action 'self'`
      for (const res of responses) {
        expect(res.headers.get('content-security-policy')).toBe(policy("'none'"))
        expect(res.headers.get('content-security-policy-report-only')).toBe(`${policy("'none'")}; report-uri /api/csp-report; report-to csp-endpoint`)
      }
    } finally {
      await s.close()
    }
  })

  it('serves the favicon from the asset cache: one read, then a 304, then 404 once it is gone', async () => {
    const root = tempDir('talaria-favicon-')
    mkdirSync(join(root, 'brand'))
    const icon = join(root, 'brand', 'favicon.ico')
    // A fixed size and mtime keep the file's signature, so only a re-read could serve the replaced bytes.
    const place = (bytes: string) => { writeFileSync(icon, bytes); utimesSync(icon, 1_700_000_000, 1_700_000_000) }
    place('icon-a')
    const s = await bootTestServer({ deps: (deps) => { deps.staticFiles = new AssetCache(root) } })
    try {
      const first = await s.get('/favicon.ico')
      expect(first.status).toBe(200)
      expect(first.headers.get('content-type')).toBe('image/x-icon')
      expect(first.headers.get('cache-control')).toBe('public, max-age=86400')
      const etag = first.headers.get('etag')
      expect(String(etag)).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/)
      expect(await first.text()).toBe('icon-a')
      place('icon-b')
      expect(await (await s.get('/favicon.ico')).text()).toBe('icon-a')
      const revalidated = await s.get('/favicon.ico', { headers: { 'if-none-match': etag! } })
      expect(revalidated.status).toBe(304)
      expect(revalidated.headers.get('etag')).toBe(etag)
      rmSync(icon)
      expect((await s.get('/favicon.ico')).status).toBe(404)
    } finally {
      await s.close()
    }
  })
})

describe('password login: CSRF exemption and attempt persistence', () => {
  useJsonStorage()
  let s: TestServer
  const PASSWORD = 'correct horse battery'
  beforeAll(async () => { s = await bootTestServer({ env: { TALARIA_WEB_PASSWORD: PASSWORD, TALARIA_WEB_MAX_SSE_CLIENTS: '2' } }) })
  afterAll(() => s.close())

  it('the login route ignores a hostile Origin and needs no CSRF token', async () => {
    const res = await post(s, '/api/auth/login', { password: PASSWORD }, { origin: 'https://evil.example', host: s.base.replace('http://', '') })
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({ ok: true, redirect_path: '/' })
  })

  it('the attempt window persists on disk and a fresh store still rate-limits the address', async () => {
    for (let i = 0; i < 5; i += 1) await post(s, '/api/auth/login', { password: 'wrong' })
    expect((await post(s, '/api/auth/login', { password: PASSWORD })).status).toBe(429)
    await s.deps.auth.flushPersistence()
    const reloaded = (await initializeStore(new AuthStore({ documents: new JsonDocuments(s.state), env: s.deps.config.env, settings: s.deps.settings })))
    expect(reloaded.checkLoginRate('127.0.0.1')).toBe(false)
    s.deps.auth.clearLoginAttempts('127.0.0.1')
    await s.deps.auth.flushPersistence()
    expect((await initializeStore(new AuthStore({ documents: new JsonDocuments(s.state), env: s.deps.config.env, settings: s.deps.settings }))).checkLoginRate('127.0.0.1')).toBe(true)
  })
})

describe('auth persistence off the request path', () => {
  useJsonStorage()
  let s: TestServer
  const PASSWORD = 'correct horse battery'
  beforeAll(async () => { s = await bootTestServer({ env: { TALARIA_WEB_PASSWORD: PASSWORD } }) })
  afterAll(() => s.close())

  it('answers login, the new session, and unrelated requests while the sessions write is held pending', async () => {
    let open!: () => void
    const gate = new Promise<void>((resolve) => { open = resolve })
    const land = s.deps.auth.persistWrite
    const held: string[] = []
    s.deps.auth.persistWrite = async (file, text) => { held.push(join(s.state, file === 'sessions' ? '.sessions.json' : '.login_attempts.json')); await gate; await land(file, text) }
    try {
      const login = await post(s, '/api/auth/login', { password: PASSWORD })
      expect(login.status).toBe(200)
      const cookie = cookieHeader(login.headers.getSetCookie(), 'hermes_session') ?? ''
      expect((await json(await s.get('/api/auth/status', { headers: { cookie } }))).logged_in).toBe(true)
      expect((await s.get('/health')).status).toBe(200)
      const sessionsFile = join(s.state, '.sessions.json')
      // The login reserves a rate-limit attempt before hashing and releases it on success (TAL-523).
      expect(held.toSorted()).toEqual([join(s.state, '.login_attempts.json'), sessionsFile])
      expect(existsSync(sessionsFile)).toBe(false)
      open()
      await s.deps.auth.flushPersistence()
      expect(Object.keys(JSON.parse(readFileSync(sessionsFile, 'utf8')) as object)).toEqual([AuthStore.tokenFromCookieValue(cookie.split('=')[1])])
    } finally {
      open()
      s.deps.auth.persistWrite = land
    }
  })

  it('answers logout only after the revoked session is on disk', async () => {
    const login = await post(s, '/api/auth/login', { password: PASSWORD })
    const cookie = cookieHeader(login.headers.getSetCookie(), 'hermes_session') ?? ''
    const token = AuthStore.tokenFromCookieValue(cookie.split('=')[1]) ?? ''
    await s.deps.auth.flushPersistence()
    let open!: () => void
    const gate = new Promise<void>((resolve) => { open = resolve })
    const land = s.deps.auth.persistWrite
    let entered!: () => void
    const held = new Promise<void>((resolve) => { entered = resolve })
    s.deps.auth.persistWrite = async (file, text) => { entered(); await gate; await land(file, text) }
    try {
      let answered = false
      const logout = s.get('/api/auth/logout', { method: 'POST', headers: { cookie } }).then((res) => { answered = true; return res })
      // The revocation's write is held; a full request round trip after it lets a logout that did not wait answer first.
      await held
      expect((await s.get('/health')).status).toBe(200)
      expect(answered).toBe(false)
      open()
      expect((await logout).status).toBe(200)
      expect(JSON.parse(readFileSync(join(s.state, '.sessions.json'), 'utf8'))).not.toHaveProperty(token)
    } finally {
      open()
      s.deps.auth.persistWrite = land
    }
  })
})

it.each(['server', 'file'] as const)('shutdown respects %s ownership of all state.db workers', async (owner) => {
  const { s, db } = await bootOwnerAttachment(owner === 'server' ? { serverOwnsStateDbWorkers: true } : {})
  const path = join(s.state, 'state.db')
  const postMessage = vi.spyOn(Worker.prototype, 'postMessage')
  let workers: Worker[]
  try {
    await Promise.all([
      readImportableAgentSessionRowsAsync(path),
      stateDbSessionSourcesAsync(path, [sid]),
      stateDbSessionReadAsync([], 'stateDbSessionMessages', path, sid),
    ])
    workers = [...new Set(postMessage.mock.contexts as Worker[])]
    expect(workers).toHaveLength(3)
    for (const worker of workers) expect(worker.threadId).toBeGreaterThan(0)
  } finally {
    postMessage.mockRestore()
    db.close()
    await s.close()
  }
  for (const worker of workers) {
    if (owner === 'server') expect(worker.threadId).toBe(-1)
    else expect(worker.threadId).toBeGreaterThan(0)
  }
})

describe('orderly shutdown lands write-behind auth state', () => {
  useJsonStorage()
  const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const

  it.each(SIGNALS)('%s exits only after the pending session write lands', async (signal) => {
    let token = ''
    let landedAtExit: boolean | null = null
    const sessionsFile = (): string => join(s.state, '.sessions.json')
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { landedAtExit ??= existsSync(sessionsFile()) && token in (JSON.parse(readFileSync(sessionsFile(), 'utf8')) as object) }) as never)
    const before = new Map(SIGNALS.map((name) => [name, process.listeners(name)]))
    const s = await bootTestServer({ env: { TALARIA_WEB_PASSWORD: 'correct horse battery' }, signals: true })
    let open!: () => void
    const gate = new Promise<void>((resolve) => { open = resolve })
    const land = s.deps.auth.persistWrite
    s.deps.auth.persistWrite = async (file, text) => { await gate; await land(file, text) }
    const flushing = vi.spyOn(s.deps.auth, 'flushPersistence')
    try {
      token = AuthStore.tokenFromCookieValue(s.deps.auth.createSession({ authType: 'password' })) ?? ''
      process.emit(signal, signal)
      // The shutdown has reached the auth step while the session write is held.
      await vi.waitFor(() => { expect(flushing).toHaveBeenCalled() })
      expect(exit).not.toHaveBeenCalled()
      open()
      await vi.waitFor(() => { expect(exit).toHaveBeenCalledWith(0) })
      expect(landedAtExit).toBe(true)
      expect(JSON.parse(readFileSync(sessionsFile(), 'utf8'))).toHaveProperty(token)
    } finally {
      open()
      exit.mockRestore()
      for (const name of SIGNALS) for (const listener of process.listeners(name)) if (!before.get(name)?.includes(listener)) process.off(name, listener)
      await s.close()
    }
  })

  it('a failed shutdown step still lands the pending session write, logs it, and exits non-zero', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    const before = new Map(SIGNALS.map((name) => [name, process.listeners(name)]))
    const s = await bootTestServer({ env: { TALARIA_WEB_PASSWORD: 'correct horse battery' }, signals: true })
    vi.spyOn(s.deps.hygiene, 'stop').mockRejectedValue(new Error('synthetic sweep failure'))
    try {
      const token = AuthStore.tokenFromCookieValue(s.deps.auth.createSession({ authType: 'password' })) ?? ''
      process.emit('SIGTERM', 'SIGTERM')
      process.emit('SIGTERM', 'SIGTERM')
      await vi.waitFor(() => { expect(exit).toHaveBeenCalledWith(1) })
      expect(exit).toHaveBeenCalledTimes(1)
      expect(JSON.parse(readFileSync(join(s.state, '.sessions.json'), 'utf8'))).toHaveProperty(token)
      expect(s.logs).toContain('[webui] shutdown: retention sweep failed: synthetic sweep failure')
      expect(s.logs).toContain('[webui] shutdown failed: shutdown incomplete: retention sweep')
    } finally {
      exit.mockRestore()
      for (const name of SIGNALS) for (const listener of process.listeners(name)) if (!before.get(name)?.includes(listener)) process.off(name, listener)
      await s.close().catch(() => undefined)
    }
  })
})

describe('authenticated stream budget', () => {
  useJsonStorage()
  let s: TestServer
  // Python keyed the per-client SSE budget by the reconciled trusted-auth username, else the peer address.
  beforeAll(async () => { s = await bootTestServer({ env: { TALARIA_WEB_TRUSTED_AUTH_HEADER: 'X-Test-Identity', TALARIA_WEB_MAX_SSE_CLIENTS: '2' } }) })
  afterAll(() => s.close())

  it('a third stream for one identity answers 503 while another identity still opens one', async () => {
    const alice = 'alice'
    const bob = 'bob'
    const controllers: AbortController[] = []
    const open = async (identity: string): Promise<Response> => { const c = new AbortController(); controllers.push(c); return fetch(`${s.base}/api/sessions/events`, { headers: { 'x-test-identity': identity }, signal: c.signal }) }
    try {
      const a1 = await open(alice)
      const a2 = await open(alice)
      const a3 = await open(alice)
      const b1 = await open(bob)
      expect([a1.status, a2.status, a3.status, b1.status]).toEqual([200, 200, 503, 200])
      expect(await a3.json()).toMatchObject({ condition: 'client_stream_limit' })
      expect((await s.get('/health')).status).toBe(200)
    } finally {
      for (const c of controllers) c.abort()
    }
  })
})

describe('storage full (TAL-2716)', () => {
  const STORAGE_FULL = { error: 'Storage on the server is full. Free up space on the server, then try again.', condition: 'storage_full' }
  const osError = (code: string): Error => Object.assign(new Error(`${code}: synthetic write failure`), { code })
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  it.each([
    ['ENOSPC', osError('ENOSPC')],
    ['EDQUOT', osError('EDQUOT')],
    ['ENOSPC as a cause', new Error('session save failed', { cause: osError('ENOSPC') })],
  ])('a procedure whose write fails with %s answers 507', async (_name, failure) => {
    vi.spyOn(s.deps.sessionStore, 'newSession').mockRejectedValueOnce(failure)
    const res = await post(s, '/api/session/new', {})
    expect({ status: res.status, body: await json(res) }).toEqual({ status: 507, body: STORAGE_FULL })
  })

  it('a write that fails with SQLITE_FULL on the SQLite backend answers 507 (TAL-3249)', async () => {
    let storage: SqliteStorage | undefined
    const sqlite = await bootTestServer({ env: { TALARIA_STORAGE: 'sqlite' }, storage: async (config) => { const backend = await createStorage(config); if (backend instanceof SqliteStorage) storage = backend; return backend } })
    try {
      // SQLite raises the cap to the database's current size, so the first write that needs a new page fails as a full disk does.
      storage?.db.db.exec('PRAGMA max_page_count = 1')
      let res = await post(sqlite, '/api/projects/create', { name: 'Project 0' })
      for (let created = 1; res.status === 200 && created < 64; created += 1) res = await post(sqlite, '/api/projects/create', { name: `Project ${String(created)}` })
      expect({ status: res.status, body: await json(res) }).toEqual({ status: 507, body: STORAGE_FULL })
    } finally { await sqlite.close() }
  })

  it('a raw route whose handler fails with ENOSPC answers 507', async () => {
    vi.spyOn(s.deps.screens, 'handle').mockRejectedValueOnce(osError('ENOSPC'))
    const res = await s.get('/api/screen/ws')
    expect({ status: res.status, body: await json(res) }).toEqual({ status: 507, body: STORAGE_FULL })
  })

  it('a groups procedure that fails with ENOSPC answers 507, not 503', async () => {
    vi.spyOn(s.deps.groups, 'catalog').mockRejectedValueOnce(osError('ENOSPC'))
    const res = await s.get('/api/groups')
    expect({ status: res.status, body: await json(res) }).toEqual({ status: 507, body: STORAGE_FULL })
  })

  const newSession = async (): Promise<string> => String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
  const upload = (path: string, sid: string, filename: string): Promise<Response> => s.get(path, {
    method: 'POST',
    body: ['--b', 'Content-Disposition: form-data; name="session_id"', '', sid, '--b', `Content-Disposition: form-data; name="file"; filename="${filename}"`, 'Content-Type: application/octet-stream', '', 'synthetic', '--b--', ''].join('\r\n'),
    headers: { 'content-type': 'multipart/form-data; boundary=b' },
  })

  // `file-save.test.ts` fails the real destination create for `/api/upload`; extraction has no such seam.
  it('/api/upload/extract that fails with ENOSPC answers 507, not 500', async () => {
    const sid = await newSession()
    vi.spyOn(s.deps.uploads, 'extract').mockRejectedValueOnce(osError('ENOSPC'))
    const res = await upload('/api/upload/extract', sid, 'bundle.zip')
    expect({ status: res.status, body: await json(res) }).toEqual({ status: 507, body: STORAGE_FULL })
  })

  it('a git procedure that fails with ENOSPC answers 507, not 500', async () => {
    const sid = await newSession()
    const session = await s.deps.sessionStore.get(sid)
    Object.assign(session, { worktree_path: join(s.state, 'wt-full') })
    await s.deps.sessionStore.save(session)
    vi.spyOn(s.deps.git, 'removeWorktreeExclusive').mockRejectedValueOnce(osError('ENOSPC'))
    const res = await post(s, '/api/session/worktree/remove', { session_id: sid })
    expect({ status: res.status, body: await json(res) }).toEqual({ status: 507, body: STORAGE_FULL })
  })
})
