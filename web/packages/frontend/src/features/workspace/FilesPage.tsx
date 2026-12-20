import { useEffect, useEffectEvent, useRef, useState, type Dispatch, type DragEvent, type KeyboardEvent, type ReactElement, type ReactNode, type SetStateAction } from 'react'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query'
import { ArrowUp, ChevronsDown, Download, Eye, EyeOff, File as FileIcon, FileOutput, FilePlus, Folder, FolderPlus, LoaderCircle, MoreHorizontal, RefreshCw, X } from 'lucide-react'
import { FileAccessErrorSchema, WorkspaceTextSizeErrorSchema, type ReportExportCapability, type ReportExportFormat, type ReportExportResult } from '@maudecode/talaria-web-contracts'
import { m } from '../../paraglide/messages.js'
import * as api from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import { isApiError } from '../../schemas/common'
import { appUrl } from '../../lib/appRoot'
import { Button, IconButton, iconButtonClass } from '../../ui/Button'
import { ConfirmDialog, Dialog } from '../../ui/Dialog'
import { Select } from '../../ui/Select'
import { HelpTip, TextInput } from '../../ui/Field'
import { ContextMenu, Menu, MenuItem, MenuSeparator } from '../../ui/Menu'
import { ErrorState, LoadingState, formatBytes } from '../../ui/States'
import { Tooltip } from '../../ui/Tooltip'
import { showToast } from '../toast/toast'
import { showErrorToast } from '../toast/errorToast'
import { cn } from '../../ui/cn'
import { Markdown } from '../chat/render/Markdown'
import { newResource, useResourceEffects, useResourceMutation, withCreated, withEffects } from '../sessions/useResourceMutation'
import { onOpenFileRequest, peekOpenFileRequest, takeOpenFileRequest, type OpenFileRequest } from './openFileRequest'
import { FileAccessErrorState, MediaFailure, useMediaFailure } from './MediaFailure'

function joinPath(dir: string, name: string): string {
  return dir === '.' || dir === '' ? name : `${dir.replace(/\/$/, '')}/${name}`
}
function parentOf(path: string): string {
  const parts = path.split('/').filter(Boolean)
  parts.pop()
  return parts.length ? parts.join('/') : '.'
}
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))
/** The server's listing order (`listAnchored`): its rank, then the lowercase name. */
function inListingOrder(a: { name: string; workspace_sort_rank?: number | undefined }, b: { name: string; workspace_sort_rank?: number | undefined }): number {
  const [nameA, nameB] = [a.name.toLowerCase(), b.name.toLowerCase()]
  return (a.workspace_sort_rank ?? 0) - (b.workspace_sort_rank ?? 0) || (nameA < nameB ? -1 : nameA > nameB ? 1 : 0)
}
/** Drag payload for moving an entry onto a folder row or the Up button. */
const DRAG_TYPE = 'application/x-talaria-workspace-path'

interface Entry { path: string; name: string; isDir: boolean }
/** One write owner per entry and per file's contents; a profile or workspace switch fences them like any resource. */
const entryResource = (workspace: string, path: string) => JSON.stringify(['file', workspace, path])
const contentResource = (workspace: string, path: string) => JSON.stringify(['file-content', workspace, path])
const createKind = (workspace: string, dir: string) => JSON.stringify(['file-new', workspace, dir])
/** One unsaved draft per session, source, workspace and file, so a draft never reaches the same name elsewhere. */
const draftKey = (sessionId: string, source: 'workspace' | 'managed', workspace: string, path: string) => JSON.stringify([sessionId, source, workspace, path])
interface Draft { text: string; base: { revision: string | undefined } }
type Drafts = Record<string, Draft>
// The optimistic text can outlive its response while the file is reread. Associate the revision with that exact save.
const confirmedSaveRevisions = new WeakMap<Draft, string>()
type Pending = { kind: 'new-file' } | { kind: 'new-folder' } | { kind: 'rename'; entry: Entry } | { kind: 'delete'; entry: Entry } | null

/** Files a checkpoint restore rewrote in `workspace`; `seq` tells one restore from the next. */
export interface RestoredFiles { seq: number; paths: string[]; workspace: string }

/** TAL-2323: selects a one-based line of a text area and scrolls it to the middle, measuring the wrapped text above it. */
function revealLine(area: HTMLTextAreaElement, line: number): void {
  const lines = area.value.split('\n')
  const at = Math.max(0, Math.min(line, lines.length) - 1)
  const start = lines.slice(0, at).reduce((sum, text) => sum + text.length + 1, 0)
  area.focus({ preventScroll: true })
  area.setSelectionRange(start, start + (lines[at]?.length ?? 0))
  const style = getComputedStyle(area)
  const mirror = document.createElement('div')
  Object.assign(mirror.style, { position: 'absolute', visibility: 'hidden', whiteSpace: 'pre-wrap', overflowWrap: 'break-word', boxSizing: 'border-box', width: `${String(area.clientWidth)}px`, padding: style.padding, font: style.font, letterSpacing: style.letterSpacing, tabSize: style.tabSize })
  mirror.textContent = area.value.slice(0, start)
  document.body.append(mirror)
  area.scrollTop = Math.max(0, mirror.scrollHeight - area.clientHeight / 2)
  mirror.remove()
}

/** The right panel's Files page (TAL-373): directory tree, file preview/edit, git status. Its folder and preview stay
 * while another page is shown; it fetches only while `active`. Unsaved drafts live here, above the per-workspace
 * remount, so a workspace switch, Back or another file keeps them until Save or Cancel (TAL-1576). */
