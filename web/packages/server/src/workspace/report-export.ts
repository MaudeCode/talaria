/**
 * TAL-3242: export a workspace Markdown report as Markdown, Word and PDF through the Agent's bundled `report_export.py`,
 * which the sidecar runs under the profile's documents interpreter. The server owns the write rules: the report is a
 * workspace file the session may read, every image the helper reads stays inside the workspace, and every file it writes
 * is published through anchored creates into a fresh `<stem>-export` folder beside the report. An existing folder is
 * never reused or overwritten.
 */
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { REPORT_EXPORT_FORMATS, type ReportExportCapability, type ReportExportFormat, type ReportExportResult } from '@maudecode/talaria-web-contracts'
import { HttpError } from '../api/router.js'
import type { SidecarLike } from '../sidecar/client.js'
import { FileExistsError, FileRevisionConflict, HardLinkError, makeAnchoredDir, openAnchoredCreateFd, PathTraversalError, readFileSnapshot, readFileUpToAsync } from './fs.js'
import { resolvePathLikePython } from './paths.js'

/** One preflight per profile per minute: a Markdown preview asks on every read, and each answer may start a process. */
const CAPABILITY_TTL_MS = 60_000
const PREFLIGHT_TIMEOUT_MS = 10_000
/** The helper's own limit is 300 s per run. */
const HELPER_TIMEOUT_MS = 330_000
/** The helper's own per-image cap (`_MAX_CHART_BYTES`). */
const MAX_IMAGE_BYTES = 32 * 1024 * 1024
const MARKDOWN = new Set(['.md', '.markdown', '.mdown'])
const UNSUPPORTED: ReportExportCapability = { supported: false, formats: [] }

const capabilities = new Map<string, { expires: number; value: Promise<ReportExportCapability> }>()

/** Which formats this profile can write; unsupported without a sidecar, a helper, or an answer. */
export function reportExportCapability(sidecar: SidecarLike | null, profileHome: string, now = Date.now()): Promise<ReportExportCapability> {
  if (!sidecar) return Promise.resolve(UNSUPPORTED)
  const cached = capabilities.get(profileHome)
  if (cached && cached.expires > now) return cached.value
  const value = sidecar.call('report_export.preflight', { profile_home: profileHome }, { timeoutMs: PREFLIGHT_TIMEOUT_MS }).then(
    ({ supported, unavailable_codes: codes }) => supported
      ? { supported, formats: REPORT_EXPORT_FORMATS.map((format) => ({ format, available: !(format in codes), reason: codes[format] ?? null })) }
      : UNSUPPORTED,
    () => {
      if (capabilities.get(profileHome)?.value === value) capabilities.delete(profileHome)
      return UNSUPPORTED
    },
  )
  capabilities.set(profileHome, { expires: now + CAPABILITY_TTL_MS, value })
  return value
}

export function isMarkdownReport(rel: string): boolean {
  return MARKDOWN.has(extname(rel).toLowerCase())
}

export interface ReportExportJob {
  sidecar: SidecarLike
  profileHome: string
  root: string
  rel: string
  formats: ReportExportFormat[]
  baseRevision?: string | undefined
  /** The workspace's path check: resolves `path` inside the workspace or throws. */
  guard: (path: string) => string
}

/** `<stem>-export` beside the report, or a new suffixed name when anything already sits there. */
function freshFolder(dir: string, stem: string): string {
  const folder = join(dir, `${stem}-export`)
  return existsSync(folder) || isLink(folder) ? suffixedFolder(dir, stem) : folder
}

function suffixedFolder(dir: string, stem: string): string {
  return join(dir, `${stem}-export-${randomBytes(5).toString('hex')}`)
}

/**
 * Copy the helper's private output into a new folder beside the report through anchored creates: no step follows a
 * link, so a parent swapped during conversion cannot redirect a write, and an exclusive create never reuses a folder or
 * replaces a file. A folder that appeared since `freshFolder` looked gets a suffixed name instead.
 */
