import { oc, type OpenAPI } from '@orpc/contract'
import { z } from 'zod'
import { ReportExportCapabilitySchema, ReportExportInputSchema, ReportExportResultSchema } from '../report-export.js'
import { WorkspaceEntrySchema, WorkspacesSchema, DirListingSchema, FileAccessErrorKindSchema, FileAccessSchema, FileContentSchema, FileEntrySchema, FileReadSourceSchema, FileSourceSchema } from '../views.js'

const Json = z.unknown()
const tags = ['workspaces']
/** The workspace list after an add, rename or remove; the agent's workspace tools return it too (TAL-1170). */
export const WorkspacesMutation = z.object({ ok: z.literal(true), workspaces: z.array(WorkspaceEntrySchema) })


const FileSource = FileSourceSchema.optional()
const FileReadSource = FileReadSourceSchema.optional()
const SessionPath = z.object({ session_id: z.string(), path: z.string() })
const FileRevision = z.string().regex(/^[a-f0-9]{64}$/)
const FileReplacement = SessionPath.extend({
  content: z.string(),
  base_revision: FileRevision.optional().describe('Revision of the workspace file when editing started. A stale revision returns 409 with condition file_revision_conflict. Older clients may omit it.'),
})
const SavedFileRevision = FileRevision.optional().describe('Opaque revision of the committed workspace file after a conditional save.')
const FileRead = FileContentSchema.extend({
  source: FileReadSourceSchema.describe("Which store the reply reads: workspace files, the session's managed buffers, or an authorized read-only local file."),
  display_path: z.string().optional().describe('Display path for a read-only local file preview.'),
  revision: FileRevision.optional().describe('Opaque revision of this editable workspace file. Send it back as base_revision when saving.'),
  ...FileAccessSchema.pick({ download_allowed: true, open_allowed: true }).shape,
  export: ReportExportCapabilitySchema.optional().describe('TAL-3242: on a workspace Markdown preview, which formats `files.exportReport` can write. Absent on other previews and older servers.'),
})
export const WorkspaceTextSizeErrorSchema = z.object({
  error: z.string(),
  condition: z.literal('file_too_large'),
  max_bytes: z.number().int().min(1),
  download_allowed: z.literal(true).optional().describe('Returned only when a workspace read authorizes raw download of the same file.'),
})
export type WorkspaceTextSizeError = z.infer<typeof WorkspaceTextSizeErrorSchema>
const workspaceTextSizeResponse = {
  description: 'Workspace text exceeds the UTF-8 byte limit for preview or replacement.',
  content: { 'application/json': { schema: z.toJSONSchema(WorkspaceTextSizeErrorSchema, { target: 'openapi-3.0' }) as Record<string, unknown> } },
}
const workspaceTextSizeSpec = (op: OpenAPI.OperationObject): OpenAPI.OperationObject => ({ ...op, responses: { ...op.responses, 413: workspaceTextSizeResponse } })
/** TAL-2652: a read refused because the file is missing (404) or unreadable (403) names why and allows no byte action. */
export const FileAccessErrorSchema = z.object({
  error: z.string(),
  access_error: FileAccessErrorKindSchema,
  download_allowed: z.literal(false),
  open_allowed: z.literal(false),
})
export type FileAccessError = z.infer<typeof FileAccessErrorSchema>
const fileAccessResponse = (description: string) => ({ description, content: { 'application/json': { schema: z.toJSONSchema(FileAccessErrorSchema, { target: 'openapi-3.0' }) as Record<string, unknown> } } })
const fileReadSpec = (op: OpenAPI.OperationObject): OpenAPI.OperationObject => ({
  ...workspaceTextSizeSpec(op),
  responses: { ...workspaceTextSizeSpec(op).responses, 403: fileAccessResponse('The viewer or the server process may not read the file.'), 404: fileAccessResponse('The file or its session is missing.') },
})
const OkPath = z.object({ ok: z.literal(true), path: z.string() })
/** TAL-263: `token` is the grant from `files.escapeAuthorize`; `path` is workspace-relative and must sit under the granted symlink. */
const EscapeQuery = z.object({ session_id: z.string().optional(), token: z.string().optional(), path: z.string().optional() })
const EscapeReadOnly = { escape_read_only: z.literal(true).describe('Opened through an escape grant; clients offer no edits.') }
const DirectoryCursor = z.string().max(2048).regex(/^[0-2]:[A-Za-z0-9_-]{2,}$/)