export function FilesPage({ workspace, sessionId, active, restored = null }: { workspace: string | null | undefined; sessionId: string; active: boolean; restored?: RestoredFiles | null }) {
  const [source, setSource] = useState<'workspace' | 'managed'>('workspace')
  const [managedOpened, setManagedOpened] = useState(false)
  const [drafts, setDrafts] = useState<Drafts>({})
  const [localFile, setLocalFile] = useState<OpenFileRequest | null>(null)
  const activeLocal = localFile?.sessionId === sessionId ? localFile : null
  // TAL-571: a restore rewrote these files; a draft of one would put the pre-restore text back on Save, so it goes.
  const [seenRestore, setSeenRestore] = useState(restored?.seq)
  // TAL-3093: handle local read-only file previews directly (even on no-workspace sessions), and bring Workspace forward for workspace links.
  const handleOpenFileRequest = useEffectEvent(() => {
    const pending = peekOpenFileRequest(sessionId)
    if (!pending) return
    if (pending.source === 'local') {
      if (!active) return
      const request = takeOpenFileRequest(sessionId)
      if (request) setLocalFile({ ...request })
      return
    }
    setLocalFile(null)
    setSource('workspace')
  })
  useEffect(() => {
    const unsubscribe = onOpenFileRequest(() => handleOpenFileRequest())
    let subscribed = true
    queueMicrotask(() => { if (subscribed) handleOpenFileRequest() })
    return () => { subscribed = false; unsubscribe() }
  }, [active, sessionId])
  if (restored && restored.seq !== seenRestore) {
    setSeenRestore(restored.seq)
    const rewritten = new Set(restored.paths.map((path) => draftKey(sessionId, 'workspace', restored.workspace, path)))
    setDrafts((d) => Object.fromEntries(Object.entries(d).filter(([key]) => !rewritten.has(key))))
  }
  const sources: ('workspace' | 'managed')[] = managedOpened ? ['workspace', 'managed'] : ['workspace']
  const sourceControl = <Select aria-label={m.ws_panel_source()} value={source} onValueChange={(value) => { setLocalFile(null); setSource(value as 'workspace' | 'managed'); if (value === 'managed') setManagedOpened(true) }}>
    <option value="workspace">{m.ws_panel_workspace_source()}</option>
    <option value="managed">{m.ws_panel_managed_source()}</option>
  </Select>
  return <>
    {activeLocal && (
      <div className="flex min-h-0 flex-1 flex-col">
        <LocalFilePreview request={activeLocal} sessionId={sessionId} sourceControl={sourceControl} active={active} onBack={() => setLocalFile(null)} />
      </div>
    )}
    {sources.map((owner) => <div key={owner} hidden={!!activeLocal || source !== owner} className={cn('min-h-0 flex-1 flex-col', !activeLocal && source === owner && 'flex')}>
      {owner === 'workspace' && !workspace
        ? <><div className="border-b border-border-subtle px-3 py-1">{sourceControl}</div><div className="p-3 text-xs text-muted" role="status">{m.panel_files_unavailable()}</div></>
        : <WorkspaceFiles key={owner === 'managed' ? sessionId : workspace} workspace={owner === 'managed' ? JSON.stringify(['managed', sessionId]) : workspace ?? ''} sessionId={sessionId} source={owner} sourceControl={sourceControl} active={active && !activeLocal && source === owner} drafts={drafts} setDrafts={setDrafts} />}
    </div>)}
  </>
}

/** TAL-3093: read-only sidebar preview for an authorized outside-workspace local file. */
function LocalFilePreview({ request, sessionId, sourceControl, active, onBack }: { request: OpenFileRequest; sessionId: string; sourceControl: ReactNode; active: boolean; onBack: () => void }) {
  const content = useQuery({
    queryKey: keys.files.content(JSON.stringify(['local', sessionId]), request.path),
    queryFn: () => api.readFile(sessionId, request.path, 'local'),
    enabled: active,
    staleTime: 5_000,
  })
  const displayPath = content.data?.display_path ?? request.path
  const fileName = content.data?.name ?? request.path.split('/').pop() ?? request.path
  const rawUrl = (inline?: boolean) => api.mediaFileUrl(sessionId, request.path, inline)
  return (
    <>
      <div className="flex items-center gap-1 border-b border-border-subtle px-3 py-1" data-files-toolbar>
        {sourceControl}
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted" title={displayPath}>{displayPath}</span>
        <IconButton label={m.refresh()} className="h-7 w-7" onClick={() => { void content.refetch() }}><RefreshCw size={14} aria-hidden="true" /></IconButton>
      </div>
      <FilePreviewPane
        active={active}
        file={request.path}
        fileName={fileName}
        fileTitle={displayPath}
        content={content}
        managed={false}
        local
        atLine={request.line !== undefined}
        opened={request}
        rawUrl={rawUrl}
        draft={null}
        saving={undefined}
        onBack={onBack}
      />
    </>
  )
}

