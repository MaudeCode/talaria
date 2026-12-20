/**
 * Byte-stream routes that bypass oRPC: raw file bodies, chat media, folder
 * ZIPs, transcript exports, and multipart uploads. Each mirrors its Python
 * handler and reuses the anchored file helpers.
 */
import { handleGroupFile } from './groups-router.js'
import { closeSync, createReadStream, existsSync, statSync, realpathSync } from 'node:fs'
import { readdir, realpath, stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { AGENT_RESTORE_UPLOAD_LIMIT, OWNER_IMAGE_LIMIT, OwnerExportFormatSchema, type FileAccess, type FileAccessErrorKind } from '@maudecode/talaria-web-contracts'
import { basename, join, relative } from 'node:path'
import type { RequestContext } from '../http/context.js'
import { HttpError, httpError } from './router.js'
import { activeProfileName, requestCanManageServer } from '../auth/gate.js'
import { assertWorkspaceFileAllowed, escapeRequest, fileError, fileOpsSession } from './sessions-router.js'
import { HttpFailure } from '../sessions/service.js'
import { ownerImage } from '../sessions/owner-images.js'
import { materializeAttachment } from '../sessions/storage/blobs.js'
import { FileExistsError, makeAnchoredDir, openAnchoredCreateFd, openAnchoredFd, safeResolve, safeResolveWs, unlinkAnchored } from '../workspace/fs.js'
import { isWithin, resolvePathLikePython } from '../workspace/paths.js'
import { AUDIO_VIDEO_PDF_TYPES, contentDispositionValue, INLINE_IMAGE_TYPES, isHostMediaCacheFile, mediaAccessFor, mediaAnchorRoot, mediaTarget, mimeFor, openServedFile, previewHeaders, serveFileBytes, serveInlineHtmlPreview } from '../workspace/media.js'
import { PREVIEW_CSP, PREVIEW_PREFIX, previewGrantRoot, previewTarget, reportThemeTag, REPORT_LINK_BRIDGE } from '../workspace/preview.js'
import { SHOW_FRAME_CSP, SHOW_FRAME_PREFIX } from '../sessions/show.js'
import { accessStatusKind, REMOTE_WORKSPACE_UNSUPPORTED_CODE, REMOTE_WORKSPACE_UNSUPPORTED_MESSAGE } from '../workspace/workspaces.js'
import { WORKSPACE_BUSY_MESSAGE } from '../workspace/git.js'
import { ZipWriter } from '../workspace/zip.js'
import { anchoredAt } from '../workspace/escape.js'
import { guessMime, parseMultipart, sanitizeUploadName, uploadDestination, UploadBusy, UploadConflict, UploadInvalid, UploadRejected, type MultipartResult } from '../workspace/upload.js'
import { ArchiveRejected, CorruptArchive, extractArchive, isArchiveName } from '../workspace/extract.js'
import { OfficeError, officeFormat, officeRequestBudget, previewOffice, type OfficeBudget } from '../workspace/office.js'
import { writeFully } from '../fs/atomic.js'
import { pythonPrettyJson, renderSessionHtml, renderSessionMarkdown } from '../sessions/export.js'
import type { Session } from '../sessions/session.js'
import { uploadInbox } from './session-visibility.js'
import { handleCspReport, handleTranscribe, handleTts } from './tools-raw.js'
import { handleOidcCallback, handleOidcStart } from './auth-raw.js'
import { handleTranscribeStream } from './transcribe-stream.js'
import { FEEDBACK_UPLOAD_MAX_BYTES, stageFeedbackAttachment } from '../feedback.js'
import { fetchRemoteImage, publicImageFetch, relaySlot, RemoteImageError, vouchedRemoteImage } from '../http/remote-image.js'
import { dashboardScope } from '../tools/dashboard-plugins.js'
import { ProfileError } from '../profiles/profiles.js'
import { assertAgentRestoreScope } from '../tools/agent-restore.js'
import { agentBackupRefusal } from '../tools/agent-backup.js'
import { STORAGE_FULL, storageFull } from '../util.js'

const SANDBOX_CSP = 'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox'
const DANGEROUS_TYPES = new Set(['text/html', 'application/xhtml+xml', 'image/svg+xml'])

type RawHandler = (ctx: RequestContext) => Promise<void> | void

export const RAW_GET_ROUTES: Record<string, RawHandler> = {
  '/api/groups/file': handleGroupFile,
  '/api/auth/oidc/start': handleOidcStart,
  '/api/auth/oidc/callback': handleOidcCallback,
  '/api/file/raw': handleFileRaw,
  '/api/escape/file/raw': handleEscapeFileRaw,
  '/api/media': handleMedia,
  '/api/meshy/asset': handleMeshyAsset,
  '/api/remote-image': handleRemoteImage,
  '/api/profile/avatar': handleProfileAvatar,
  '/api/folder/download': handleFolderDownload,
  '/api/agent-backup/download': handleAgentBackupDownload,
  '/api/agent-backup/recovery': handleAgentRecoveryDownload,
  '/api/session/export': handleSessionExport,
  '/api/transcribe/stream': handleTranscribeStream,
  '/api/screen/ws': async (ctx) => { await ctx.deps.screens.handle(ctx) },
}

export const RAW_POST_ROUTES: Record<string, RawHandler> = {
  '/api/agent-backup/restore/upload': handleAgentRestoreUpload,
  '/api/feedback/attachments': handleFeedbackAttachment,
  '/api/upload': handleUpload,
  '/api/upload/extract': handleUploadExtract,
  '/api/workspace/upload': handleWorkspaceUpload,
  '/api/transcribe': handleTranscribe,
  '/api/tts': handleTts,
  '/api/csp-report': handleCspReport,
  '/api/process-complete-ack': handleProcessCompleteAck,
}

/** Run a raw handler, answering a typed failure with its JSON error body. */
export async function runRaw(ctx: RequestContext, handler: RawHandler): Promise<void> {
  try {
    await handler(ctx)
  } catch (error) {
    if (ctx.isFinished) return
    const mapped = httpError(error, ctx.path)
    if (!mapped) throw error
    await ctx.json({ error: mapped.message, ...mapped.data }, { status: mapped.status })
  }
}

/** Retired by the `process_complete` -> `bg_task_complete` rename: always 410, naming the replacement. */
async function handleProcessCompleteAck(ctx: RequestContext): Promise<void> {
  await ctx.json({ error: 'gone: /api/process-complete-ack was replaced by /api/bg-task-complete-ack as part of the process_complete -> bg_task_complete event rename', replaced_by: '/api/bg-task-complete-ack' }, { status: 410, headers: { 'X-Replaced-By': '/api/bg-task-complete-ack' } })
}

async function fileRawTarget(ctx: RequestContext, workspace: string, sid: string, rel: string): Promise<[string, string] | null> {
  try {
    const target = safeResolve(workspace, rel)
    assertWorkspaceFileAllowed(ctx, target)
    if (existsSync(target) && statSync(target).isFile()) return [workspace, target]
  } catch (error) { if (error instanceof HttpError) throw error }
  try {
    const attachmentRoot = ctx.deps.uploads.sessionDir(sid)
    const target = safeResolve(attachmentRoot, ctx.deps.uploads.rebase(sid, rel))
    await materializeAttachment(ctx.deps.blobs, target)
    if (existsSync(target) && statSync(target).isFile()) return [attachmentRoot, target]
  } catch { /* none */ }
  return null
}

/** The anchor and file a `/api/file/raw` query names, or null when neither the workspace nor the uploads hold it. */
async function fileRawRequest(ctx: RequestContext, query: URLSearchParams): Promise<{ anchorRoot: string; target: string } | null> {
  const sid = query.get('session_id') ?? ''
  if (!sid) throw new HttpError(400, 'session_id is required')
  const s = (await fileOpsSession(ctx, sid))
  const rel = query.get('path') ?? ''
  if (rel.includes('\0')) throw new HttpError(400, 'invalid path')
  const resolved = await fileRawTarget(ctx, s.workspace, sid, rel)
  return resolved && { anchorRoot: resolved[0], target: resolved[1] }
}

async function handleFileRaw(ctx: RequestContext): Promise<void> {
  const resolved = await fileRawRequest(ctx, ctx.query)
  if (!resolved) {
    await ctx.json({ error: 'not found' }, { status: 404 })
    return
  }
  await serveRawFile(ctx, resolved.anchorRoot, resolved.target)
}

const ACCESS_BASE = 'http://talaria.invalid/'
const refused = (access_error: FileAccessErrorKind): FileAccess => ({ access_error, download_allowed: false, open_allowed: false })

/**
 * TAL-2652: the verdict `/api/file/raw` or `/api/media` gives the bytes of a URL the server shipped, through the same
 * resolution, authorization and open. A media element's error event carries no status, so clients ask here instead of
 * guessing. Only those two routes on this server are resolved; any other URL is refused and nothing is fetched.
 */
export async function fileAccess(ctx: RequestContext, url: string): Promise<FileAccess> {
  let parsed: URL
  try { parsed = new URL(url.replace(/^\.\//, ''), ACCESS_BASE) } catch { throw new HttpError(400, 'Invalid url') }
  const route = parsed.origin === new URL(ACCESS_BASE).origin ? parsed.pathname : ''
  if (route !== '/api/file/raw' && route !== '/api/media') throw new HttpError(400, 'Not a file URL this server serves')
  try {
    const resolved = route === '/api/media' ? await mediaRequest(ctx, parsed.searchParams) : await fileRawRequest(ctx, parsed.searchParams)
    if (!resolved) return refused('not_found')
    const opened = openServedFile(resolved.target, { anchorRoot: resolved.anchorRoot, denyHardLinks: route === '/api/media' })
    if ('error' in opened) {
      const kind = accessStatusKind(opened.status)
      if (!kind) throw new HttpError(opened.status, opened.error)
      return refused(kind)
    }
    closeSync(opened.fd)
    return { access_error: null, download_allowed: true, open_allowed: true }
  } catch (error) {
    const kind = error instanceof HttpError ? accessStatusKind(error.status) : null
    if (kind) return refused(kind)
    throw error
  }
}

/** Python `_handle_escape_file_raw`: `/api/file/raw` for a path under an escape grant, anchored at the grant root. */
async function handleEscapeFileRaw(ctx: RequestContext): Promise<void> {
  const req = (await escapeRequest(ctx, ctx.query.get('session_id') ?? '', ctx.query.get('token') ?? '', ctx.query.get('path') ?? ''))
  let target: string
  try {
    target = ctx.deps.escapeGrants.rawTarget(req)
  } catch (error) {
    throw fileError(error, 404)
  }
  // The anchored open and fstat in `serveRawFile` answer a missing or non-file target with 404 through the pinned root.
  await anchoredAt(req, async () => { (await serveRawFile(ctx, req.externalRoot, target)) })
}

/** The `/api/file/raw` response: MIME, attachment for dangerous types unless an inline HTML preview, sandbox CSP, no-store. */
async function serveRawFile(ctx: RequestContext, anchorRoot: string, target: string): Promise<void> {
  const forceDownload = ctx.query.get('download') === '1'
  const mime = mimeFor(target)
  const inlinePreview = ctx.query.get('inline') === '1'
  const htmlInlineOk = inlinePreview && mime === 'text/html'
  const disposition = forceDownload || (DANGEROUS_TYPES.has(mime) && !htmlInlineOk) ? 'attachment' : 'inline'
  const csp = inlinePreview && !forceDownload && disposition === 'inline' ? SANDBOX_CSP : null
  if (htmlInlineOk) {
    await serveInlineHtmlPreview(ctx, target, 'no-store', SANDBOX_CSP, anchorRoot)
    return
  }
  await serveFileBytes(ctx, target, { mime, disposition, cacheControl: 'no-store', csp, anchorRoot })
}

/**
 * `/workspace-preview/<grant>/<path>` (TAL-566): the HTML preview frame and its relative assets, authorized by the
 * signed grant rather than a cookie. The grant names the previewed file's folder; only files in it and below, with no
 * dot-prefixed segment, are served (TAL-2196). Every response carries `PREVIEW_CSP`, no referrer and no CORS header,
 * so the page's scripts can run and load assets but cannot read workspace files or call out.
 */
export async function handleWorkspacePreview(ctx: RequestContext): Promise<void> {
  const rest = ctx.path.slice(PREVIEW_PREFIX.length)
  const slash = rest.indexOf('/')
  const root = slash > 0 ? previewGrantRoot(ctx.deps.auth.signingKey(), rest.slice(0, slash)) : null
  let target: string | null = null
  if (root) {
    try {
      const resolved = previewTarget(root, decodeURIComponent(rest.slice(slash + 1)))
      if (resolved && existsSync(resolved) && statSync(resolved).isFile()) target = resolved
    } catch { /* malformed escape */ }
  }
  if (!root || !target) {
    await ctx.json({ error: 'not found' }, { status: 404 })
    return
  }
  assertWorkspaceFileAllowed(ctx, target)
  const mime = mimeFor(target)
  if (mime === 'text/html') {
    const theme = ctx.query.get('theme')
    const tags = theme === null ? '' : reportThemeTag(theme) + REPORT_LINK_BRIDGE
    await serveInlineHtmlPreview(ctx, target, 'no-store', PREVIEW_CSP, root, tags)
  }
  else (await serveFileBytes(ctx, target, { mime, disposition: 'inline', cacheControl: 'no-store', csp: PREVIEW_CSP, anchorRoot: root }))
}

/**
 * `/show-frame/<grant>` (TAL-1968): a `show` block's HTML page, authorized by the signed grant rather than a cookie.
 * Its CSP sandboxes it to an opaque origin with scripts and no network source, so it reaches neither `/api` nor anything else.
 */
export async function handleShowFrame(ctx: RequestContext): Promise<void> {
  const body = await ctx.deps.show.frame(ctx.path.slice(SHOW_FRAME_PREFIX.length))
  if (body === null) {
    await ctx.json({ error: 'not found' }, { status: 404 })
    return
  }
  await ctx.send({ status: 200, security: false, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...previewHeaders(SHOW_FRAME_CSP) }, body: Buffer.from(body, 'utf8') })
}

/** The file a `/api/media` query names and the root that authorizes it, or the refusal that route answers. */
async function mediaRequest(ctx: RequestContext, query: URLSearchParams): Promise<{ anchorRoot: string; target: string }> {
  const { deps } = ctx
  const rawPath = (query.get('path') ?? '').trim()
  if (!rawPath) throw new HttpError(400, 'path parameter required')
  const sessionId = query.get('session_id') ?? ''
  const readSession = async (opts?: { metadataOnly: boolean }): Promise<Session> => {
    try { return await deps.sessionStore.get(sessionId, opts) } catch { throw new HttpError(404, 'Session not found') }
  }
  let target: string
  try {
    target = mediaTarget(rawPath)
  } catch {
    throw new HttpError(400, 'Invalid path')
  }
  const sessionProfile = sessionId ? (await readSession({ metadataOnly: true })).profile : null
  const localAllowed = deps.workspaces.profileSupportsLocalIo(sessionProfile)
  if (!localAllowed) {
    let cacheHome: string | null = null
    try { cacheHome = deps.profileHome(sessionProfile ?? activeProfileName(ctx)) } catch { cacheHome = null }
    if (!isHostMediaCacheFile(target, cacheHome)) throw new HttpError(400, REMOTE_WORKSPACE_UNSUPPORTED_CODE, { message: REMOTE_WORKSPACE_UNSUPPORTED_MESSAGE })
  }
  // The transcript is read only when nothing but its `MEDIA:` references can authorize the path. Its full read also
  // settles the profile: a legacy document keeps it past the transcript, where the metadata read above stops.
  const fullSession = async (): Promise<Session | null> => {
    const session = await readSession()
    return deps.workspaces.profileSupportsLocalIo(session.profile) ? session : null
  }
  // TAL-2205: without server-owner authority the request reaches its own profile and session, not every Hermes home.
  const access = mediaAccessFor(deps.mediaAccess, await requestCanManageServer(ctx), activeProfileName(ctx), sessionId || null)
  const anchorRoot = (await mediaAnchorRoot(target, sessionId && localAllowed ? fullSession : null, access))
  if (!anchorRoot) throw new HttpError(403, 'Path not in allowed location')
  // An authorized attachment path whose bytes live in a remote store is downloaded before the anchored open.
  try { await materializeAttachment(deps.blobs, target) } catch (error) { deps.log(`[webui] could not load attachment ${basename(target)}: ${(error as Error).message}`) }
  return { anchorRoot, target }
}

async function handleMedia(ctx: RequestContext): Promise<void> {
  const { anchorRoot, target } = await mediaRequest(ctx, ctx.query)
  const mime = mimeFor(target)
  const inlinePreview = ctx.query.get('inline') === '1'
  const htmlInlineOk = inlinePreview && mime === 'text/html'
  const inlinePreviewTypes = new Set([...INLINE_IMAGE_TYPES, ...AUDIO_VIDEO_PDF_TYPES])
  const disposition = mime !== 'image/svg+xml' && (INLINE_IMAGE_TYPES.has(mime) || (inlinePreview && inlinePreviewTypes.has(mime)) || htmlInlineOk) ? 'inline' : 'attachment'
  const csp = htmlInlineOk ? 'sandbox allow-scripts' : null
  // The pathname policy ran before the open; the hard-link rule is re-applied to the inode actually opened.
  await serveFileBytes(ctx, target, { mime, disposition, cacheControl: mime === 'text/html' ? 'no-store' : 'private, no-cache', csp, anchorRoot, denyHardLinks: true })
}

/** TAL-1514: bytes behind a Meshy asset grant, rechecked against the caller's owner and active profile on every request. */
async function handleMeshyAsset(ctx: RequestContext): Promise<void> {
  const grant = ctx.query.get('grant') ?? ''
  if (!grant) throw new HttpError(400, 'grant parameter required')
  await untilClosed(ctx, (signal) => ctx.deps.meshy.serve(ctx, grant, dashboardScope(ctx), signal))
}

/** TAL-2199: a media tool's remote image, relayed from the URL `vouchRemoteImage` named by this id. */
async function handleRemoteImage(ctx: RequestContext): Promise<void> {
  // A HEAD would download the image only to drop it: nothing is fetched for one.
  if (ctx.method === 'HEAD') throw new HttpError(405, 'GET only')
  const url = vouchedRemoteImage(ctx.query.get('id') ?? '')
  if (!url) throw new HttpError(404, 'not found')
  await untilClosed(ctx, async (signal) => {
    let image: { type: string; body: Buffer }
    try { image = await relaySlot(() => fetchRemoteImage(url, { fetch: publicImageFetch(ctx.deps.dnsLookup, ctx.deps.pinnedFetch), signal })) } catch (error) {
      if (error instanceof RemoteImageError) throw new HttpError(502, 'The image could not be loaded.')
      throw error
    }
    await ctx.send({ status: 200, headers: { 'Content-Type': image.type, 'Cache-Control': 'private, max-age=300', 'Content-Security-Policy': "default-src 'none'; sandbox" }, body: image.body })
  })
}

/** Runs `fn` with a signal that aborts when the client goes away. */
async function untilClosed(ctx: RequestContext, fn: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const abort = new AbortController()
  const close = (): void => { abort.abort() }
  ctx.res.once('close', close)
  try { await fn(abort.signal) } finally { ctx.res.off('close', close) }
}

/** TAL-2176: a profile's own avatar image for its Settings › Profiles block; owner only through `OPERATOR_ONLY_PATHS`. */
async function handleProfileAvatar(ctx: RequestContext): Promise<void> {
  let avatar: { type: string; bytes: Buffer } | null
  try { avatar = ctx.deps.profiles.avatar((ctx.query.get('name') ?? '').trim()) } catch (error) {
    if (error instanceof ProfileError) throw new HttpError(error.status, error.message)
    throw error
  }
  if (!avatar) throw new HttpError(404, 'Profile has no avatar')
  await ctx.send({ status: 200, headers: { 'Content-Type': avatar.type, 'Cache-Control': 'private, max-age=300', 'Content-Security-Policy': "default-src 'none'; sandbox" }, body: avatar.bytes })
}

/** Python `_folder_zip_limits`: `TALARIA_WEB_FOLDER_ZIP_MAX_MB` / `_MAX_FILES` are honoured as given (ZIP64 covers large archives). */
export function folderZipMaxBytes(env: Record<string, string | undefined>): number {
  const mb = Number.parseInt((env.TALARIA_WEB_FOLDER_ZIP_MAX_MB ?? '1024').trim(), 10)
  return Math.max(1, Number.isFinite(mb) ? mb : 1024) * 1024 * 1024
}

export function folderZipMaxFiles(env: Record<string, string | undefined>): number {
  const n = Number.parseInt((env.TALARIA_WEB_FOLDER_ZIP_MAX_FILES ?? '50000').trim(), 10)
  return Math.max(1, Number.isFinite(n) ? n : 50000)
}

/**
 * The folder-download preflight, walked with async `readdir`/`stat` so a 50,000-file folder never blocks the loop
 * (TAL-1699). `readdir` keeps the sorted scandir order the archive has always used; `opendir` would not.
 */
export async function collectFolder(target: string, workspaceRoot: string, maxBytes: number, maxFiles: number, excluded?: (path: string) => boolean): Promise<{ files: [string, string, number][]; total: number; limit: 'max_files' | 'max_bytes' | null }> {
  const files: [string, string, number][] = []
  let total = 0
  const stack = [target]
  while (stack.length) {
    const dir = stack.pop()!
    let realDir: string
    try { realDir = await realpath(dir) } catch { continue }
    if (excluded?.(realDir)) continue
    if (realDir !== workspaceRoot && !isWithin(realDir, workspaceRoot)) continue
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { continue }
    const subdirs: string[] = []
    for (const entry of entries) {
      const fp = join(dir, entry.name)
      if (excluded?.(fp)) continue
      if (entry.isDirectory()) { subdirs.push(fp); continue }
      if (entry.isSymbolicLink()) {
        try {
          const real = await realpath(fp)
          if (real !== workspaceRoot && !isWithin(real, workspaceRoot)) continue
          if ((await stat(real)).isDirectory()) continue
        } catch { continue }
      } else if (!entry.isFile()) continue
      let size: number
      try { size = (await stat(fp)).size } catch { continue }
      if (files.length >= maxFiles) return { files, total, limit: 'max_files' }
      const arcname = relative(target, fp)
      // Python compares the raw file bytes against the cap; record overhead is not charged.
      if (total + size > maxBytes) return { files, total, limit: 'max_bytes' }
      files.push([fp, arcname, size])
      total += size
    }
    for (const sub of subdirs.reverse()) stack.push(sub)
  }
  return { files, total, limit: null }
}

async function handleFolderDownload(ctx: RequestContext): Promise<void> {
  const sid = ctx.query.get('session_id') ?? ''
  if (!sid) throw new HttpError(400, 'session_id is required')
  const s = (await fileOpsSession(ctx, sid))
  const rel = ctx.query.get('path') ?? ''
  let target: string
  try {
    target = safeResolve(s.workspace, rel)
  } catch {
    throw new HttpError(400, 'invalid path')
  }
  assertWorkspaceFileAllowed(ctx, target)
  if (!existsSync(target)) {
    await ctx.json({ error: 'not found' }, { status: 404 })
    return
  }
  if (!statSync(target).isDirectory()) throw new HttpError(400, 'path must be a directory; use /api/file/raw for single files')
  const workspaceRoot = realpathSync(s.workspace)
  const maxBytes = folderZipMaxBytes(ctx.deps.config.env)
  const maxFiles = folderZipMaxFiles(ctx.deps.config.env)
  const { files, limit } = await collectFolder(target, workspaceRoot, maxBytes, maxFiles, (path) => ctx.deps.workspaces.isInWebState(path))
  if (limit === 'max_files') {
    await ctx.json({ error: 'too many files', limit: maxFiles, configure: 'TALARIA_WEB_FOLDER_ZIP_MAX_FILES' }, { status: 413 })
    return
  }
  if (limit === 'max_bytes') {
    await ctx.json({ error: 'folder too large', limit_bytes: maxBytes, configure: 'TALARIA_WEB_FOLDER_ZIP_MAX_MB' }, { status: 413 })
    return
  }
  const zipName = `${basename(target) || 'workspace'}.zip`
  ctx.res.writeHead(200, { ...ctx.securityHeaders(), 'Content-Type': 'application/zip', 'Content-Disposition': contentDispositionValue('attachment', zipName), 'Cache-Control': 'no-store' })
  ctx.markFinished(200)
  if (ctx.method === 'HEAD') { ctx.res.end(); return }
  const zip = new ZipWriter(ctx.res)
  try {
    for (const [fp, arcname, size] of files) {
      let fd: number
      try {
        const target = realpathSync(fp)
        assertWorkspaceFileAllowed(ctx, target)
        fd = openAnchoredFd(workspaceRoot, target, { wantDir: false })
      } catch (error) {
        ctx.deps.log(`[webui] WARNING: folder-download: skipping ${fp}: ${(error as Error).message}`)
        continue
      }
      // The preflight sized the archive from these stats; a file that grows afterwards contributes only the bytes it
      // had then, so the streamed total never exceeds the admitted limit (an empty file streams nothing).
      const body = size > 0 ? createReadStream('', { fd, autoClose: true, start: 0, end: size - 1 }) : (closeSync(fd), Readable.from([]))
      // Skip (not abort) an entry that fails mid-read, as Python did; the archive stays valid.
      try { await zip.addFile(arcname, body, size) } catch (error) { if (ctx.res.destroyed) return; ctx.deps.log(`[webui] WARNING: folder-download: skipping ${fp}: ${(error as Error).message}`) }
    }
    await zip.finish()
  } finally {
    ctx.res.end()
  }
}

/** TAL-2661: the ready Agent-home archive, opened without following a link out of its private directory. */
async function handleAgentBackupDownload(ctx: RequestContext): Promise<void> {
  const reason = agentBackupRefusal(ctx)
  if (reason === 'named_profile' || reason === 'isolated_profile') throw new HttpError(403, 'Only the root profile can download the Agent-home backup.')
  const archive = ctx.deps.agentBackups.archive(ctx.query.get('id') ?? '')
  if (!archive) throw new HttpError(404, 'not found')
  await serveFileBytes(ctx, archive.path, { mime: 'application/zip', disposition: 'attachment', cacheControl: 'no-store', anchorRoot: archive.dir, downloadName: archive.name, denyHardLinks: true })
}

async function handleAgentRestoreUpload(ctx: RequestContext): Promise<void> {
  assertAgentRestoreScope(ctx)
  if (ctx.header('content-type') !== 'application/zip') throw new HttpError(415, 'A ZIP archive is required.')
  if (Number(ctx.header('content-length')) > AGENT_RESTORE_UPLOAD_LIMIT) throw new HttpError(413, 'Restore archive is too large.')
  await ctx.json(await ctx.deps.agentRestores.stage(ctx.req.iterator({ destroyOnReturn: false }), sanitizeUploadName(ctx.query.get('name') ?? '').slice(0, 255) || 'backup.zip'))
}

async function handleAgentRecoveryDownload(ctx: RequestContext): Promise<void> {
  assertAgentRestoreScope(ctx)
  const archive = ctx.deps.agentRestores.archive(ctx.query.get('id') ?? '')
  if (!archive) throw new HttpError(404, 'not found')
  await serveFileBytes(ctx, archive.path, { mime: 'application/zip', disposition: 'attachment', cacheControl: 'no-store', anchorRoot: archive.dir, downloadName: archive.name, denyHardLinks: true })
}

async function handleSessionExport(ctx: RequestContext): Promise<void> {
  const sid = ctx.query.get('session_id') ?? ''
  if (!sid) throw new HttpError(400, 'session_id is required')
  const format = OwnerExportFormatSchema.safeParse((ctx.query.get('format') ?? 'json').toLowerCase())
  // Preserve the public route's historical JSON fallback; only closed formats cross the owner seam.
  const fmt = format.success ? format.data : 'json'
  const ownerExport = await ctx.deps.sessions.owner?.export(sid, fmt)
  if (ownerExport) {
    const contentType = { json: 'application/json', markdown: 'text/markdown', html: 'text/html' }[ownerExport.format]
    const ext = ownerExport.format === 'markdown' ? 'md' : ownerExport.format
    const name = `${sanitizeUploadName(`hermes-${sid}`)}.${ext}`
    await ctx.send({ status: 200, headers: { 'Content-Type': `${contentType}; charset=utf-8`,
      'Content-Disposition': contentDispositionValue('attachment', name), 'Cache-Control': 'no-store' }, body: Buffer.from(ownerExport.content, 'utf8') })
    return
  }
  let session: Session
  try {
    session = (await ctx.deps.sessionStore.get(sid))
  } catch {
    throw new HttpError(404, 'Session not found')
  }
  if (!ctx.deps.sessions.visibleToRequest(session)) throw new HttpError(404, 'Session not found')
  // Python `public_session_projection(s.__dict__)`: the whole session document (tool_calls, context_messages, ...) redacted.
  const safe = await ctx.deps.sessions.publicSessionDocument(session)
  let payload: string
  let contentType: string
  let ext: string
  if (fmt === 'html') {
    const theme = (ctx.query.get('theme') ?? 'dark').toLowerCase()
    let palette: unknown = null
    const rawPalette = ctx.query.get('palette') ?? ''
    if (rawPalette) {
      try {
        const parsed: unknown = JSON.parse(Buffer.from(rawPalette, 'base64').toString('utf8'))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length <= 64) palette = parsed
      } catch { palette = null }
    }
    payload = renderSessionHtml(safe, theme, palette)
    contentType = 'text/html; charset=utf-8'
    ext = 'html'
  } else if (fmt === 'markdown') {
    payload = renderSessionMarkdown(safe)
    contentType = 'text/markdown; charset=utf-8'
    ext = 'md'
  } else {
    payload = pythonPrettyJson(safe)
    contentType = 'application/json; charset=utf-8'
    ext = 'json'
  }
  await ctx.send({ status: 200, headers: { 'Content-Type': contentType, 'Content-Disposition': `attachment; filename="hermes-${sid}.${ext}"`, 'Cache-Control': 'no-store' }, body: Buffer.from(payload, 'utf8') })
}

/** The shared upload preamble: the declared-size gate, the bounded body read, and the multipart parse (answers on failure). */
export async function readUploadForm(ctx: RequestContext, maxBytes = ctx.deps.config.maxUploadBytes): Promise<MultipartResult | null> {
  const contentType = ctx.header('content-type') ?? ''
  const contentLength = Number.parseInt(ctx.header('content-length') ?? '0', 10) || 0
  if (contentLength > maxBytes) {
    await ctx.json({ error: `File too large (max ${String(Math.floor(maxBytes / 1024 / 1024))}MB)` }, { status: 413 })
    return null
  }
  let raw: Buffer
  try {
    raw = await ctx.readRawBody(maxBytes)
  } catch {
    // Node's parser already answers a garbage or negative Content-Length with 400 before this handler runs.
    await ctx.json({ error: `Upload too large (max ${String(maxBytes)} bytes)` }, { status: 400 })
    return null
  }
  try {
    return parseMultipart(raw, contentType)
  } catch (error) {
    await ctx.json({ error: (error as Error).message }, { status: 400 })
    return null
  }
}

/** The single `file` part of a chat upload, or null after answering 400. */
export async function uploadFile(ctx: RequestContext, form: MultipartResult): Promise<{ filename: string; body: Buffer } | null> {
  const file = form.files.file
  if (!file) {
    await ctx.json({ error: 'No file field in request' }, { status: 400 })
    return null
  }
  if (!file.filename) {
    await ctx.json({ error: 'No filename in upload' }, { status: 400 })
    return null
  }
  return file
}

/**
 * An unknown session and another profile's session both answer 404 before anything is written; so does an owner chat
 * where `inboxes` leaves it out. A form field passes no request guard, so this refuses before any load.
 */
async function uploadSessionVisible(ctx: RequestContext, sessionId: string, inboxes: readonly ('web' | 'owner')[] = ['web']): Promise<'web' | 'owner' | null> {
  const inbox = await uploadInbox(ctx, sessionId)
  if (inbox && inboxes.includes(inbox)) return inbox
  await ctx.json({ error: 'Session not found' }, { status: 404 })
  return null
}

/** Stage one feedback attachment: exactly one `file` part plus its declared `contentType` field. */
async function handleFeedbackAttachment(ctx: RequestContext): Promise<void> {
  const form = await readUploadForm(ctx, FEEDBACK_UPLOAD_MAX_BYTES)
  if (!form) return
  if (form.parts.length !== 1 || !form.files.file) throw new HttpFailure(400, 'invalid')
  await ctx.json(await stageFeedbackAttachment(ctx.deps, form.fields.contentType ?? '', form.files.file.body))
}

async function handleUpload(ctx: RequestContext): Promise<void> {
  const form = await readUploadForm(ctx)
  if (!form) return
  const sessionId = form.fields.session_id ?? ctx.query.get('session_id') ?? ''
  const file = (await uploadFile(ctx, form))
  const inbox = file && await uploadSessionVisible(ctx, sessionId, ['web', 'owner'])
  if (!file || !inbox) return
  try {
    if (inbox === 'owner') {
      // TAL-1344: an owner chat's draft holds only images its owner stages; anything else is refused before it is stored.
      const prepared = await ctx.deps.uploads.prepareUpload(file.filename, file.body)
      try { ownerImage(prepared.safeName, prepared.bytes) } catch (error) {
        if (error instanceof HttpFailure) { (await ctx.json({ error: error.message, ...error.extra }, { status: 415 })); return }
        throw error
      }
      await ctx.json({ ...(await ctx.deps.uploads.store(sessionId, prepared.safeName, prepared.bytes)), max_attachments_per_message: OWNER_IMAGE_LIMIT })
      return
    }
    await ctx.json(await ctx.deps.uploads.store(sessionId, file.filename, file.body))
  } catch (error) {
    if (error instanceof UploadConflict) { (await ctx.json({ error: error.message }, { status: 409 })); return }
    if (error instanceof UploadRejected) { (await ctx.json({ error: error.message }, { status: 403 })); return }
    if (error instanceof UploadBusy) { (await ctx.json({ error: error.message, code: error.code }, { status: 503 })); return }
    if (error instanceof UploadInvalid) { (await ctx.json({ error: error.message }, { status: 400 })); return }
    if (error instanceof Error && error.message === 'Invalid filename') { (await ctx.json({ error: error.message }, { status: 400 })); return }
    if (storageFull(error)) throw error
    ctx.deps.log(`[webui] upload error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
    await ctx.json({ error: 'Upload failed' }, { status: 500 })
  }
}

/** Python `handle_upload_extract`: unpack an archive into `<session inbox>/<stem>` with a directory rollback receipt. */
async function handleUploadExtract(ctx: RequestContext): Promise<void> {
  const form = await readUploadForm(ctx)
  if (!form) return
  const sessionId = form.fields.session_id ?? ''
  const file = (await uploadFile(ctx, form))
  if (!file || !(await uploadSessionVisible(ctx, sessionId))) return
  try {
    await ctx.json({ ok: true, ...(await ctx.deps.uploads.extract(sessionId, file.filename, file.body, ctx.deps.config.maxExtractedBytes)) })
  } catch (error) {
    if (error instanceof ArchiveRejected) { (await ctx.json({ error: error.message }, { status: 400 })); return }
    if (storageFull(error)) throw error
    ctx.deps.log(`[webui] upload extract error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
    await ctx.json({ error: 'Archive extraction failed' }, { status: 500 })
  }
}

type WorkspaceUploadResult = Record<string, unknown>

/**
 * TAL-262: an uploaded Office file's preview text as `<name>.md` beside it, reported as `sidecar`. Any failure, an
 * existing `.md` included, reports `sidecar_error`, leaves no partial `.md` and keeps the upload. All of an upload's
 * Office files draw on one `budget`, so one request parses at most one archive's worth.
 */
function officeSidecar(ctx: RequestContext, workspace: string, dest: string, bytes: Buffer, budget: OfficeBudget): WorkspaceUploadResult {
  const format = officeFormat(dest)
  if (!format) return {}
  const path = `${dest}.md`
  let created = false
  try {
    const data = Buffer.from(previewOffice(basename(dest), bytes, budget).content, 'utf8')
    const fd = openAnchoredCreateFd(workspace, path)
    created = true
    try { writeFully(fd, data) } finally { closeSync(fd) }
    return { sidecar: { filename: basename(path), path, size: data.length, office_format: format } }
  } catch (error) {
    if (!(error instanceof OfficeError || error instanceof FileExistsError)) ctx.deps.log(`[webui] office sidecar error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
    if (created) try { unlinkAnchored(workspace, path) } catch { /* already gone */ }
    return { sidecar_error: 'Office sidecar extraction failed' }
  }
}

/**
 * Python `handle_workspace_upload`: store each multipart file under `<workspace>/<path>` (deduplicated `-1`...`-999`);
 * an archive is extracted into `<path>/<stem>` and removed, and a failed extraction is reported on that file.
 */
async function handleWorkspaceUpload(ctx: RequestContext): Promise<void> {
  const form = await readUploadForm(ctx)
  if (!form) return
  const sessionId = form.fields.session_id ?? ''
  const subpath = form.fields.path ?? ''
  if (!sessionId) throw new HttpError(400, 'Missing session_id')
  if (!form.parts.length) throw new HttpError(400, 'No file field in request')
  let workspace: string
  try {
    workspace = (await fileOpsSession(ctx, sessionId, { strictWorkspace: true })).workspace
  } catch (error) {
    if (error instanceof HttpError && error.message === REMOTE_WORKSPACE_UNSUPPORTED_CODE) throw new HttpError(400, REMOTE_WORKSPACE_UNSUPPORTED_MESSAGE, { code: REMOTE_WORKSPACE_UNSUPPORTED_CODE })
    throw error
  }
  workspace = resolvePathLikePython(workspace)
  if (ctx.deps.git.workspaceBusy(workspace)) throw new HttpError(409, WORKSPACE_BUSY_MESSAGE)
  let targetDir: string
  try {
    targetDir = subpath ? safeResolveWs(workspace, subpath) : workspace
  } catch (error) {
    throw new HttpError(400, (error as Error).message)
  }
  assertWorkspaceFileAllowed(ctx, targetDir)
  try {
    makeAnchoredDir(workspace, targetDir)
  } catch (error) {
    if (storageFull(error)) throw error
    throw new HttpError(403, 'Upload target escapes workspace')
  }
  const results: WorkspaceUploadResult[] = []
  const officeBudget = officeRequestBudget()
  try {
    // Held for the whole upload, extraction included, so a Git operation cannot start in this workspace meanwhile.
    await ctx.deps.git.holdWrite(workspace, async () => {
      for (const file of form.parts) {
        if (!file.filename) continue
        const safeName = sanitizeUploadName(file.filename)
        let dest: string
        try {
          dest = uploadDestination(targetDir, safeName)
        } catch (error) {
          if (error instanceof UploadRejected) throw new HttpError(400, error.message)
          throw error
        }
        assertWorkspaceFileAllowed(ctx, dest)
        let fd: number
        try {
          fd = openAnchoredCreateFd(workspace, dest)
        } catch (error) {
          if (error instanceof FileExistsError) throw new HttpError(409, `Upload destination already exists: ${safeName}`)
          if (storageFull(error)) throw error
          throw new HttpError(403, `Path traversal blocked: ${safeName}`)
        }
        try { writeFully(fd, file.body) } finally { closeSync(fd) }
        const mime = guessMime(safeName)
        if (isArchiveName(safeName)) {
          let outcome: WorkspaceUploadResult
          try {
            const extraction = await extractArchive(file.body, safeName, workspace, targetDir, ctx.deps.config.maxExtractedBytes)
            outcome = { filename: safeName, path: extraction.dest, size: file.body.length, is_image: false, extracted: true, extracted_files: extraction.files, extracted_count: extraction.extracted }
          } catch (error) {
            const reason = error instanceof ArchiveRejected || error instanceof CorruptArchive ? error.message : storageFull(error) ? STORAGE_FULL.error : null
            ctx.deps.log(`[webui] workspace upload extract error: ${reason ?? (error instanceof Error ? (error.stack ?? error.message) : String(error))}`)
            outcome = { filename: safeName, path: targetDir, size: file.body.length, mime, is_image: false, extracted: false, extract_error: reason || 'Archive extraction failed' }
          }
          // The archive itself never stays behind, whether or not it extracted.
          try { unlinkAnchored(workspace, dest) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
          results.push(outcome)
          continue
        }
        results.push({ filename: basename(dest), path: dest, size: file.body.length, mime, is_image: mime.startsWith('image/'), extracted: false, ...officeSidecar(ctx, workspace, dest, file.body, officeBudget) })
      }
    })
  } catch (error) {
    if (error instanceof HttpError) throw error
    if (error instanceof Error && error.message === 'Invalid filename') throw new HttpError(400, error.message)
    if (storageFull(error)) throw error
    ctx.deps.log(`[webui] workspace upload error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
    throw new HttpError(500, 'Upload failed')
  }
  await ctx.json(results.length === 1 ? results[0] : { files: results, count: results.length })
}
