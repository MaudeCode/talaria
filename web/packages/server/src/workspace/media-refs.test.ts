import { describe, expect, it } from 'vitest'
import { parseFileLinkDestination, projectMediaRefs, stripFileLinks, type MediaRefResolver } from './media-refs.js'

const url = (path: string): string => `api/media?path=${encodeURIComponent(path)}`
/** Serves every absolute path under `/tmp` or `/srv`, as the allow-list would; anything else is refused. */
const resolver = (workspace: string | null = null, served = (p: string) => p.startsWith('/tmp/') || p.startsWith('/srv/')): MediaRefResolver & { asked: string[] } => {
  const asked: string[] = []
  return { workspace, asked, localMedia: (path) => { asked.push(path); return served(path) ? { url: url(path), size: null } : null } }
}
const display = (text: string, r: MediaRefResolver = resolver()): string | null => projectMediaRefs(text, r)?.text ?? null
const A = url('/tmp/a.png')

describe('projectMediaRefs (TAL-186)', () => {
  it('keeps the emphasis, list item, block quote and link around a local Markdown image', () => {
    expect(display('**before ![x](/tmp/a.png) after**')).toBe(`**before ![x](${A}) after**`)
    expect(display('- ![x](/tmp/a.png)')).toBe(`- ![x](${A})`)
    expect(display('> ![x](/tmp/a.png)')).toBe(`> ![x](${A})`)
    expect(display('[![x](/tmp/a.png)](https://example.test)')).toBe(`[![x](${A})](https://example.test)`)
  })

  it('rewrites MEDIA: tokens and bare file URLs in place, inside emphasis, lists and quotes', () => {
    for (const ref of ['MEDIA:/tmp/a.png', 'file:///tmp/a.png']) {
      expect(display(`**${ref}**`)).toBe(`**![a.png](${A})**`)
      expect(display(`- ${ref}`)).toBe(`- ![a.png](${A})`)
      expect(display(`> ${ref}`)).toBe(`> ![a.png](${A})`)
    }
    expect(display('_MEDIA:/tmp/trade_journal.csv_')).toBe(`_[trade\\_journal.csv](${url('/tmp/trade_journal.csv')})_`)
  })

  it('lists every reference in content order with its kind, linking anything that is not a raster image', () => {
    const projected = projectMediaRefs('A MEDIA:/tmp/a.png then MEDIA:/tmp/song.mp3, MEDIA:/tmp/clip.mp4 and file:///tmp/report.pdf\n![data](/tmp/data.zip) MEDIA:/tmp/a.png', resolver())
    expect(projected?.text).toBe(`A ![a.png](${A}) then [song.mp3](${url('/tmp/song.mp3')}), [clip.mp4](${url('/tmp/clip.mp4')}) and [report.pdf](${url('/tmp/report.pdf')})\n[data](${url('/tmp/data.zip')}) ![a.png](${A})`)
    expect(projected?.media).toEqual([
      { url: A, name: 'a.png', mime: 'image/png', kind: 'image', preview: 'image', preview_too_large: false },
      { url: url('/tmp/song.mp3'), name: 'song.mp3', mime: 'audio/mpeg', kind: 'audio', preview: 'audio', preview_too_large: false },
      { url: url('/tmp/clip.mp4'), name: 'clip.mp4', mime: 'video/mp4', kind: 'video', preview: 'video', preview_too_large: false },
      { url: url('/tmp/report.pdf'), name: 'report.pdf', mime: 'application/pdf', kind: 'pdf', preview: 'pdf', preview_too_large: false },
      { url: url('/tmp/data.zip'), name: 'data.zip', mime: 'application/octet-stream', kind: 'file', preview: null, preview_too_large: false },
    ])
  })

  it('keeps sentence punctuation and Markdown delimiters outside a reference', () => {
    expect(display('Open MEDIA:/tmp/result.png, then MEDIA:/tmp/second.webp.')).toBe(`Open ![result.png](${url('/tmp/result.png')}), then ![second.webp](${url('/tmp/second.webp')}).`)
    expect(display('[MEDIA:/tmp/other.jpg]')).toBe(`[![other.jpg](${url('/tmp/other.jpg')})]`)
    expect(display('[view](MEDIA:/tmp/result.png)')).toBe(`[view](${url('/tmp/result.png')})`)
    expect(display('![tok](MEDIA:/tmp/token.png)')).toBe(`![tok](${url('/tmp/token.png')})`)
    expect(display('Created file:///tmp/report.csv, then shared file:///tmp/chart.webp!')).toBe(`Created [report.csv](${url('/tmp/report.csv')}), then shared ![chart.webp](${url('/tmp/chart.webp')})!`)
  })

  it('resolves image destinations: file URLs and percent-encoding decode once, titles drop, workspace paths join', () => {
    const r = resolver('/srv/workspaces/app')
    expect(display('![chart](file:///tmp/reports/Q3%20chart.png)', r)).toBe(`![chart](${url('/tmp/reports/Q3 chart.png')})`)
    expect(display('![shot](/tmp/final%20shot%20%28v2%29.png "Title")', r)).toBe(`![shot](${url('/tmp/final shot (v2).png')})`)
    expect(display('![](</tmp/shots/final shot.png>)', r)).toBe(`![final shot.png](${url('/tmp/shots/final shot.png')})`)
    expect(display('![Build \\[1\\] (final)](/tmp/build(1)/shot.png)', r)).toBe(`![Build \\[1\\] (final)](${url('/tmp/build(1)/shot.png')})`)
    expect(display('![a](./shots/login.png) ![b](../other/x.png) ![c](./../other/../app/y.png)', r)).toBe(`![a](${url('/srv/workspaces/app/shots/login.png')}) ![b](${url('/srv/workspaces/other/x.png')}) ![c](${url('/srv/workspaces/app/y.png')})`)
    // TAL-2363: a plain relative destination joins the workspace like `./`.
    expect(display('![c](out/chart.png)', resolver('/w', () => true))).toBe(`![c](${url('/w/out/chart.png')})`)
    expect(display('Created file:///tmp/Q3%20report%20%28final%29.csv')).toBe(`Created [Q3 report (final).csv](${url('/tmp/Q3 report (final).csv')})`)
    const home = resolver(null, () => true)
    display('![shot](~/shots/login.png) MEDIA:out/chart.png', home)
    expect(home.asked).toEqual(['~/shots/login.png', 'out/chart.png'])
  })

  it('leaves workspace-relative destinations as text without an absolute workspace', () => {
    expect(display('![shot](./shots/login.png)')).toBeNull()
    expect(display('![shot](./shots/login.png)', resolver('relative/root'))).toBeNull()
    expect(display('![c](out/chart.png)')).toBeNull()
    expect(display('![c](out/chart.png)', resolver('relative/root'))).toBeNull()
  })

  it('links a remote MEDIA: token as a file, and leaves data, anchor and non-web images as written', () => {
    const projected = projectMediaRefs('Generated MEDIA:https://cdn.example.test/output/image.png?variant=small and MEDIA:https://cdn.example.test/media/abc123', resolver())
    // TAL-2199: a remote image never loads by itself; an extensionless URL is a file either way.
    expect(projected?.text).toBe('Generated [image.png](https://cdn.example.test/output/image.png?variant=small) and [abc123](https://cdn.example.test/media/abc123)')
    expect(projected?.media).toMatchObject([
      { kind: 'file', preview: 'image', preview_too_large: false },
      { kind: 'file', preview: null, preview_too_large: false },
    ])
    for (const text of ['![data](data:image/png;base64,AAAA)', '![anchor](#figure-1)', '![empty]()', '![query](?v=2)', '![mail](mailto:a@example.test)', '<img src="data:image/png;base64,AAAA">', '<img src="./api/media?path=a&amp;b=1" alt="x">']) {
      expect(display(text, resolver('/srv/workspaces/app')), text).toBeNull()
    }
  })

  it('links every remote Markdown and HTML image instead of loading it (TAL-2199)', () => {
    const cases: [string, string][] = [
      ['![x](https://example.com/a.png)', '[x](https://example.com/a.png)'],
      ['![](https://evil.example/p.png?d=SECRET)', '[evil.example](https://evil.example/p.png?d=SECRET)'],
      ['![proto](//cdn.example.test/a.png)', '[proto](//cdn.example.test/a.png)'],
      ['![x *y*](HTTP://example.com/a%20b.png "t")', '[x y](HTTP://example.com/a%20b.png)'],
      ['![x][logo]\n\n[logo]: https://example.com/a.png', '[x](https://example.com/a.png)\n\n[logo]: https://example.com/a.png'],
      ['[![build](https://img.example/b.svg)](https://ci.example)', '[build](https://ci.example)'],
      ['<img src="https://example.com/a.png">', '[example.com](https://example.com/a.png)'],
      ["see <IMG alt='chart' SRC='https://example.com/a.png?a=1&amp;b=2'> here", 'see [chart](https://example.com/a.png?a=1&b=2) here'],
      ['<img src="&#104;ttps://example.com/a.png">', '[example.com](https://example.com/a.png)'],
      ['<img src="./x.png" srcset="https://example.com/a.png 2x">', '[example.com](https://example.com/a.png)'],
      ['<p>\n<img alt="a>b" src=https://example.com/a.png>\n</p>', '<p>\n[a\\>b](https://example.com/a.png)\n</p>'],
    ]
    for (const [text, expected] of cases) {
      const projected = projectMediaRefs(text, resolver())
      expect(projected?.text, text).toBe(expected)
      expect(projected?.media, text).toEqual([])
    }
    // A local image beside a remote one still renders as an image.
    expect(display('![a](/tmp/a.png) ![b](https://example.com/b.png)')).toBe(`![a](${A}) [b](https://example.com/b.png)`)
  })

  it('leaves code, HTML comments and escaped syntax literal, and asks for no media', () => {
    const r = resolver()
    const literal = [
      'Use `![x](/tmp/inline.png)` and `see MEDIA:/tmp/inline.png` and `open file:///tmp/inline.csv`',
      // TAL-2029: only a whole single-backtick tag is a directive.
      'Use `MEDIA:` or `MEDIA:<path>` or ``MEDIA:/tmp/double.png``',
      '```swift\nlet path = "MEDIA:/tmp/inside.png"\n![z](/tmp/fenced.png)\n```',
      '~~~\nfile:///tmp/fenced.png\n~~~',
      // TAL-186 review: an indented code block, and a code span across lines.
      'Para\n\n    ![example](/tmp/example.png)\n    MEDIA:/tmp/example.png',
      'Start `code\n![example](/tmp/example.png) MEDIA:/tmp/example.png\nend` done',
      'Hidden <!-- ![x](/tmp/inline-comment.png) MEDIA:/tmp/c.png --> tail',
      '<!--\n![z](/tmp/block-comment.png) file:///tmp/commented.png\n-->',
      '\\![escaped](/tmp/escaped.png)',
      'prefixfile:///tmp/hidden.txt',
      '![x](/tmp/a.png garbage) ![unterminated](/tmp/open.png ![no destination]()',
    ]
    for (const text of literal) expect(display(text, r), text).toBeNull()
    expect(r.asked).toEqual([])
  })

  it('rewrites only outside code in mixed text', () => {
    expect(display('Before\n```\nMEDIA:/tmp/inside.png\n```\nAfter MEDIA:/tmp/outside.png')).toBe(`Before\n\`\`\`\nMEDIA:/tmp/inside.png\n\`\`\`\nAfter ![outside.png](${url('/tmp/outside.png')})`)
    expect(display('<!--\n![hidden](/tmp/hidden.png)\nhidden --> ![visible](/tmp/visible.png) tail')).toBeNull()
    expect(display('Type `<!--` to start ![same](/tmp/same.png)')).toBe(`Type \`<!--\` to start ![same](${url('/tmp/same.png')})`)
  })

  it('leaves a file URL naming another host as written and asks for no media (TAL-1174)', () => {
    const r = resolver()
    for (const text of ['see file://server/share/x.png', 'see file://server/tmp/x.png', 'see file://server:abc/x.png', '![i](file://server/x.png)', '![i](file://server/tmp/x.png)']) {
      expect(display(text, r), text).toBeNull()
    }
    expect(r.asked).toEqual([])
    for (const ref of ['file:///tmp/a.png', 'file://localhost/tmp/a.png', 'file://127.0.0.1/tmp/a.png']) {
      expect(display(`see ${ref}`), ref).toBe(`see ![a.png](${A})`)
      expect(display(`![i](${ref})`), ref).toBe(`![i](${A})`)
    }
    // A bare reference ends at `]`, so the bracketed IPv6 loopback resolves only as an image destination.
    expect(display('![i](file://[::1]/tmp/a.png)')).toBe(`![i](${A})`)
  })

  it('delivers a whole MEDIA: tag the agent wrapped in backticks (TAL-2029)', () => {
    const projected = projectMediaRefs('Here: `MEDIA:/srv/file.pdf` and ` MEDIA:/tmp/a.png `.', resolver())
    expect(projected?.text).toBe(`Here: [file.pdf](${url('/srv/file.pdf')}) and ![a.png](${A}).`)
    expect(projected?.media.map((m) => m.kind)).toEqual(['pdf', 'image'])
    expect(display('`MEDIA:/etc/x.pdf`')).toBeNull()
  })

  it('leaves a reference the allow-list refuses as written, with no media item', () => {
    expect(projectMediaRefs('MEDIA:/etc/passwd.png ![x](/etc/a.png) file:///etc/b.png', resolver())).toBeNull()
    const projected = projectMediaRefs('MEDIA:/etc/x.png and MEDIA:/tmp/a.png', resolver())
    expect(projected?.text).toBe(`MEDIA:/etc/x.png and ![a.png](${A})`)
    expect(projected?.media.map((m) => m.url)).toEqual([A])
  })

  it('rewrites authorized workspace/local Markdown links, parses anchors, and strips denied file: links (TAL-3093)', () => {
    const allowed = new Map<string, string>([
      ['/ws/src/app.ts', './api/file?session_id=s1&path=src%2Fapp.ts'],
      ['/ws/docs/my notes.md', './api/file?session_id=s1&path=docs%2Fmy+notes.md'],
      ['/ws/docs/übersicht.md', './api/file?session_id=s1&path=docs%2F%C3%BCbersicht.md'],
      ['/home/.hermes/SOUL.md', './api/file?session_id=s1&source=local&path=%2Fhome%2F.hermes%2FSOUL.md'],
    ])
    const r: MediaRefResolver = {
      workspace: '/ws',
      localMedia: (p) => (p.startsWith('/tmp/') ? { url: url(p), size: null } : null),
      fileLinkUrl: (raw) => {
        const parsed = parseFileLinkDestination(raw)
        if (!parsed) return null
        const resolved = parsed.path.startsWith('./')
          ? `/ws/${parsed.path.slice(2)}`
          : parsed.path.startsWith('../ws/')
            ? `/ws/${parsed.path.slice(6)}`
            : parsed.path.startsWith('~/')
              ? `/home/${parsed.path.slice(2)}`
              : parsed.path
        const base = allowed.get(resolved)
        if (!base) return null
        return parsed.line !== null ? `${base}&line=${String(parsed.line)}` : base
      },
    }
    expect(display('[app](file:///ws/src/app.ts#L10-L20)', r)).toBe('[app](./api/file?session_id=s1&path=src%2Fapp.ts&line=10)')
    expect(display('[app](file://localhost/ws/src/app.ts#L12C3)', r)).toBe('[app](./api/file?session_id=s1&path=src%2Fapp.ts&line=12)')
    expect(display('[app](./src/app.ts:15:4)', r)).toBe('[app](./api/file?session_id=s1&path=src%2Fapp.ts&line=15)')
    expect(display('[app](../ws/src/app.ts:0)', r)).toBe('[app](./api/file?session_id=s1&path=src%2Fapp.ts)')
    expect(display('[notes](file:///ws/docs/my%20notes.md#L3)', r)).toBe('[notes](./api/file?session_id=s1&path=docs%2Fmy+notes.md&line=3)')
    expect(display('[de](file:///ws/docs/%C3%BCbersicht.md:4)', r)).toBe('[de](./api/file?session_id=s1&path=docs%2F%C3%BCbersicht.md&line=4)')
    expect(display('[`SOUL.md`](~/.hermes/SOUL.md)', r)).toBe('[`SOUL.md`](./api/file?session_id=s1&source=local&path=%2Fhome%2F.hermes%2FSOUL.md)')
    // Reference-style links: authorized rewrites, denied file: strips to label and drops definition.
    expect(display('See [SOUL.md][s] and [config.yaml][c].\n\n[s]: file:///home/.hermes/SOUL.md\n[c]: file:///home/.hermes/config.yaml', r)).toBe(
      'See [SOUL.md](./api/file?session_id=s1&source=local&path=%2Fhome%2F.hermes%2FSOUL.md) and config.yaml.\n\n'
    )
    // Denied / remote-host file: links degrade to plain label text without leaking the URL.
    expect(display('Denied [config.yaml](file:///home/.hermes/config.yaml), [passwd](file:///etc/passwd), [remote](file://otherhost/ws/src/app.ts).', r)).toBe(
      'Denied config.yaml, passwd, remote.'
    )
    // Non-file: links that do not resolve, app API links, anchors, web links, bare relative paths, and code stay untouched.
    for (const untouched of [
      '[missing](./does-not-exist.ts)',
      '[guide](docs/guide.md)',
      '[media](./api/media?path=%2Ftmp%2Fa.png)',
      '[raw](/api/file/raw?session_id=s1&path=a.txt)',
      '[jump](#section)',
      '[web](https://example.com/a)',
      '[mail](mailto:a@example.com)',
      '`[SOUL.md](file:///home/.hermes/SOUL.md)`',
      '```\n[SOUL.md](file:///home/.hermes/SOUL.md)\n```',
      '<!-- [SOUL.md](file:///home/.hermes/SOUL.md) -->',
    ]) {
      expect(display(untouched, r), untouched).toBeNull()
    }
    // Images and MEDIA: directives keep their existing behavior alongside file links.
    expect(display('![pic](file:///tmp/a.png) and [app](./src/app.ts)', r)).toBe(`![pic](${A}) and [app](./api/file?session_id=s1&path=src%2Fapp.ts)`)
    // stripFileLinks strips inline and reference file: links without touching code or https links.
    expect(stripFileLinks('Read [SOUL.md](file:///a/SOUL.md), `[x](file:///a/x)`, and [docs](https://example.com).')).toBe(
      'Read SOUL.md, `[x](file:///a/x)`, and [docs](https://example.com).'
    )
  })
})