function WorkspaceFiles({ workspace, sessionId, source, sourceControl, active, drafts, setDrafts }: { workspace: string; sessionId: string; sourceControl: ReactNode; source: 'workspace' | 'managed'; active: boolean; drafts: Drafts; setDrafts: Dispatch<SetStateAction<Drafts>> }) {
  const managed = source === 'managed'
  const sourceArgs: [] | ['managed'] = managed ? ['managed'] : []
  const qc = useQueryClient()
  const [dir, setDir] = useState('.')
  const [showHidden, setShowHidden] = useState(false)
  const [file, setFile] = useState<string | null>(null)
  const pageFocus = useRef<{ button: HTMLButtonElement; pageIndex: number } | null>(null)
  const navigate = (path: string, hidden: boolean) => {
    if (path === dir && hidden === showHidden) return
    pageFocus.current = null
    const queryKey = keys.files.list(workspace, path, hidden, sessionId)
    const cached = qc.getQueryData<InfiniteData<Awaited<ReturnType<typeof api.listDir>>>>(queryKey)
    if (cached && cached.pages.length > 1) void qc.resetQueries({ queryKey, exact: true })
    setDir(path)
    setShowHidden(hidden)
  }
  // The draft belongs to the file it was typed in, so a save that finishes later never clears another file's edits.
  const keyOf = (path: string) => draftKey(sessionId, source, workspace, path)
  const draft = file === null ? null : drafts[keyOf(file)] ?? null
  const updateDraft = (path: string, update: (draft: Draft | undefined) => Draft | undefined) => setDrafts((d) => {
    const key = keyOf(path)
    const next = update(d[key])
    if (next === d[key]) return d
    return next === undefined ? Object.fromEntries(Object.entries(d).filter(([k]) => k !== key)) : { ...d, [key]: next }
  })
  // A renamed or moved entry takes its drafts (a folder, its files' drafts) to the new path; a deleted one drops them.
  const relocateDrafts = (from: string, to: string | null) => setDrafts((d) => Object.fromEntries(Object.entries(d).flatMap(([key, entry]) => {
    const [s, src, ws, path = ''] = JSON.parse(key) as string[]
    if (s !== sessionId || src !== source || ws !== workspace || (path !== from && !path.startsWith(`${from}/`))) return [[key, entry]]
    return to === null ? [] : [[keyOf(to + path.slice(from.length)), entry]]
  })))
  const [pending, setPending] = useState<Pending>(null)
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  // TAL-1606: the tree has one tab stop, the row last focused in this folder. A refresh keeps it on that row; a removed
  // row passes it to the row now at its index. Opening a folder starts at its first row; Up returns to the folder left.
  const [cursor, setCursor] = useState({ dir: '.', path: '', index: 0 })
  // Take the request only from the mounted workspace tree. Its preview and line selection belong to this tree.
  const [lastOpened, setLastOpened] = useState<OpenFileRequest | null>(null)
  const opened = lastOpened?.sessionId === sessionId ? lastOpened : null
  const openRequestedFile = useEffectEvent(() => {
    if (peekOpenFileRequest(sessionId)?.source === 'local') return
    const request = takeOpenFileRequest(sessionId)
    if (!request) return
    const folder = parentOf(request.path)
    navigate(folder, showHidden)
    setCursor({ dir: folder, path: request.path, index: 0 })
    setFile(request.path)
    setLastOpened({ ...request })
  })
  useEffect(() => {
    if (!active || managed) return
    const unsubscribe = onOpenFileRequest(() => openRequestedFile())
    let subscribed = true
    queueMicrotask(() => { if (subscribed) openRequestedFile() })
    return () => { subscribed = false; unsubscribe() }
  }, [active, managed, sessionId])
  const treeRef = useRef<HTMLDivElement>(null)
  // The row focus was last on, until focus moves to something outside the tree.
  const focusedRow = useRef<HTMLElement | null>(null)
  const listing = useInfiniteQuery({
    queryKey: keys.files.list(workspace, dir, showHidden, sessionId),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => pageParam
      ? api.listDir(sessionId, dir, showHidden, undefined, { cursor: pageParam, signal })
      : api.listDir(sessionId, dir, showHidden, ...sourceArgs),
    getNextPageParam: (page) => page.next_cursor,
    staleTime: 10_000,
    enabled: active,
  })
  const git = useQuery({ queryKey: keys.files.git(sessionId), queryFn: () => api.fetchGitInfo(sessionId), staleTime: 30_000, retry: false, enabled: active && !managed })
  const effects = useResourceEffects<Draft>()
  const saving = file ? effects[contentResource(workspace, file)]?.value : undefined
  // The server orders the listing (symlinks, folders, files); rows render in that order. While the user's own write
  // shows a row the server has not listed, that row holds its place in the order and is one row, so the listing's
  // arrival never moves a row out from under a press.
  const listed = listing.data?.pages.flatMap((page) => page.entries) ?? []
  const pathOf = (e: { name: string; path?: string | undefined }) => e.path ?? joinPath(dir, e.name)
  const shown = withCreated(withEffects(listed, (e) => entryResource(workspace, pathOf(e)), effects), createKind(workspace, dir), effects)
  const seen = new Set<string>()
  const rows = shown.filter((e) => {
    const path = pathOf(e)
    if (seen.has(path)) return false
    seen.add(path)
    return true
  })
  const serverRows = new Set(listed)
  const writing = rows.filter((e) => !serverRows.has(e))
  const entries = writing.length ? [...rows].sort(inListingOrder) : rows
  // A row shown ahead of the server may not exist there yet, so its preview reads once the write and the listing have answered.
  const opening = writing.some((e) => pathOf(e) === file)
  const content = useQuery({ queryKey: keys.files.content(workspace, file ?? ''), queryFn: () => api.readFile(sessionId, file ?? '', ...sourceArgs), enabled: !!file && active && !opening, staleTime: 5_000 })
  // The first edit fixes its base. Refresh and reopen can replace the preview without rebasing the user's draft.
  const setDraft = (text: string | null) => {
    if (file === null) return
    const committed = saving && confirmedSaveRevisions.get(saving)
    const base = committed === undefined ? saving?.base ?? { revision: content.data?.revision } : { revision: committed }
    updateDraft(file, (current) => text === null ? undefined : { text, base: current?.base ?? base })
  }
  // The saved text shows until the reread of that same file confirms it; edits typed meanwhile stay as the draft.
  const save = useResourceMutation({
    resource: ({ path }: { path: string; draft: Draft; office: boolean }) => contentResource(workspace, path),
    exclusive: !managed,
    queryKey: keys.files.contents(workspace), readKeys: ({ path }) => [{ queryKey: keys.files.content(workspace, path), exact: true }],
    effect: ({ draft: submitted }) => ({ value: submitted }),
    mutationFn: ({ path, draft: submitted, office }) => office
      ? api.saveOfficeFile(sessionId, path, submitted.text, submitted.base.revision)
      : api.saveFile(sessionId, path, submitted.text, managed ? { source: 'managed' } : { base_revision: submitted.base.revision }),
    onSuccess: (saved, { path, draft: submitted }) => {
      const { revision } = saved
      if (revision !== undefined) confirmedSaveRevisions.set(submitted, revision)
      updateDraft(path, (current) => {
        if (current?.base !== submitted.base) return current
        return current.text === submitted.text ? undefined : { text: current.text, base: { revision: revision ?? current.base.revision } }
      })
      showToast(m.ws_panel_saved())
    },
    onError: (e) => showErrorToast(e),
  })
  // A path can now name another file (rename, move, delete then create), so cached contents are dropped, not just marked stale.
  const refresh = () => {
    qc.removeQueries({ queryKey: keys.files.contents(workspace) })
    return Promise.all([qc.invalidateQueries({ queryKey: keys.files.lists(workspace) }), qc.invalidateQueries({ queryKey: keys.files.git(sessionId) })])
  }
  // TAL-3242: an export writes generated files, so only its own button shows it running; the result links each file.
  const [exported, setExported] = useState<{ source: string; result: ReportExportResult } | null>(null)
  const exportReport = useMutation({
    mutationFn: ({ path, format, revision }: { path: string; format: ReportExportFormat; revision: string | undefined }) => api.exportReport(sessionId, path, [format], revision),
    onSuccess: (result, { path }) => setExported({ source: path, result }),
    onError: (e) => showErrorToast(e),
    // A lost answer may still have written a folder, so the tree rereads either way.
    onSettled: () => void refresh(),
  })
  // Reveal and Open in VS Code act on the host; the server's refusal shows inline above the tree.
  const op = useMutation({ mutationFn: (call: () => Promise<unknown>) => call(), onMutate: () => setNotice(null), onError: (e) => setNotice(errorText(e)), onSettled: refresh })
  // Tree writes show at once: a moved or deleted entry leaves, a renamed one takes its new name, a new one appears.
  // The server's refusal (symlink, conflict, missing, invalid name) rolls it back and shows inline above the tree.
  // Each write rereads only the folders it changed: a deleted or moved folder's own listing is gone on the server.
  // A rename owns its old and new paths, so an action on the renamed row waits for it instead of racing it.
  const treeWrite = { queryKey: keys.files.lists(workspace), onError: (e: unknown) => setNotice(errorText(e)), onSuccess: () => { void refresh() } }
  const folders = (...paths: string[]) => paths.map((path) => keys.files.dir(workspace, path))
  // A failed create or rename takes back the path a preview may already be open on; the tree shows why.
  const leavePreview = (path: string) => () => setFile((open) => (open === path ? null : open))
  const remove = useResourceMutation({ ...treeWrite, onSuccess: (_, { path, to }) => { relocateDrafts(path, to === undefined ? null : joinPath(to, path.split('/').pop() ?? '')); void refresh() }, resource: ({ path }: { path: string; to?: string; call: () => Promise<unknown> }) => entryResource(workspace, path), readKeys: ({ path, to }) => folders(parentOf(path), ...(to === undefined ? [] : [to])), effect: () => ({ remove: true }), mutationFn: ({ call }) => call() })
  const rename = useResourceMutation({ ...treeWrite, onSuccess: (_, { path, name }) => { relocateDrafts(path, joinPath(parentOf(path), name)); void refresh() }, resource: ({ path, name }: { path: string; name: string }) => [entryResource(workspace, path), entryResource(workspace, joinPath(parentOf(path), name))], readKeys: ({ path }) => folders(parentOf(path)), effect: ({ path, name }) => ({ fields: { name, path: joinPath(parentOf(path), name) } }), mutationFn: ({ path, name }) => api.renameEntry(sessionId, path, name) })
  const create = useResourceMutation({ ...treeWrite, exclusive: true, resource: ({ resource }: { resource: string; path: string; name: string; isDir: boolean }) => resource, readKeys: ({ path }) => folders(parentOf(path)), effect: ({ path, name, isDir }) => ({ fields: { path, name, is_dir: isDir, type: isDir ? 'dir' : 'file', workspace_sort_rank: isDir ? 1 : 2 } }), mutationFn: ({ path, isDir }) => isDir ? api.createDir(sessionId, path) : api.createFile(sessionId, path) })
  const submitName = (kind: 'file' | 'dir', name: string) => { setNotice(null); const path = joinPath(dir, name); void create.mutateAsync({ resource: newResource(createKind(workspace, dir)), path, name, isDir: kind === 'dir' }).catch(leavePreview(path)) }
  const go = (path: string) => { setNotice(null); setCursor({ dir: path, path: dir, index: 0 }); navigate(path, showHidden) }
  const dropProps = (dest: string) => ({
    onDragOver: (ev: DragEvent) => {
      if (!ev.dataTransfer.types.includes(DRAG_TYPE)) return
      ev.preventDefault()
      ev.dataTransfer.dropEffect = 'move'
      setDropTarget(dest)
    },
    onDragLeave: () => setDropTarget((t) => (t === dest ? null : t)),
    onDrop: (ev: DragEvent) => {
      const src = ev.dataTransfer.getData(DRAG_TYPE)
      setDropTarget(null)
      if (!src) return
      ev.preventDefault()
      if (src !== dest) { setNotice(null); remove.mutate({ path: src, to: dest, call: () => api.moveEntry(sessionId, src, dest) }) }
    },
  })
  const paths = entries.map(pathOf)
  const kept = cursor.dir === dir ? paths.indexOf(cursor.path) : -1
  // A refresh that moves the focused row moves the index its removal would fall back to.
  if (kept >= 0 && kept !== cursor.index) setCursor({ ...cursor, index: kept })
  const activeIndex = kept >= 0 ? kept : Math.min(cursor.dir === dir ? cursor.index : 0, paths.length - 1)
  // When the focused row leaves (removed, or its folder or file view replaced it) and focus fell to the page, the tab
  // stop row takes it. Focus the user moved elsewhere stays there.
  useEffect(() => {
    const last = focusedRow.current
    const current = document.activeElement
    if (!active || !last || last.isConnected || (current && current !== document.body)) return
    treeRef.current?.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]')?.focus()
  })
  // Continue keyboard navigation at the first appended row, unless focus already moved elsewhere.
  useEffect(() => {
    const pendingFocus = pageFocus.current
    if (!pendingFocus || listing.isFetching) return
    pageFocus.current = null
    const { button, pageIndex } = pendingFocus
    const entry = listing.data?.pages[pageIndex]?.entries[0]
    if (!entry || !active || (document.activeElement !== button && (button.isConnected || document.activeElement !== document.body))) return
    const index = paths.indexOf(pathOf(entry))
    treeRef.current?.querySelectorAll<HTMLElement>('[role="treeitem"]')[index]?.focus()
  })
  const onTreeKey = (ev: KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(ev.currentTarget.querySelectorAll<HTMLElement>('[role="treeitem"]'))
    const at = items.indexOf(ev.target as HTMLElement)
    const to = at < 0 ? null : ({ ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 } as Record<string, number>)[ev.key]
    if (to === undefined || to === null) return
    ev.preventDefault()
    items[Math.max(0, Math.min(to, items.length - 1))]?.focus()
  }
  const g = git.data?.git
  const fileName = content.data?.name ?? listed.find((entry) => entry.path === file)?.name ?? file ?? ''
  const atLine = opened?.line !== undefined && opened.path === file
  const rawUrl = (inline?: boolean) => api.rawFileUrl(sessionId, file ?? '', inline)
  // One list for a row's kebab and its right-click and long-press menu.
  const entryItems = (entry: Entry) => <>
    <MenuItem onClick={() => setPending({ kind: 'rename', entry })}>{m.rename_title()}</MenuItem>
    <MenuItem onClick={() => op.mutate(() => api.revealEntry(sessionId, entry.path))}>{m.ws_panel_reveal()}</MenuItem>
    <MenuItem onClick={() => op.mutate(() => api.openInVsCode(sessionId, entry.path))}>{m.ws_panel_open_vscode()}</MenuItem>
    <MenuSeparator />
    <MenuItem className="text-error" onClick={() => setPending({ kind: 'delete', entry })}>{m.delete()}</MenuItem>
  </>
  // One list for the toolbar's buttons and the empty area's menu; the managed source has neither.
  const newEntries = [{ kind: 'new-file', label: m.new_file(), Icon: FilePlus }, { kind: 'new-folder', label: m.new_folder(), Icon: FolderPlus }] as const
  const renderTree = (tree: ReactElement) => (
    <div className="file-tree min-h-0 flex-1 overflow-y-auto p-1">
      {managed ? tree : <ContextMenu label={m.ws_panel_files()} trigger={tree}>{newEntries.map(({ kind, label }) => <MenuItem key={kind} onClick={() => setPending({ kind })}>{label}</MenuItem>)}</ContextMenu>}
      {listing.hasNextPage && <div className="flex flex-col items-center gap-1 border-t border-border-subtle py-1">
        {listing.isFetchNextPageError && <ErrorState error={listing.error} />}
        <IconButton variant="ghost" label={m.ws_panel_load_more()} aria-disabled={listing.isFetching} aria-busy={listing.isFetchingNextPage} onClick={(event) => {
          if (listing.isFetching) return
          pageFocus.current = { button: event.currentTarget, pageIndex: listing.data?.pages.length ?? 0 }
          void listing.fetchNextPage({ cancelRefetch: false })
        }}><ChevronsDown aria-hidden="true" /></IconButton>
      </div>}
    </div>
  )
  return (
    <>
      <div className="flex items-center gap-1 border-b border-border-subtle px-3 py-1" data-files-toolbar>
        {sourceControl}
        <span data-files-workspace={managed ? undefined : ''} className="min-w-0 flex-1 truncate font-mono text-xs text-muted" title={managed ? undefined : workspace}>{managed ? '' : `${workspace}${g?.is_git && g.branch ? ` · ${g.branch}${g.dirty ? ` (${g.dirty}±)` : ''}` : ''}`}</span>
        {!managed && <IconButton label={m.ws_panel_hidden()} active={showHidden} aria-pressed={showHidden} className="h-7 w-7" onClick={() => navigate(dir, !showHidden)}>{showHidden ? <Eye size={14} aria-hidden="true" /> : <EyeOff size={14} aria-hidden="true" />}</IconButton>}
        <IconButton label={m.refresh()} className="h-7 w-7" onClick={() => { void listing.refetch(); if (!managed) void git.refetch(); if (file) void content.refetch() }}><RefreshCw size={14} aria-hidden="true" /></IconButton>
      </div>
      {file ? (
        <FilePreviewPane
          active={active}
          file={file}
          fileName={fileName}
          content={content}
          managed={managed}
          local={false}
          atLine={atLine}
          opened={opened}
          rawUrl={rawUrl}
          draft={draft}
          saving={saving}
          onDraftChange={setDraft}
          onSave={(office) => { if (draft !== null && file) save.mutate({ path: file, draft, office }) }}
          {...(managed ? {} : { exportReport: {
            busy: exportReport.isPending,
            result: exported?.source === file ? exported.result : null,
            onExport: (format: ReportExportFormat) => exportReport.mutate({ path: file, format, revision: content.data?.revision }),
            onOpen: (path: string) => { if (exported) navigate(exported.result.folder, showHidden); setFile(path) },
          } })}
          onBack={() => setFile(null)}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {!managed && <div className="flex items-center gap-1 border-b border-border-subtle px-2 py-1 text-xs">
            <IconButton label={m.ws_panel_up()} className={cn('h-7 w-7', dropTarget === parentOf(dir) && dir !== '.' && 'bg-accent-bg')} disabled={dir === '.'} onClick={() => go(parentOf(dir))} {...(dir !== '.' ? dropProps(parentOf(dir)) : {})}><ArrowUp size={14} aria-hidden="true" /></IconButton>
            <span className="min-w-0 flex-1 truncate font-mono text-muted">{dir}</span>
            {newEntries.map(({ kind, label, Icon }) => <IconButton key={kind} label={label} className="h-7 w-7" onClick={() => setPending({ kind })}><Icon size={14} aria-hidden="true" /></IconButton>)}
            <a className="text-muted hover:text-text" href={appUrl(api.folderDownloadUrl(sessionId, dir)).href} aria-label={m.ws_panel_download()}><Download size={14} aria-hidden="true" /></a>
          </div>}
          {notice && (
            <div role="alert" className="flex items-center gap-2 border-b border-border-subtle px-3 py-1.5 text-xs text-error">
              <span className="min-w-0 flex-1 break-words">{notice}</span>
              <IconButton label={m.close()} className="h-5 w-5" onClick={() => setNotice(null)}><X size={12} aria-hidden="true" /></IconButton>
            </div>
          )}
          {renderTree(<div ref={treeRef} className={listing.hasNextPage ? undefined : 'min-h-full'} role="tree" aria-label={m.ws_panel_files()} onKeyDown={onTreeKey} onBlur={(ev) => { if (ev.relatedTarget && !ev.currentTarget.contains(ev.relatedTarget)) focusedRow.current = null }}>
            {listing.isPending && <LoadingState />}
            {listing.isError && !listing.isFetchNextPageError && <ErrorState error={listing.error} onRetry={() => { void listing.refetch() }} />}
            {listing.isSuccess && entries.length === 0 && <div role="status" className="p-3 text-xs text-muted">{listing.data.pages[0]?.unavailable ? m.ws_panel_managed_unavailable() : m.ws_panel_empty()}</div>}
            {entries.map((e, i) => {
              const path = paths[i] ?? ''
              const isDir = !!e.is_dir || e.type === 'dir' || e.type === 'directory'
              const entry: Entry = { path, name: e.name, isDir }
              const size = !isDir && e.size !== undefined && e.size !== null ? formatBytes(e.size) : ''
              const tabIndex = i === activeIndex ? 0 : -1
              const row = (
                <div key={path} role="none" className={cn('group flex items-center rounded-md hover:bg-hover', e.hidden && 'opacity-60', dropTarget === path && 'bg-accent-bg')} {...(isDir ? dropProps(path) : {})}>
                  <button
                    type="button"
                    role="treeitem"
                    aria-label={isDir ? m.ws_panel_entry_folder({ name: e.name }) : size ? m.ws_panel_entry_file_size({ name: e.name, size }) : m.ws_panel_entry_file({ name: e.name })}
                    tabIndex={tabIndex}
                    onFocus={(ev) => { focusedRow.current = ev.currentTarget; setCursor({ dir, path, index: i }) }}
                    draggable={!managed}
                    onDragStart={(ev) => { ev.dataTransfer.setData(DRAG_TYPE, path); ev.dataTransfer.effectAllowed = 'move' }}
                    onDragEnd={() => setDropTarget(null)}
                    onClick={() => (isDir ? go(path) : setFile(path))}
                    className="file-item flex min-w-0 flex-1 items-center gap-2 px-2 py-1 text-left text-[12.5px] text-text"
                    title={path}
                  >
                    {isDir ? <Folder size={14} className="shrink-0 text-accent-text" aria-hidden="true" /> : <FileIcon size={14} className="shrink-0 text-muted" aria-hidden="true" />}
                    <span className="min-w-0 flex-1 truncate">{e.name}</span>
                    {size && <span className="text-xs text-muted">{size}</span>}
                  </button>
                  {!managed && <Menu
                    label={m.more_actions()}
                    align="end"
                    trigger={<IconButton label={m.more_actions()} tabIndex={tabIndex} className="h-6 w-6 [@media(hover:hover)]:opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[popup-open]:opacity-100"><MoreHorizontal size={14} aria-hidden="true" /></IconButton>}
                  >
                    {entryItems(entry)}
                  </Menu>}
                </div>
              )
              return managed ? row : <ContextMenu key={path} label={e.name} trigger={row}>{entryItems(entry)}</ContextMenu>
            })}
          </div>)}
        </div>
      )}
      {pending?.kind === 'new-file' && <NameDialog title={m.new_file()} label={m.new_file_prompt()} confirmLabel={m.create()} onClose={() => setPending(null)} onSubmit={(name) => submitName('file', name)} />}
      {pending?.kind === 'new-folder' && <NameDialog title={m.new_folder()} label={m.new_folder_prompt()} confirmLabel={m.create()} onClose={() => setPending(null)} onSubmit={(name) => submitName('dir', name)} />}
      {pending?.kind === 'rename' && <NameDialog title={m.rename_title()} label={m.rename_prompt()} initial={pending.entry.name} confirmLabel={m.save()} onClose={() => setPending(null)} onSubmit={(name) => { setNotice(null); const { path } = pending.entry; void rename.mutateAsync({ path, name }).catch(leavePreview(joinPath(parentOf(path), name))) }} />}
      <ConfirmDialog
        open={pending?.kind === 'delete'}
        onOpenChange={(o) => { if (!o) setPending(null) }}
        title={pending?.kind === 'delete' ? (pending.entry.isDir ? m.delete_dir_confirm({ name: pending.entry.name }) : m.delete_confirm({ name: pending.entry.name })) : ''}
        confirmLabel={m.delete()}
        cancelLabel={m.cancel()}
        danger
        onConfirm={() => { if (pending?.kind === 'delete') { const { path, isDir } = pending.entry; setNotice(null); remove.mutate({ path, call: () => api.deleteEntry(sessionId, path, isDir) }) } }}
      />
    </>
  )
}