export const workspacesContract = {
  workspaces: {
    list: oc.route({ method: 'GET', path: '/api/workspaces', tags }).output(WorkspacesSchema),
    suggest: oc.route({ method: 'GET', path: '/api/workspaces/suggest', tags }).input(z.object({ prefix: z.string().optional() })).output(z.object({
      suggestions: z.array(z.string()),
      prefix: z.string(),
      /** TAL-2141: each suggestion as the Add space browser shows it: its last folder and the input value that lists its children. */
      folders: z.array(z.object({ path: z.string(), name: z.string(), target: z.string() })).optional(),
      /** TAL-2141: the input value one folder above the prefix, for the browser's `..` row; null when the prefix is empty or the root. */
      parent: z.string().nullable().optional(),
      /** TAL-2141: the name a space added at the prefix gets when none is typed; null for an empty prefix. */
      default_name: z.string().nullable().optional(),
    })),
    add: oc.route({ method: 'POST', path: '/api/workspaces/add', tags }).input(z.object({ path: z.string(), name: z.string().optional(), create: Json.optional() })).output(WorkspacesMutation),
    remove: oc.route({ method: 'POST', path: '/api/workspaces/remove', tags }).input(z.object({ path: z.string() })).output(WorkspacesMutation),
    rename: oc.route({ method: 'POST', path: '/api/workspaces/rename', tags }).input(z.object({ path: z.string(), name: z.string() })).output(WorkspacesMutation),
    reorder: oc.route({ method: 'POST', path: '/api/workspaces/reorder', tags }).input(z.object({ paths: Json })).output(WorkspacesMutation),
  },
  files: {
    list: oc.route({ method: 'GET', path: '/api/list', tags: ['files'] }).input(z.object({
      session_id: z.string(),
      path: z.string().optional(),
      source: FileSource,
      show_hidden: z.enum(['0', '1']).optional().describe('Set to 1 to include dot-prefixed entries in a workspace listing. Omission or 0 hides them. Managed buffers ignore this parameter.'),
      cursor: DirectoryCursor.optional().describe('The previous page’s next_cursor. Use the same workspace directory and show_hidden setting. Managed buffers ignore this parameter.'),
    })).output(DirListingSchema.extend({
      next_cursor: DirectoryCursor.optional().describe('Continuation for the next workspace page. Omitted when there are no more rows.'),
    })),
    read: oc.route({ method: 'GET', path: '/api/file', tags: ['files'], spec: fileReadSpec }).input(SessionPath.extend({ source: FileReadSource })).output(FileRead),
    /**
     * TAL-2652: the access verdict for a `/api/file/raw` or `/api/media` URL the server shipped, decided by the same
     * resolution and open that route serves bytes through. Clients ask after a media element fails to load, because its
     * error event carries no status. Any other URL is refused with 400; nothing is fetched.
     */
    access: oc.route({ method: 'GET', path: '/api/file/access', tags: ['files'] }).input(z.object({ url: z.string().max(8192) })).output(FileAccessSchema),
    save: oc.route({ method: 'POST', path: '/api/file/save', tags: ['files'], spec: workspaceTextSizeSpec }).input(FileReplacement.extend({ source: FileSource })).output(OkPath.extend({ size: z.number().int(), source: FileSource, revision: SavedFileRevision })),
    /** TAL-262: saves an editable `.docx` preview's text as its paragraphs; `.xlsx` and `.pptx` are preview-only (400). */
    officeSave: oc.route({ method: 'POST', path: '/api/file/office-save', tags: ['files'] }).input(FileReplacement).output(FileContentSchema.extend({ ok: z.literal(true), path: z.string(), size: z.number().int(), revision: SavedFileRevision })),
    /**
     * TAL-3242: writes a workspace Markdown report as Markdown, Word and/or PDF into a fresh `<stem>-export` folder beside
     * it, through the Agent's report_export helper. 422 when the helper refuses (a dangling citation, an unexportable image,
     * no selected format available); 403 for a path, image or planned file outside the workspace or the export folder.
     */
    exportReport: oc.route({ method: 'POST', path: '/api/file/export-report', tags: ['files'] }).input(ReportExportInputSchema).output(ReportExportResultSchema),
    create: oc.route({ method: 'POST', path: '/api/file/create', tags: ['files'] }).input(SessionPath.extend({ content: z.string().optional() })).output(OkPath),
    createDir: oc.route({ method: 'POST', path: '/api/file/create-dir', tags: ['files'] }).input(SessionPath).output(OkPath),
    delete: oc.route({ method: 'POST', path: '/api/file/delete', tags: ['files'] }).input(SessionPath.extend({ recursive: Json.optional() })).output(OkPath),
    rename: oc.route({ method: 'POST', path: '/api/file/rename', tags: ['files'] }).input(SessionPath.extend({ new_name: z.string() })).output(z.object({ ok: z.literal(true), old_path: z.string(), new_path: z.string() })),
    move: oc.route({ method: 'POST', path: '/api/file/move', tags: ['files'] }).input(SessionPath.extend({ dest_dir: z.string().optional(), destination: z.string().optional() })).output(z.object({ ok: z.literal(true), old_path: z.string(), new_path: z.string() })),
    reveal: oc.route({ method: 'POST', path: '/api/file/reveal', tags: ['files'] }).input(SessionPath).output(OkPath),
    path: oc.route({ method: 'POST', path: '/api/file/path', tags: ['files'], summary: 'Absolute on-disk path of a workspace-relative path; the file need not exist.' }).input(SessionPath).output(OkPath),
    openVsCode: oc.route({ method: 'POST', path: '/api/file/open-vscode', tags: ['files'] }).input(SessionPath).output(OkPath),
    /**
     * TAL-263: a 300-second, read-only grant for one workspace symlink whose target sits outside the workspace. A directory
     * grant reaches the target's tree; a file grant reaches that file alone. Requires a same-origin `Origin` header; a
     * supplied `token` is refused. Any later change to the link expires the grant (403).
     */
    escapeAuthorize: oc.route({ method: 'POST', path: '/api/escape/authorize', tags: ['files'] })
      .input(z.object({ session_id: z.string().optional(), path: z.string().optional(), token: z.string().optional() }))
      .output(z.object({ token: z.string(), path: z.string(), is_dir: z.boolean(), expires_at: z.number(), expires_in: z.number().int(), read_only: z.literal(true) })),
    /** TAL-263: a granted directory listed under virtual workspace paths; nested links leaving the grant stay display-only. */
    escapeList: oc.route({ method: 'GET', path: '/api/escape/list', tags: ['files'] }).input(EscapeQuery)
      .output(DirListingSchema.extend({ path: z.string(), entries: z.array(FileEntrySchema.extend(EscapeReadOnly)), virtual_root: z.string(), read_only: z.literal(true) })),
    /** TAL-263: a granted file's content and preview kind; an `html` preview's `preview_url` frames `/api/escape/file/raw`. */
    escapeRead: oc.route({ method: 'GET', path: '/api/escape/file/read', tags: ['files'] }).input(EscapeQuery).output(FileContentSchema.extend(EscapeReadOnly)),
  },
}
