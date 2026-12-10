/** Public share snapshots embed only images read through the anchored walk from an allowed root. */
import { chmodSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Session } from './session.js'
import { buildShareSnapshot, embedShareMedia, shareMediaPaths } from './shares.js'
import { LocalBlobStore } from './storage/blobs.js'
import { tempDir } from '../test/temp-dir.js'

/** One-shot hook: right after `fstatSync` samples the armed file's inode, append `bytes` to that same file. */
const grow = vi.hoisted(() => ({ path: '', ino: 0, bytes: 0 }))
/** One-shot hook run before the next `openSync`, i.e. immediately before the anchored walk acquires its root. */
const beforeOpen = vi.hoisted(() => ({ hook: null as (() => void) | null }))
/** `statSync` of the armed path fails with `code`; `open` tracks every descriptor the module opens and has not closed. */
const fault = vi.hoisted(() => ({ path: '', code: '', open: new Set<number>() }))
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const statSync = ((...args: Parameters<typeof fs.statSync>) => {
    if (fault.path && args[0] === fault.path) throw Object.assign(new Error(`${fault.code}: injected, stat '${fault.path}'`), { code: fault.code })
    return fs.statSync(...args)
  }) as typeof fs.statSync
  const openSync = ((...args: Parameters<typeof fs.openSync>) => {
    const hook = beforeOpen.hook
    beforeOpen.hook = null
    hook?.()
    const fd = fs.openSync(...args)
    fault.open.add(fd)
    return fd
  }) as typeof fs.openSync
  const closeSync = ((fd: number) => {
    fault.open.delete(fd)
    fs.closeSync(fd)
  }) as typeof fs.closeSync
  const fstatSync = ((...args: Parameters<typeof fs.fstatSync>) => {
    const st = fs.fstatSync(...args)
    if (grow.path && st?.ino === grow.ino) {
      fs.appendFileSync(grow.path, Buffer.alloc(grow.bytes, 0))
      grow.path = ''
    }
    return st
  }) as typeof fs.fstatSync
  return { ...fs, fstatSync, statSync, openSync, closeSync }
})

const SHARE_EMBED_MAX_BYTES = 512 * 1024

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 1)])