/** Shared preview pane for workspace, managed, and read-only local files. */
function FilePreviewPane({ active, file, fileName, fileTitle, content, managed, local, atLine, opened, rawUrl, draft, saving, onDraftChange, onSave, exportReport, onBack }: {
  active: boolean
  file: string
  fileName: string
  fileTitle?: string | undefined
  content: ReturnType<typeof useQuery<Awaited<ReturnType<typeof api.readFile>>>>
  managed: boolean
  local: boolean
  atLine: boolean
  opened: OpenFileRequest | null
  /** The file's app-relative byte URL, as the server's access verdict resolves it. */
  rawUrl: (inline?: boolean) => string
  draft: Draft | null
  saving: Draft | undefined
  onDraftChange?: (text: string | null) => void
  onSave?: (office: boolean) => void
  exportReport?: { busy: boolean; result: ReportExportResult | null; onExport: (format: ReportExportFormat) => void; onOpen: (path: string) => void }
  onBack: () => void
}) {
  // TAL-2323: the line a read, search result, or file link opened the file at, selected and scrolled to once its text shows.
  const textRef = useRef<HTMLTextAreaElement>(null)
  const revealed = useRef<OpenFileRequest | null>(null)
  useEffect(() => {
    if (!opened?.line || opened.path !== file || !content.data || !textRef.current || revealed.current === opened) return
    revealed.current = opened
    revealLine(textRef.current, opened.line)
  }, [opened, file, content.data])
  const readError = content.error
  const sizeRefused = !managed && isApiError(readError) && readError.status === 413
  const sizeError = sizeRefused ? WorkspaceTextSizeErrorSchema.safeParse(readError.body).data : undefined
  // TAL-2652: a missing or unreadable file names why, and its byte actions follow the server, never the error alone.
  const accessRefusal = isApiError(readError) ? FileAccessErrorSchema.safeParse(readError.body).data : undefined
  const kind = sizeError ? undefined : content.data?.preview
  const media = kind === 'image' || kind === 'pdf' || kind === 'audio' || kind === 'video' ? kind : null
  const mediaUrl = rawUrl(kind === 'pdf')
  const failure = useMediaFailure(mediaUrl)
  // TAL-262: an Office preview saves only when the server marks it editable; otherwise it shows the server's reason.
  const office = kind === 'office' || (kind === 'document' && content.data?.office_format !== undefined)
  const downloadOnly = kind === 'binary' || (kind === 'document' && !office)
  const officeBlocked = office && content.data?.editable !== true
  const readOnly = local || !!sizeError || content.data?.read_only === true || (managed && (content.data?.read_only !== false || content.isError)) || officeBlocked
  const downloadLabel = m.ws_panel_download_file({ name: fileName })
  // A failed reread keeps the last read's data and any earlier load verdict; its refusal, not those, decides the byte actions.
  const loadVerdict = content.isError ? null : failure.verdict
  const canDownload = content.isError ? sizeError?.download_allowed === true
    : loadVerdict ? loadVerdict.data?.download_allowed === true
    : content.data?.download_allowed === true
  // Markdown, CSV and signed HTML show their rendered form until Edit opens the text; TAL-2323: a file opened at a line shows its text.
  const renderable = kind === 'markdown' || kind === 'csv' || (kind === 'html' && !!content.data?.preview_url)
  const rendered = draft === null && !atLine && renderable
  const text = draft?.text ?? saving?.text ?? content.data?.content ?? ''
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1 border-b border-border-subtle px-2 py-1 text-xs">
        <Button variant="ghost" onClick={onBack}><ArrowUp size={12} aria-hidden="true" /> {m.back()}</Button>
        <span className="min-w-0 flex-1 truncate font-mono text-muted" title={fileTitle}>{fileName}</span>
        {exportReport && kind === 'markdown' && content.data?.export?.supported && <ReportExportMenu capability={content.data.export} busy={exportReport.busy} onExport={exportReport.onExport} />}
        {canDownload && <Tooltip label={downloadLabel}><a className={iconButtonClass('ghost', 'h-7 w-7')} href={appUrl(rawUrl()).href} download aria-label={downloadLabel}><Download aria-hidden="true" /></a></Tooltip>}
      </div>
      {exportReport?.result && (
        <div role="status" className="flex flex-wrap items-center gap-x-2 border-b border-border-subtle px-2 py-1 text-[11px] text-muted">
          <span className="min-w-0 truncate">{m.ws_panel_exported({ folder: exportReport.result.folder })}</span>
          {exportReport.result.files.map(({ path, name }) => <button key={path} type="button" className="text-accent-text underline" onClick={() => exportReport.onOpen(path)}>{name}</button>)}
        </div>
      )}
      {content.isPending && <LoadingState />}
      {sizeError ? <ErrorState><span className="break-words">{sizeError.error}</span></ErrorState>
        : accessRefusal ? <FileAccessErrorState kind={accessRefusal.access_error} name={fileName} onRetry={() => { void content.refetch() }} />
        : content.isError && <ErrorState error={content.error} onRetry={() => { void content.refetch() }} />}
      {downloadOnly && <div className="p-3 text-xs text-muted">{m.ws_panel_binary({ size: formatBytes(content.data?.size) })}</div>}
      {/* Media and HTML frames mount only while the page is shown, so a hidden page stops playing; the selection stays. */}
      {active && media && loadVerdict && <div className="p-3"><MediaFailure name={fileName} failure={failure} /></div>}
      {active && media && content.data?.open_allowed && !content.isError && !loadVerdict && (
        <div className="flex min-h-0 flex-1 flex-col">
          <MediaPreview key={failure.key} kind={media} name={fileName} src={appUrl(mediaUrl).href} onError={failure.onError} />
          <div className="border-t border-border-subtle px-2 py-1.5 text-right text-[11px] text-muted">{formatBytes(content.data.size)}</div>
        </div>
      )}
      {content.data && !downloadOnly && (kind === 'text' || office || renderable || kind === 'html' || draft !== null) && (
        <div className="flex min-h-0 flex-1 flex-col">
          {rendered && kind === 'markdown' && <div className="min-h-0 flex-1 overflow-auto p-3 text-[13px]"><Markdown text={text} /></div>}
          {rendered && kind === 'csv' && <CsvTable rows={content.data.table ?? []} truncated={!!content.data.table_truncated} />}
          {rendered && kind === 'html' && active && content.data.preview_url && (
            // The server's preview URL serves the page and its relative assets with a sandbox CSP; the frame sandbox
            // repeats it without same-origin.
            <iframe src={appUrl(content.data.preview_url).href} title={file} sandbox="allow-scripts allow-popups" className="min-h-0 w-full flex-1 border-0 bg-white" />
          )}
          {!rendered && (
            <textarea ref={textRef} readOnly={readOnly} value={text} onChange={(e) => onDraftChange?.(e.target.value)} spellCheck={false} aria-label={m.ws_panel_preview()} className="min-h-0 flex-1 resize-none bg-code-bg p-3 font-mono text-[12px] text-pre-text outline-none" />
          )}
          <div className="flex items-center gap-2 border-t border-border-subtle px-2 py-1.5">
            {!local && rendered && !readOnly && onDraftChange && <Button variant="ghost" onClick={() => onDraftChange(text)}>{m.edit()}</Button>}
            {!local && !officeBlocked && onSave && <Button variant="primary" disabled={draft === null || readOnly || (!managed && saving !== undefined)} onClick={() => onSave(office)}>{m.save()}</Button>}
            {!local && draft !== null && onDraftChange && <Button variant="ghost" onClick={() => onDraftChange(null)}>{m.cancel()}</Button>}
            <span className="ml-auto text-[11px] text-muted">{officeBlocked ? content.data.edit_blocked_reason ?? m.ws_panel_read_only() : readOnly ? m.ws_panel_read_only() : ''}</span>
            {managed && <HelpTip label={m.ws_panel_write_semantics()}>{m.ws_panel_unconditional_save()}</HelpTip>}
            <span className="text-[11px] text-muted">{content.data.truncated ? m.logs_truncated({ n: content.data.lines ?? 0 }) : formatBytes(content.data.size)}</span>
          </div>
        </div>
      )}
    </div>
  )
}

