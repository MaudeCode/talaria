import { chmodSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FileAccessErrorSchema, FileAccessSchema } from '@maudecode/talaria-web-contracts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootTestServer, json, post, type TestServer } from '../test/harness.js'

/**
 * TAL-2652: a file's metadata read, its byte routes and the access verdict a client asks for after a media element fails
 * all give one answer, decided by the same resolution and open.
 */
describe('server-owned file access', () => {
  let s: TestServer
  let ws: string
  let sid: string
  const read = (path: string) => s.get(`/api/file?session_id=${sid}&path=${encodeURIComponent(path)}`)
  const raw = (path: string) => `api/file/raw?session_id=${sid}&path=${encodeURIComponent(path)}`
  const media = (path: string) => `./api/media?path=${encodeURIComponent(join(ws, path))}&session_id=${sid}`
  const verdict = async (url: string) => {
    const res = await s.get(`/api/file/access?url=${encodeURIComponent(url)}`)
    expect(res.status).toBe(200)
    return FileAccessSchema.parse(await json(res))
  }
  /** The shared fixture App clients decode (TAL-1133); these tests pin it to the server's own answers. */
  const fixture = JSON.parse(readFileSync(new URL('../../../../../contracts/fixtures/file-access.json', import.meta.url), 'utf8')) as Record<'read_served' | 'read_refused' | 'verdict_served' | 'verdict_refused', unknown>
  const served = fixture.verdict_served
  beforeAll(async () => {
    s = await bootTestServer()
    ws = realpathSync(s.workspace)
    const res = await post(s, '/api/session/new', { workspace: ws })
    sid = String(((await json(res)).session as Record<string, unknown>).session_id)
    writeFileSync(join(ws, 'clip.mp4'), 'these bytes are not a video')
  })
  afterAll(async () => { await s.close() })

  it('serves a file whose bytes no browser can decode, with its download and inline actions', async () => {
    const res = await read('clip.mp4')
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual(fixture.read_served)
    expect((await s.get(`/${raw('clip.mp4')}`)).status).toBe(200)
    expect(await verdict(raw('clip.mp4'))).toEqual(served)
    expect(await verdict(media('clip.mp4'))).toEqual(served)
  })

  it('names a missing file in the read, the raw route and the verdict, and allows no byte action', async () => {
    const res = await read('gone.png')
    expect(res.status).toBe(404)
    expect(FileAccessErrorSchema.parse(await json(res))).toEqual(fixture.read_refused)
    expect((await s.get(`/${raw('gone.png')}`)).status).toBe(404)
    expect(await verdict(raw('gone.png'))).toEqual({ access_error: 'not_found', download_allowed: false, open_allowed: false })
    expect(await verdict(media('gone.png'))).toEqual({ access_error: 'not_found', download_allowed: false, open_allowed: false })
  })

  it('names an unreadable file forbidden everywhere, and serves it again once it is readable', async () => {
    writeFileSync(join(ws, 'locked.png'), 'png')
    chmodSync(join(ws, 'locked.png'), 0o000)
    try {
      const res = await read('locked.png')
      expect(res.status).toBe(403)
      expect(FileAccessErrorSchema.parse(await json(res))).toEqual({ error: 'Permission denied', access_error: 'forbidden', download_allowed: false, open_allowed: false })
      expect((await s.get(`/${raw('locked.png')}`)).status).toBe(403)
      expect(await verdict(raw('locked.png'))).toEqual(fixture.verdict_refused)
      expect(await verdict(media('locked.png'))).toEqual({ access_error: 'forbidden', download_allowed: false, open_allowed: false })
    } finally {
      chmodSync(join(ws, 'locked.png'), 0o644)
    }
    expect(await verdict(raw('locked.png'))).toEqual(served)
  })

  it('reconciles a file removed after its metadata was read', async () => {
    writeFileSync(join(ws, 'moved.png'), 'png')
    expect(await json(await read('moved.png'))).toMatchObject({ download_allowed: true })
    renameSync(join(ws, 'moved.png'), join(ws, 'elsewhere.png'))
    expect((await s.get(`/${raw('moved.png')}`)).status).toBe(404)
    expect(await verdict(raw('moved.png'))).toMatchObject({ access_error: 'not_found', download_allowed: false })
  })

  it('names a media path outside every allowed root forbidden', async () => {
    expect(await verdict(`./api/media?path=${encodeURIComponent('/etc/hosts')}`)).toEqual({ access_error: 'forbidden', download_allowed: false, open_allowed: false })
  })

  it('refuses a URL that is not one of its own byte routes, fetching nothing', async () => {
    for (const url of ['https://example.com/api/media?path=/x.png', '//example.com/api/media?path=/x.png', 'api/sessions', 'api/file/raw/../../api/sessions']) {
      const res = await s.get(`/api/file/access?url=${encodeURIComponent(url)}`)
      expect(res.status, url).toBe(400)
    }
  })
})

describe('server-owned file access without a signed-in user', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer({ env: { TALARIA_WEB_PASSWORD: 'correct horse battery staple' } }) })
  afterAll(async () => { await s.close() })

  it('answers 401 for the read, the byte routes and the verdict, before any file is resolved', async () => {
    for (const path of ['/api/file?session_id=x&path=a.png', '/api/file/raw?session_id=x&path=a.png', '/api/media?path=/tmp/a.png', `/api/file/access?url=${encodeURIComponent('api/file/raw?session_id=x&path=a.png')}`]) {
      const res = await s.get(path)
      expect(res.status, path).toBe(401)
      expect(res.headers.get('content-type'), path).toContain('application/json')
    }
  })
})
