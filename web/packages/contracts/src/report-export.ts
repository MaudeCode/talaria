import { z } from 'zod'

/**
 * TAL-3242: a previewed Markdown report exported through the Agent's bundled `report_export.py` (Agent v1.0.5+). The
 * server owns every path rule; the sidecar only runs the helper.
 */
export const REPORT_EXPORT_FORMATS = ['md', 'docx', 'pdf'] as const
export const ReportExportFormatSchema = z.enum(REPORT_EXPORT_FORMATS)
export type ReportExportFormat = z.infer<typeof ReportExportFormatSchema>

/**
 * Why the helper cannot write a format here, as the helper names it: `documents_env_missing` (the profile has no
 * documents environment, never built by an export), `python_docx_missing`, `needs_word` (PDF converts the Word file) and
 * `libreoffice_missing`. A later Agent may add codes; clients show those generically.
 */
export const ReportExportCapabilitySchema = z.object({
  supported: z.boolean().describe('False when the Agent ships no report_export helper (before v1.0.5) or the sidecar cannot answer; clients offer no export.'),
  formats: z.array(z.object({ format: ReportExportFormatSchema, available: z.boolean(), reason: z.string().nullable() }))
    .describe('Every format in md, docx, pdf order while supported; empty otherwise.'),
})
export type ReportExportCapability = z.infer<typeof ReportExportCapabilitySchema>

export const ReportExportInputSchema = z.object({
  session_id: z.string(),
  path: z.string().describe('Workspace-relative Markdown report.'),
  formats: z.array(ReportExportFormatSchema).min(1),
  base_revision: z.string().regex(/^[a-f0-9]{64}$/).optional().describe('Revision of the previewed report. A changed file returns 409 with condition file_revision_conflict.'),
})

/** The fresh `<stem>-export` folder beside the report (or `<stem>-export-<suffix>` when that exists) and each file written. */
export const ReportExportResultSchema = z.object({
  ok: z.literal(true),
  folder: z.string().describe('Workspace-relative folder holding the export.'),
  files: z.array(z.object({
    format: ReportExportFormatSchema,
    path: z.string().describe('Workspace-relative path of the written file.'),
    name: z.string().describe('The written file\'s name, shown as its link.'),
  })),
})
export type ReportExportResult = z.infer<typeof ReportExportResultSchema>

const HelperRefusal = { ok: z.boolean(), error: z.string().optional(), unavailable_codes: z.record(z.string(), z.string()).optional() }
/** Sidecar `report_export.*` methods; each runs the helper under the profile's documents interpreter, never building it. */
export const REPORT_EXPORT_SIDECAR_METHODS = {
  /** `supported: false` means the Agent has no helper and nothing ran. */
  'report_export.preflight': {
    params: z.object({ profile_home: z.string().min(1) }),
    result: z.object({ supported: z.boolean(), unavailable_codes: z.record(z.string(), z.string()) }),
  },
  /** The helper's `--plan`: the names it would write inside the export folder and the images it would read, relative to `base_dir`. */
  'report_export.plan': {
    params: z.object({ profile_home: z.string().min(1), report: z.string().min(1), base_dir: z.string().min(1), formats: z.array(ReportExportFormatSchema).min(1) }),
    result: z.looseObject({ ...HelperRefusal, writes: z.array(z.string()).default([]), reads: z.array(z.string()).default([]) }),
  },
  /** The helper's export into `out_dir`, which must not exist (`--fresh`); `outputs` maps each written format to its absolute path. */
  'report_export.export': {
    params: z.object({ profile_home: z.string().min(1), report: z.string().min(1), base_dir: z.string().min(1), formats: z.array(ReportExportFormatSchema).min(1), out_dir: z.string().min(1) }),
    result: z.looseObject({ ...HelperRefusal, out_dir: z.string().optional(), outputs: z.record(z.string(), z.looseObject({ path: z.string() })).optional() }),
  },
} as const