const EXPORT_FORMAT_LABELS: Record<ReportExportFormat, () => string> = { md: m.ws_panel_export_format_md, docx: m.ws_panel_export_format_docx, pdf: m.ws_panel_export_format_pdf }
const EXPORT_REASONS: Record<string, () => string> = {
  documents_env_missing: m.ws_panel_export_reason_documents_env_missing,
  python_docx_missing: m.ws_panel_export_reason_python_docx_missing,
  needs_word: m.ws_panel_export_reason_needs_word,
  libreoffice_missing: m.ws_panel_export_reason_libreoffice_missing,
}

/** TAL-3242: the server's formats for a Markdown report; one it cannot write here stays disabled with its reason. */
function ReportExportMenu({ capability, busy, onExport }: { capability: ReportExportCapability; busy: boolean; onExport: (format: ReportExportFormat) => void }) {
  const label = m.ws_panel_export_report()
  return (
    <Menu label={label} align="end" trigger={<IconButton variant="ghost" label={label} className="h-7 w-7" aria-busy={busy} disabled={busy}>
      {busy ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <FileOutput aria-hidden="true" />}
    </IconButton>}>
      {capability.formats.map(({ format, available, reason }) => (
        <MenuItem key={format} disabled={!available} onClick={() => onExport(format)}>
          <span className="flex min-w-0 flex-col">
            <span>{EXPORT_FORMAT_LABELS[format]()}</span>
            {!available && <span className="text-[11px] text-muted">{(reason ? EXPORT_REASONS[reason] : undefined)?.() ?? m.ws_panel_export_reason_other()}</span>}
          </span>
        </MenuItem>
      ))}
    </Menu>
  )
}

