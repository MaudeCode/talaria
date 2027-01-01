/**
 * Tests that read the real production frontend bundle in `web/static/dist`.
 * Kept in Vitest's `built-frontend` project so CI runs them in `server-checks` against `web-build`
 * while the sharded `server` jobs start immediately without waiting for the frontend build (TAL-3642).
 * Every test here fails loudly when `static/dist` is absent.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SpaShell } from './spa.js'
import { bootTestServer, WEB_ROOT, type TestServer } from './test/harness.js'
import { useJsonStorage } from './test/storage.js'

useJsonStorage()

const DIST_DIR = resolve(WEB_ROOT, 'static/dist')

describe('built static/dist shell rendering', () => {
  const shell = new SpaShell(DIST_DIR)

  it('substitutes every placeholder and keeps the build inline-free', () => {
    expect(shell.available()).toBe(true)
    const html = shell.renderShell('/session/abc', { lang: 'de', version: 'v1.2.3' })
    expect(html).not.toMatch(/__BASE_HREF__|__LANG__|__WEBUI_VERSION__/)
    expect(html).toContain('<base href="../">')
    expect(html).toContain('<html lang="de"')
    expect(html).not.toContain('<script>')
    expect(html).not.toMatch(/onload=|onclick=/)
    expect(html).toContain('type="module"')
    expect(html).toContain('src="./assets/')
  })

  it('rejects a bogus lang', () => {
    expect(shell.available()).toBe(true)
    expect(shell.renderShell('/', { lang: '"><script>', version: 'v1' })).toContain('<html lang="en"')
  })
})

describe('SPA shell and static assets (built static/dist)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  it('shell routes render index.html with substituted placeholders', async () => {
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
})

describe('npm package contents', () => {
  it('ships every tree the installed server resolves through the Web root, including the brand assets', () => {
    // `npm pack --dry-run` runs prepack/postpack, so this checks both the copy set and the `files` allowlist.
    const pkg = resolve(import.meta.dirname, '..')
    // A stamped release's What's New payload (TAL-1616) ships beside its release stamp; this checkout has neither.
    const announcement = join(WEB_ROOT, '_whats_new.json')
    const created = !existsSync(announcement)
    if (created) writeFileSync(announcement, readFileSync(join(WEB_ROOT, '..', 'contracts', 'fixtures', 'whats-new.json')))
    let out: string
    const env = { ...process.env }
    delete env.npm_config_ignore_scripts
    try {
      out = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: pkg, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    } finally {
      if (created) rmSync(announcement)
    }
    const files = new Set((JSON.parse(out) as { files: { path: string }[] }[])[0]!.files.map((f) => f.path))
    for (const required of ['LICENSE', 'static/dist/THIRD_PARTY_LICENSES.md', 'static/dist/index.html', 'static/brand/favicon.ico', 'static/brand/brandmark.svg', 'static/brand/favicon-192.png', 'sidecar/agent_dependency.json', 'sidecar/agent_support.json', 'sidecar/agent_importer.json', 'sidecar/talaria_sidecar/__main__.py', 'contract_versions.json', '_whats_new.json']) {
      expect(files.has(required), required).toBe(true)
    }
  })
})