describe('embedShareMedia', () => {
  let root = ''
  let outside = ''
  beforeAll(() => {
    root = realpathSync(tempDir('share-root-'))
    outside = realpathSync(tempDir('share-outside-'))
    writeFileSync(join(root, 'inside.png'), png)
    writeFileSync(join(outside, 'private.png'), png)
    symlinkSync(join(outside, 'private.png'), join(root, 'leaf-link.png'))
    mkdirSync(join(root, 'sub'))
    symlinkSync(outside, join(root, 'dir-link'))
    writeFileSync(join(root, 'sub', 'not-an-image.png'), 'text')
    linkSync(join(outside, 'private.png'), join(root, 'hard-link.png'))
  })

  it('embeds a real image under the root and omits symlinked leaves, symlinked parents, hard links, absolute outside paths, and fakes', () => {
    const embed = (ref: string): string => embedShareMedia(`see MEDIA:${ref} here`, [root], root)
    expect(embed('inside.png')).toMatch(/<img src="data:image\/png;base64,/)
    expect(embed(join(root, 'inside.png'))).toMatch(/<img src="data:image\/png;base64,/)
    for (const ref of ['leaf-link.png', 'dir-link/private.png', 'hard-link.png', join(outside, 'private.png'), 'sub/not-an-image.png', '../private.png']) {
      expect(embed(ref), ref).toContain('Local attachment omitted')
      expect(embed(ref), ref).not.toContain('base64')
    }
  })

  it('omits an image that grows past the cap after its size is sampled, and still embeds one exactly at the cap', () => {
    writeFileSync(join(root, 'grows.png'), png)
    Object.assign(grow, { path: join(root, 'grows.png'), ino: statSync(join(root, 'grows.png')).ino, bytes: SHARE_EMBED_MAX_BYTES + 1 })
    const session = new Session({ title: 'Grown', messages: [] }, { workspace: root, model: null })
    const snapshot = buildShareSnapshot(session, [{ role: 'assistant', content: 'see MEDIA:grows.png here' }], { hermesHome: join(root, '.hermes'), attachmentRoot: root, home: root })
    expect(grow.path, 'the hook fired').toBe('')
    expect(statSync(join(root, 'grows.png')).size).toBeGreaterThan(SHARE_EMBED_MAX_BYTES)
    const text = JSON.stringify(snapshot)
    expect(text).toContain('Local attachment omitted')
    expect(text).not.toContain('base64')

    writeFileSync(join(root, 'at-cap.png'), Buffer.concat([png, Buffer.alloc(SHARE_EMBED_MAX_BYTES - png.length, 1)]))
    const atCap = embedShareMedia('MEDIA:at-cap.png', [root], root)
    expect(atCap).toMatch(/<img src="data:image\/png;base64,/)
    expect(Buffer.from(/base64,([^"]+)"/.exec(atCap)![1]!, 'base64').length).toBe(SHARE_EMBED_MAX_BYTES)
  })
})

describe('share attachment reach (TAL-2205)', () => {
  it('embeds the shared session\'s own attachments and workspace images, never another session\'s', () => {
    const home = realpathSync(tempDir('share-reach-'))
    const attachments = join(home, '.hermes', 'webui', 'attachments')
    const workspace = join(home, 'ws')
    const image = (path: string, marker: string): string => {
      mkdirSync(dirname(path), { recursive: true })
      const bytes = Buffer.concat([png, Buffer.from(marker)])
      writeFileSync(path, bytes)
      return bytes.toString('base64')
    }
    const own = image(join(attachments, 'session-a', 'image.png'), 'synthetic-session-a')
    const other = image(join(attachments, 'session-b', 'image.png'), 'synthetic-session-b')
    const chart = image(join(workspace, 'chart.png'), 'synthetic-workspace')
    const session = new Session({ session_id: 'session-a', title: 'Reach', messages: [] }, { workspace, model: null })
    const refs = ['~/.hermes/webui/attachments/session-b/image.png', join(attachments, 'session-b', 'image.png'), join(attachments, 'session-a', 'image.png'), 'chart.png']
    const rows = refs.map((ref, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `see MEDIA:${ref} here` }))
    const text = JSON.stringify(buildShareSnapshot(session, rows, { hermesHome: join(home, '.hermes'), attachmentRoot: attachments, home }))
    expect(text).not.toContain(other)
    expect(text.match(/Local attachment omitted/g)).toHaveLength(2)
    expect(text).toContain(own)
    expect(text).toContain(chart)
  })
})

describe('buildShareSnapshot lookup failures', () => {
  // The later namesake carries its own marker bytes, so any embed of it is visible in the snapshot.
  const namesake = Buffer.concat([png, Buffer.from('TAL1604-LATER-NAMESAKE-BYTES')])
  const namesakeB64 = namesake.toString('base64')
  let workspace = ''
  let attachments = ''
  beforeAll(() => {
    workspace = realpathSync(tempDir('share-ws-'))
    attachments = realpathSync(tempDir('share-att-'))
    mkdirSync(join(workspace, 'sub'))
    writeFileSync(join(workspace, 'sub', 'image.png'), png)
    // TAL-2205: the later root is the shared session's own attachment folder.
    mkdirSync(join(attachments, 'lookup', 'sub'), { recursive: true })
    writeFileSync(join(attachments, 'lookup', 'sub', 'image.png'), namesake)
    writeFileSync(join(attachments, 'lookup', 'only-later.png'), namesake)
  })
  afterAll(() => {
    Object.assign(fault, { path: '', code: '' })
  })
  const share = (ref: string): string => {
    fault.open.clear()
    const snapshot = buildShareSnapshot(new Session({ session_id: 'lookup', title: 'Lookup', messages: [] }, { workspace, model: null }), [{ role: 'assistant', content: `see MEDIA:${ref} here` }], { hermesHome: join(workspace, '.hermes'), attachmentRoot: attachments, home: workspace })
    expect([...fault.open], 'every opened descriptor is closed').toEqual([])
    return JSON.stringify(snapshot)
  }

  it.each(['EACCES', 'EPERM', 'EMFILE', 'EIO', 'ESTALE', 'ELOOP'])('omits the image instead of embedding a later namesake when the first-root lookup fails with %s', (code) => {
    Object.assign(fault, { path: join(workspace, 'sub', 'image.png'), code })
    try {
      const text = share('sub/image.png')
      expect(text).toContain('Local attachment omitted')
      expect(text).not.toContain(namesakeB64)
      expect(text).not.toContain('base64')
    } finally {
      Object.assign(fault, { path: '', code: '' })
    }
  })

  it.each(['ENOENT', 'ENOTDIR'])('still tries the later root when the first-root candidate is absent (%s)', (code) => {
    Object.assign(fault, { path: join(workspace, 'sub', 'image.png'), code })
    try {
      expect(share('sub/image.png')).toContain(namesakeB64)
    } finally {
      Object.assign(fault, { path: '', code: '' })
    }
  })

  it('embeds a later-root image when no first-root file exists, and the first-root file when it is readable', () => {
    expect(share('only-later.png')).toContain(namesakeB64)
    const text = share('sub/image.png')
    expect(text).toContain(png.toString('base64'))
    expect(text).not.toContain(namesakeB64)
  })

  it('omits the image when its real first-root directory is unreadable', { skip: process.getuid?.() === 0 }, () => {
    chmodSync(join(workspace, 'sub'), 0o000)
    try {
      const text = share('sub/image.png')
      expect(text).toContain('Local attachment omitted')
      expect(text).not.toContain(namesakeB64)
    } finally {
      chmodSync(join(workspace, 'sub'), 0o755)
    }
  })
})

describe('buildShareSnapshot inline data', () => {
  // Synthetic private bytes behind a valid PNG header: the credential redactor cannot read them once encoded.
  const secret = Buffer.concat([png.subarray(0, 8), Buffer.from('TAL1600-SYNTHETIC-PRIVATE-BYTES-'.repeat(4))])
  const payload = secret.toString('base64')
  const urlEncoded = encodeURIComponent(`<svg>${secret.toString('latin1')}</svg>`)
  // Any 24-character window of a payload is enough to prove it did not survive.
  const leaks = (text: string, value: string): boolean => {
    for (let i = 0; i + 24 <= value.length; i += 8) if (text.includes(value.slice(i, i + 24))) return true
    return false
  }
  let root = ''
  beforeAll(() => {
    root = realpathSync(tempDir('share-inline-'))
    writeFileSync(join(root, 'chart.png'), png)
  })
  const snapshot = (content: string, title = 'Inline data') => buildShareSnapshot(
    new Session({ title, messages: [] }, { workspace: root, model: null }),
    [{ role: 'user', content }],
    { hermesHome: join(root, '.hermes'), attachmentRoot: root, home: root },
  )

  const supplied = [
    `![x](data:image/png;base64,${payload})`,
    `![x](  <data:image/png;base64,${payload}> "a title")`,
    `![x](data:image/png;base64,\n${payload})`,
    `<img src="data:image/png;base64,${payload}">`,
    `<IMG SRC='DATA:IMAGE/PNG;BASE64,${payload}'>`,
    `<img src=data:image/png;base64,${payload}>`,
    `&lt;img src="data:image/png;base64,${payload}"&gt;`,
    `&LT;img alt="x" src="data:image/png;base64\n,${payload}"&GT;`,
    `<img src="https://example.com/a.png" alt="data:image/png;base64\n,${payload}">`,
    `<img title="x" src="data:image/png;base64\n,${payload}">`,
    `<img alt="a<b" src="data:image/png;base64\n,${payload}">`,
    `<img src="data:image/svg+xml,${urlEncoded}">`,
    `[open](data:text/html;base64,${payload})`,
    `plain data:text/plain;base64,${payload} in prose`,
    `[ref]: data:application/octet-stream;base64,${payload}`,
    `MEDIA:data:image/png;base64,${payload} trailing`,
    `\`data:;base64,${payload}\``,
  ]

  it.each(supplied)('never publishes content-supplied data bytes: %s', (content) => {
    const text = JSON.stringify(snapshot(`before ${content} after`))
    expect(leaks(text, payload), text).toBe(false)
    expect(leaks(text, urlEncoded), text).toBe(false)
    expect(text).toContain('attachment omitted from public share')
    expect(text).toContain('before ')
  })

  it('never publishes data bytes from the share title', () => {
    const shared = snapshot('hello', `Look data:image/png;base64,${payload} ![x](data:image/png;base64,${payload})`)
    expect(leaks(shared.title, payload), shared.title).toBe(false)
    expect(shared.title).toContain('Look ')
  })

  it('keeps ordinary prose and server-embedded local images, and links remote images (TAL-2199)', () => {
    const prose = ['metadata: rows', 'data: 5 rows', 'the data:key,value pair', 'an image of an img tag']
    const content = [...prose, '![chart](https://example.com/c.png)', '<img src="https://example.com/a.png" alt="metadata: x">', 'MEDIA:chart.png'].join('\n')
    const [message] = snapshot(content).messages
    const text = String(message!.content)
    for (const kept of prose) expect(text).toContain(kept)
    expect(text).toContain('[chart](https://example.com/c.png)')
    expect(text).toContain('[metadata: x](https://example.com/a.png)')
    expect(text).not.toMatch(/!\[chart\]|<img src="https/)
    expect(text).toMatch(/<img src="data:image\/png;base64,[^"]+" class="msg-media-img" alt="chart.png"/)
    expect(text).not.toContain('MEDIA:')
  })

  it('still masks local paths and drops tool output and reasoning around the scrub', () => {
    const shared = buildShareSnapshot(new Session({ title: 'Mixed', messages: [] }, { workspace: root, model: null }), [
      { role: 'user', content: `see ${join(root, 'notes.txt')} and data:image/png;base64,${payload}` },
      { role: 'tool', content: 'TAL1600-TOOL-OUTPUT' },
      { role: 'assistant', content: '<think>TAL1600-REASONING</think>The answer.', reasoning: 'TAL1600-REASONING-FIELD' },
    ], { hermesHome: join(root, '.hermes'), attachmentRoot: root, home: root })
    const text = JSON.stringify(shared)
    expect(text).not.toContain(root)
    expect(text).toContain('[redacted-path]')
    expect(leaks(text, payload)).toBe(false)
    expect(text).not.toContain('TAL1600-TOOL-OUTPUT')
    expect(text).not.toContain('TAL1600-REASONING')
    expect(text).toContain('The answer.')
  })

  it('publishes neither the text nor the media of a hidden row, whatever its role', () => {
    const rows = [
      { role: 'user', content: 'Visible question' },
      { role: 'assistant', content: 'TAL1946-HIDDEN-ASSISTANT MEDIA:hidden-assistant.png', display_kind: 'hidden' },
      { role: 'user', content: [{ type: 'text', text: 'TAL1946-HIDDEN-USER MEDIA:hidden-user.png' }], display_kind: 'hidden' },
      { role: 'assistant', content: 'Rewritten. MEDIA:chart.png' },
    ]
    expect(shareMediaPaths(rows, [root], root, root)).toEqual([join(root, 'chart.png')])
    const shared = buildShareSnapshot(new Session({ title: 'Held', messages: [] }, { workspace: root, model: null }), rows, { hermesHome: join(root, '.hermes'), attachmentRoot: root, home: root })
    expect(shared.message_count).toBe(2)
    expect(shared.messages.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(JSON.stringify(shared)).not.toContain('TAL1946-HIDDEN')
    expect(shared.messages[1]?.content).toContain('Rewritten.')
  })

  it('stays linear on long malformed repeated input', () => {
    const inputs = (n: number): string[] => [
      '<img '.repeat(n), '&lt;img '.repeat(n), '![x](data:a '.repeat(n), '![x](data:image/'.repeat(n), '![' + ' '.repeat(n * 5),
      '![x](' + ' '.repeat(n * 5), 'data:' + 'a'.repeat(n * 5), `<img alt="${'data: '.repeat(n)}`, `<img ${'alt="x '.repeat(n)}>`,
      'MEDIA:data:'.repeat(n), `${'<img '.repeat(n)}>`, `${'![x](data:image/'.repeat(n)})`,
    ]
    // This thread's CPU time in milliseconds, compared between a full and a quarter-size input: a linear scan grows about
    // four times, a quadratic one about sixteen, whatever the host's speed (the TAL-1834 pattern in redact.test.ts).
    const cost = (content: string): number => {
      const started = process.threadCpuUsage()
      snapshot(content)
      const { user, system } = process.threadCpuUsage(started)
      return (user + system) / 1000
    }
    const quarters = inputs(10_000)
    inputs(40_000).forEach((content, i) => {
      const label = content.slice(0, 40)
      const quarterCost = cost(quarters[i]!)
      expect(cost(content), label).toBeLessThan(8 * quarterCost + 100)
    })
  })
})

describe('public share root acquisition', () => {
  let base = ''
  const inside = Buffer.concat([png, Buffer.from('synthetic-inside')])
  const outsidePrivate = Buffer.concat([png, Buffer.from('synthetic-outside-private')])
  beforeAll(() => { base = realpathSync(tempDir('share-acquire-')) })

  /** `<base>/<case>/anc/ws/pic.png` is the approved image; `<base>/<case>/evil/ws/pic.png` mirrors it outside every root, and `evil/ws/swap/pic.png` mirrors the session's attachment folder. */
  function layout(name: string): { dir: string; ws: string; attach: string } {
    const dir = join(base, name)
    mkdirSync(join(dir, 'anc', 'ws', 'sub'), { recursive: true })
    mkdirSync(join(dir, 'evil', 'ws', 'sub'), { recursive: true })
    mkdirSync(join(dir, 'evil', 'ws', 'swap'))
    mkdirSync(join(dir, 'attach'))
    writeFileSync(join(dir, 'anc', 'ws', 'pic.png'), inside)
    writeFileSync(join(dir, 'anc', 'ws', 'sub', 'pic.png'), inside)
    writeFileSync(join(dir, 'evil', 'ws', 'pic.png'), outsidePrivate)
    writeFileSync(join(dir, 'evil', 'ws', 'sub', 'pic.png'), outsidePrivate)
    writeFileSync(join(dir, 'evil', 'ws', 'swap', 'pic.png'), outsidePrivate)
    return { dir, ws: join(dir, 'anc', 'ws'), attach: join(dir, 'attach') }
  }

  function snapshotText(ws: string, attach: string, ref: string): string {
    const session = new Session({ session_id: 'swap', title: 'Swap', messages: [] }, { workspace: ws, model: null })
    return JSON.stringify(buildShareSnapshot(session, [{ role: 'assistant', content: `see MEDIA:${ref} here` }], { hermesHome: join(base, '.hermes'), attachmentRoot: attach, home: base }))
  }

  it.each(['planted link', 'symlink loop'])('walks the trusted attachment root without resolving a later %s', (kind) => {
    const { dir, ws, attach } = layout(kind.replaceAll(' ', '-'))
    const blobs = new LocalBlobStore(() => attach)
    const trustedRoot = blobs.attachmentRoot()
    rmSync(attach, { recursive: true })
    symlinkSync(kind === 'symlink loop' ? attach : join(dir, 'evil', 'ws'), attach)
    for (const ref of [join(attach, 'swap', 'pic.png'), join(dir, 'evil', 'ws', 'pic.png'), 'pic.png']) {
      // No workspace fallback: the relative reference can only come from the trusted attachment root.
      const text = snapshotText('', trustedRoot, ref)
      expect.soft(text, ref).toContain('Local attachment omitted')
      expect.soft(text, ref).not.toContain('base64')
    }
    expect(snapshotText(ws, trustedRoot, 'pic.png')).toContain(inside.toString('base64'))
  })

  // Each swap runs after the reference resolved inside the approved root and immediately before the walk opens the root.
  it.each([
    ['an ancestor of the root', 'pic.png', (dir: string) => { renameSync(join(dir, 'anc'), join(dir, 'anc-held')); symlinkSync(join(dir, 'evil'), join(dir, 'anc')) }],
    ['the root itself', 'pic.png', (dir: string) => { renameSync(join(dir, 'anc', 'ws'), join(dir, 'anc', 'ws-held')); symlinkSync(join(dir, 'evil', 'ws'), join(dir, 'anc', 'ws')) }],
    ['a directory below the root', 'sub/pic.png', (dir: string) => { renameSync(join(dir, 'anc', 'ws', 'sub'), join(dir, 'anc', 'ws', 'sub-held')); symlinkSync(join(dir, 'evil', 'ws', 'sub'), join(dir, 'anc', 'ws', 'sub')) }],
  ])('never embeds outside bytes when %s is swapped for a symlink before root acquisition', (name, ref, swap) => {
    const { dir, ws, attach } = layout(name.replaceAll(' ', '-'))
    let fired = false
    beforeOpen.hook = () => { fired = true; swap(dir) }
    const text = snapshotText(ws, attach, ref)
    expect(fired, 'the swap ran before the root was opened').toBe(true)
    expect(text).not.toContain(outsidePrivate.toString('base64'))
    expect(text).toContain('Local attachment omitted')
  })

  it('still embeds the image when nothing was swapped', () => {
    const { ws, attach } = layout('unswapped')
    expect(snapshotText(ws, attach, 'sub/pic.png')).toContain(inside.toString('base64'))
  })

  // Search permission alone suffices to reach a readable image; listing permission on the directories is not required.
  it.each([
    ['below the root', (ws: string) => join(ws, 'locked'), 'locked/pic.png'],
    ['above the root', (ws: string) => ws, 'pic.png'],
  ])('embeds a readable image through a search-only directory %s', (name, lockedDir, ref) => {
    const dir = join(base, `search-only-${name.replaceAll(' ', '-')}`)
    const ws = name === 'above the root' ? join(dir, 'locked', 'ws') : join(dir, 'ws')
    const locked = lockedDir(name === 'above the root' ? join(dir, 'locked') : ws)
    mkdirSync(join(dir, 'attach'), { recursive: true })
    mkdirSync(name === 'above the root' ? ws : locked, { recursive: true })
    const image = name === 'above the root' ? join(ws, 'pic.png') : join(locked, 'pic.png')
    writeFileSync(image, inside, { mode: 0o644 })
    chmodSync(locked, 0o111)
    try {
      expect(readFileSync(image).equals(inside), 'the owner can read the image by pathname').toBe(true)
      expect(snapshotText(ws, join(dir, 'attach'), ref)).toContain(inside.toString('base64'))
    } finally {
      chmodSync(locked, 0o755)
    }
  })

  it('strips Markdown file: links to plain label text without leaking host paths (TAL-3093)', () => {
    const home = realpathSync(tempDir('share-file-links-'))
    const session = new Session({ session_id: 's-share-files', title: 'File Links', messages: [] }, { workspace: join(home, 'ws'), model: null })
    const snapshot = buildShareSnapshot(
      session,
      [{
        role: 'assistant',
        content: 'Read [SOUL.md](file:///Volumes/Data/hermes/home/SOUL.md#L4), [config.yaml][cfg], `[code](file:///secret/a.txt)`, and [docs](https://example.com).\n\n[cfg]: file:///Volumes/Data/hermes/home/config.yaml',
      }],
      { hermesHome: join(home, '.hermes'), attachmentRoot: join(home, 'attach'), home },
    )
    const rawContent = snapshot.messages[0]?.content
    const content = typeof rawContent === 'string' ? rawContent : ''
    expect(content).toContain('Read SOUL.md, config.yaml, `[code](file:///secret/a.txt)`, and [docs](https://example.com).')
    expect(content).not.toContain('Volumes/Data/hermes/home')
    expect(content).not.toContain('[blocked]')
  })
})