describe('Meshy model directives (TAL-1514)', () => {
  const TASK = '0192a3b4-c5d6-7e8f-9a0b-1c2d3e4f5a6b'
  it('projects a directive paragraph into one model item and removes the raw line from display text', () => {
    const projected = projectMediaRefs(`Saved it.\n\n::meshy-model{path="/tmp/robot.glb" task="${TASK}" title="Robot"}`, resolver())
    expect(projected?.media).toHaveLength(1)
    expect(projected?.media[0]).toMatchObject({ kind: 'model', name: 'Robot', mime: 'model/gltf-binary', preview: null, preview_too_large: false })
    expect(projected?.text).not.toContain('::meshy-model')
  })

  it('leaves invalid directives, code and inline mentions as written', () => {
    for (const line of [
      '::meshy-model{task="../../etc"}', '::meshy-model{path="relative/robot.glb"}', '::meshy-model{path="/tmp/scene.gltf"}',
      '::meshy-model{url="https://assets.meshy.ai/x.glb"}', '::meshy-model{task="' + TASK + '" task="' + TASK + '"}', '::meshy-model{task=' + TASK + '}',
      'See ::meshy-model{task="' + TASK + '"} inline', '```\n::meshy-model{task="' + TASK + '"}\n```', '`::meshy-model{task="' + TASK + '"}`',
    ]) expect(projectMediaRefs(line, resolver())?.media.some((m) => m.kind === 'model') ?? false, line).toBe(false)
  })

  it('keeps each model of a reply, in order, and rewrites nothing inside a directive line', () => {
    const other = '0192a3b4-c5d6-7e8f-9a0b-ffffffffffff'
    const projected = projectMediaRefs(`::meshy-model{task="${TASK}" title="MEDIA:/tmp/a.png"}\n::meshy-model{task="${other}"}\n\nMEDIA:/tmp/a.png`, resolver())
    expect(projected?.media.map((m) => [m.kind, m.name])).toEqual([['model', 'MEDIA:/tmp/a.png'], ['model', 'Meshy model'], ['image', 'a.png']])
    expect(new Set(projected?.media.map((m) => m.model?.ref)).size).toBe(3)
    expect(projected?.text.trim()).toBe(`![a.png](${A})`)
  })
})