/** A media file streamed from the raw route; a PDF uses the frameable inline response, which reports no load failure. */
function MediaPreview({ kind, name, src, onError }: { kind: 'image' | 'pdf' | 'audio' | 'video'; name: string; src: string; onError: () => void }) {
  if (kind === 'pdf') return <iframe src={src} title={name} className="min-h-0 w-full flex-1 border-0 bg-white" />
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-3">
      {kind === 'image' && <img src={src} alt={name} onError={onError} className="max-h-full max-w-full object-contain" />}
      {kind === 'audio' && <audio src={src} controls preload="metadata" aria-label={name} onError={onError} className="w-full" />}
      {kind === 'video' && <video src={src} controls preload="metadata" aria-label={name} onError={onError} className="max-h-full max-w-full" />}
    </div>
  )
}

/** The server's parsed CSV rows; the first row is the header. */
function CsvTable({ rows, truncated }: { rows: string[][]; truncated: boolean }) {
  const [head = [], ...body] = rows
  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <table className="border-collapse font-mono text-[12px]">
        <thead className="sticky top-0 bg-code-bg"><tr>{head.map((cell, i) => <th key={i} scope="col" className="border border-border-subtle px-2 py-1 text-left font-semibold whitespace-nowrap">{cell}</th>)}</tr></thead>
        <tbody>{body.map((row, r) => <tr key={r}>{row.map((cell, i) => <td key={i} className="border border-border-subtle px-2 py-1 whitespace-pre">{cell}</td>)}</tr>)}</tbody>
      </table>
      {truncated && <div className="p-2 text-[11px] text-muted">{m.ws_panel_csv_truncated({ n: body.length })}</div>}
    </div>
  )
}

/** Name prompt for new file, new folder and rename; it closes on submit and the tree shows the result at once. */
function NameDialog({ title, label, initial = '', confirmLabel, onSubmit, onClose }: { title: string; label: string; initial?: string; confirmLabel: string; onSubmit: (name: string) => void; onClose: () => void }) {
  const [name, setName] = useState(initial)
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }} title={title}>
      <form onSubmit={(e) => { e.preventDefault(); if (name.trim()) { onSubmit(name.trim()); onClose() } }} className="flex flex-col gap-3">
        <TextInput autoFocus value={name} onChange={(e) => setName(e.target.value)} aria-label={label} />
        <div className="flex justify-end gap-2"><Button onClick={onClose}>{m.cancel()}</Button><Button type="submit" variant="primary" disabled={!name.trim()}>{confirmLabel}</Button></div>
      </form>
    </Dialog>
  )
}