function publish(root: string, out: string, dir: string, stem: string, guard: (path: string) => string): string {
  let folder = guard(freshFolder(dir, stem))
  try {
    makeAnchoredDir(root, folder, { exclusive: true })
  } catch (error) {
    if (!(error instanceof FileExistsError)) throw error
    folder = guard(suffixedFolder(dir, stem))
    makeAnchoredDir(root, folder, { exclusive: true })
  }
  const copy = (from: string, to: string): void => {
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      const dest = guard(join(to, entry.name))
      if (entry.isDirectory()) {
        makeAnchoredDir(root, dest, { exclusive: true })
        copy(join(from, entry.name), dest)
      } else if (entry.isFile()) {
        const fd = openAnchoredCreateFd(root, dest)
        try { writeFileSync(fd, readFileSync(join(from, entry.name))) } finally { closeSync(fd) }
      } else {
        throw new HttpError(422, `The export produced something other than a file: ${entry.name}`)
      }
    }
  }
  copy(out, folder)
  return folder
}

function isLink(path: string): boolean {
  try { return lstatSync(path).isSymbolicLink() } catch { return false }
}

function workspacePath(root: string, path: string): string {
  return relative(root, path).split(sep).join('/')
}

/**
 * One export at a time for the whole server: each runs up to two helper processes of up to 300 s, and a caller looping
 * this route would otherwise hold every sidecar slot. A second request is refused, never queued.
 */
let running = false

export async function exportReport(job: ReportExportJob): Promise<ReportExportResult> {
  if (running) throw new HttpError(429, 'Another report export is running; try again when it finishes', { condition: 'report_export_busy' })
  running = true
  try {
    return await runExport(job)
  } finally {
    running = false
  }
}

async function runExport(job: ReportExportJob): Promise<ReportExportResult> {
  if (!isMarkdownReport(job.rel)) throw new HttpError(400, 'Only Markdown reports can be exported')
  const source = job.guard(job.rel)
  const snapshot = readFileSnapshot(job.root, job.rel)
  if (job.baseRevision !== undefined && snapshot.revision !== job.baseRevision) throw new FileRevisionConflict()
  const root = resolvePathLikePython(job.root)
  const dir = dirname(source)
  const stem = basename(source, extname(source))
  // The helper reads only bytes checked here: the report and each image are copied into private staging, which is its
  // base folder, so a swap of a live workspace file after this check cannot change what is written.
  const staging = mkdtempSync(join(tmpdir(), 'talaria-report-export-'))
  try {
    const report = join(staging, `${stem}.md`)
    writeFileSync(report, snapshot.bytes, { mode: 0o600 })
    const images = join(staging, 'images')
    mkdirSync(images)
    const params = { profile_home: job.profileHome, report, base_dir: images, formats: job.formats }
    const plan = await job.sidecar.call('report_export.plan', params, { timeoutMs: HELPER_TIMEOUT_MS })
    if (!plan.ok) throw new HttpError(422, plan.error || 'This report cannot be exported')
    for (const image of plan.reads) {
      const copy = resolve(images, image)
      if (existsSync(copy)) continue
      let bytes: Buffer
      try {
        if (!copy.startsWith(images + sep)) throw new PathTraversalError(image)
        bytes = await readFileUpToAsync(root, workspacePath(root, job.guard(resolve(dir, image))), MAX_IMAGE_BYTES, { denyHardLinks: true })
      } catch (error) {
        if (!(error instanceof PathTraversalError || error instanceof HardLinkError || (error instanceof HttpError && error.status === 403))) throw error
        throw new HttpError(403, `The report reads an image outside the workspace: ${image}`)
      }
      mkdirSync(dirname(copy), { recursive: true })
      writeFileSync(copy, bytes, { mode: 0o600, flag: 'wx' })
    }
    const planned = freshFolder(dir, stem)
    job.guard(planned)
    for (const name of plan.writes) {
      const target = resolve(planned, name)
      if (!target.startsWith(planned + sep)) throw new HttpError(403, `The export would write outside its folder: ${name}`)
      job.guard(target)
    }
    // The helper writes only into private staging; `publish` moves its files into the workspace.
    const out = join(staging, 'out')
    const result = await job.sidecar.call('report_export.export', { ...params, out_dir: out }, { timeoutMs: HELPER_TIMEOUT_MS })
    if (!result.ok) throw new HttpError(422, result.error || 'This report cannot be exported')
    const folder = publish(root, out, dir, stem, job.guard)
    const outputs = result.outputs ?? {}
    return {
      ok: true,
      folder: workspacePath(root, folder),
      files: REPORT_EXPORT_FORMATS.flatMap((format) => {
        if (!outputs[format]) return []
        const path = join(folder, relative(out, resolve(out, outputs[format].path)))
        return [{ format, path: workspacePath(root, path), name: basename(path) }]
      }),
    }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}
