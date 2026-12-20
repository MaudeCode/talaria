import { CheckpointDiffSchema } from '../checkpoint.js'
import { oc } from '@orpc/contract'
import { z } from 'zod'
import { DiffHunkSchema, GitInfoSchema } from '../views.js'

/** Workspace git panel, rollback checkpoints, worktrees, and upload receipts. */

const Json = z.unknown()
const Loose = z.record(z.string(), z.unknown())
const tags = ['git']

/** `additions` and `deletions` sum the listed files' line counts (TAL-2499). */
export const GitTotalsSchema = z.object({
  changed: z.number().int(), staged: z.number().int(), unstaged: z.number().int(), untracked: z.number().int(), conflicts: z.number().int(), additions: z.number().int(), deletions: z.number().int(),
})
/** `change_kind` is the file's display kind, from its conflict and untracked flags and then its `status` code (TAL-2499). */
export const GitFileSchema = z.object({
  path: z.string(), old_path: z.string().nullable(), workspace_path: z.string(), status: z.string(),
  change_kind: z.enum(['conflict', 'untracked', 'added', 'deleted', 'renamed', 'modified']), staged: z.boolean(), unstaged: z.boolean(), untracked: z.boolean(),
  diff_kind: z.enum(['staged', 'unstaged', 'branch']).describe('The diff this file opens: staged for staged-only changes, unstaged otherwise, including untracked and conflicted files; branch for every file of a branch-scope status.'),
  ignored: z.boolean(), conflict: z.boolean(), additions: z.number().int(), deletions: z.number().int(), binary: z.boolean(),
})
export const GitStatusSchema = z.object({
  is_git: z.boolean(), branch: z.string().optional(), upstream: z.string().optional(), ahead: z.number().int().optional(), behind: z.number().int().optional(),
  totals: GitTotalsSchema.optional(), files: z.array(GitFileSchema).optional(), truncated: z.boolean().optional(),
  noise_filtering: z.object({ filemode_only: z.number().int(), crlf_only: z.number().int(), active: z.boolean() }).optional(),
  detached: z.boolean().optional().describe('Branch scope only: HEAD is not on a branch.'),
  base_ref: z.string().nullable().optional().describe('Branch scope only: the ref the branch is compared against, the first of origin/HEAD, origin/main, origin/master, main and master that exists; null, with no files, when none exists or shares history with HEAD.'),
})
/**
 * `uncommitted` (the default) reads the working tree against HEAD; `branch` reads what HEAD committed since its merge base
 * with `base_ref` (`base...HEAD`), with `detached` and `base_ref` set (TAL-2646).
 */
export const GitScopeSchema = z.enum(['uncommitted', 'branch'])
export const GitRefSchema = z.object({ name: z.string(), sha: z.string(), updated: z.number().int(), updated_relative: z.string(), author: z.string(), subject: z.string(), upstream: z.string(), ahead: z.number().int(), behind: z.number().int() })
export const GitBranchesSchema = z.object({ is_git: z.literal(true), current: z.string(), detached: z.boolean(), head: z.string(), local: z.array(GitRefSchema), remote: z.array(GitRefSchema), upstream: z.string(), ahead: z.number().int(), behind: z.number().int() })
/** One file's diff; `hunks` is `diff` parsed (TAL-604), empty for a binary or too-large diff. */
export const GitDiffSchema = z.object({
  path: z.string(), kind: z.string(), binary: z.boolean(), too_large: z.boolean(), additions: z.number().int(), deletions: z.number().int(),
  diff: z.string(), signature: z.string().describe('Hex SHA-256 of the returned UTF-8 diff text.'), hunks: z.array(DiffHunkSchema),
})
export type GitDiff = z.infer<typeof GitDiffSchema>
/** Every git failure answers `{error, code}`; `code` is the classified reason (`not_a_repo`, `dirty_worktree`, ...). */
export const GitErrorSchema = z.object({ error: z.string(), code: z.string() })
/** One agent file checkpoint, newest first; `date_display` is the server's minute-precision rendering of `date`. */
export const CheckpointSchema = z.object({ id: z.string(), commit: z.string(), message: z.string(), date: z.string(), date_display: z.string(), files: z.number().int(), path: z.string() })

/**
 * A worktree chat's removal check. `removable` is false while a stream or terminal holds the worktree; `force_required`
 * is true when removal would lose uncommitted, untracked, or unpushed work and needs `force`.
 */
export const WorktreeStatusSchema = z.object({
  path: z.string(), exists: z.boolean(), listed: z.boolean(), dirty: z.boolean(), untracked_count: z.number().int(),
  ahead_behind: z.object({ ahead: z.number().int(), behind: z.number().int(), available: z.boolean(), upstream: z.string().nullable() }),
  locked_by_stream: z.boolean(), locked_by_terminal: z.boolean(), removable: z.boolean(), force_required: z.boolean(),
})
export type WorktreeStatus = z.infer<typeof WorktreeStatusSchema>

const SessionQuery = z.object({ session_id: z.string() })
/** A checkpoint target: a configured workspace path, or a session, whose own workspace (a worktree chat's included) it names. */
const RollbackTarget = z.object({ workspace: z.string().optional(), session_id: z.string().optional() })
const SessionBody = z.object({ session_id: z.string() })
const PathsBody = SessionBody.extend({ paths: z.union([z.array(Json), z.string()]).optional(), path: z.string().optional() })
const GitOk = z.object({ ok: z.literal(true), git: GitStatusSchema })
const RemoteResult = z.object({ ok: z.literal(true), message: z.string(), status: GitStatusSchema })
const CheckoutBody = SessionBody.extend({ ref: z.string(), mode: z.string(), new_branch: z.string().nullable().optional(), track: Json.optional(), dirty_mode: z.string().optional() })
const CheckoutResult = z.object({ ok: z.literal(true), git: GitStatusSchema, branches: GitBranchesSchema, current_branch: z.string(), message: z.string() })

export const gitContract = {
  gitInfo: oc.route({ method: 'GET', path: '/api/git-info', tags, summary: 'Lightweight branch badge for a session workspace.' }).input(SessionQuery).output(GitInfoSchema),
  git: {
    status: oc.route({ method: 'GET', path: '/api/git/status', tags }).input(SessionQuery.extend({ scope: GitScopeSchema.optional() })).output(z.object({ git: GitStatusSchema })),
    branches: oc.route({ method: 'GET', path: '/api/git/branches', tags }).input(SessionQuery).output(z.object({ branches: GitBranchesSchema })),
    diff: oc.route({ method: 'GET', path: '/api/git/diff', tags }).input(SessionQuery.extend({
      path: z.string().optional(), kind: z.string().optional(), staged: z.string().optional(), scope: GitScopeSchema.optional(),
      base: z.string().optional().describe('TAL-2637: a turn\'s `base_revision`. The diff then runs from that commit to the working tree (`kind` `base`), so a file the turn committed still shows its change; an untracked file shows all added. Overrides `kind`, `staged` and `scope`.'),
    })).output(z.object({ diff: GitDiffSchema })),
    stage: oc.route({ method: 'POST', path: '/api/git/stage', tags }).input(PathsBody).output(GitOk),
    unstage: oc.route({ method: 'POST', path: '/api/git/unstage', tags }).input(PathsBody).output(GitOk),
    discard: oc.route({ method: 'POST', path: '/api/git/discard', tags }).input(PathsBody.extend({ delete_untracked: Json.optional() })).output(GitOk),
    commit: oc.route({ method: 'POST', path: '/api/git/commit', tags }).input(SessionBody.extend({ message: z.string() })).output(z.object({ ok: z.literal(true), commit: z.string(), status: GitStatusSchema })),
    commitSelected: oc.route({ method: 'POST', path: '/api/git/commit-selected', tags }).input(PathsBody.extend({ message: z.string() })).output(z.object({ ok: z.literal(true), commit: z.string(), paths: z.array(z.string()), status: GitStatusSchema })),
    commitMessage: oc.route({ method: 'POST', path: '/api/git/commit-message', tags, summary: 'Generate a commit message for the staged diff through the auxiliary model.' }).input(SessionBody).output(z.object({ ok: z.literal(true), message: z.string(), truncated: z.boolean() })),
    commitMessageSelected: oc.route({ method: 'POST', path: '/api/git/commit-message-selected', tags }).input(PathsBody).output(z.object({ ok: z.literal(true), message: z.string(), truncated: z.boolean() })),
    fetch: oc.route({ method: 'POST', path: '/api/git/fetch', tags }).input(SessionBody).output(RemoteResult),
    pull: oc.route({ method: 'POST', path: '/api/git/pull', tags }).input(SessionBody).output(RemoteResult),
    push: oc.route({ method: 'POST', path: '/api/git/push', tags }).input(SessionBody).output(RemoteResult),
    checkout: oc.route({ method: 'POST', path: '/api/git/checkout', tags }).input(CheckoutBody).output(CheckoutResult),
    stashCheckout: oc.route({ method: 'POST', path: '/api/git/stash-checkout', tags }).input(CheckoutBody.omit({ dirty_mode: true })).output(CheckoutResult.extend({ stash_name: z.string(), stashed: z.boolean(), restored_stash: Loose.nullable(), restore_failed: z.boolean(), restore_error: z.string(), restore_stash: Loose.nullable() })),
  },
  rollback: {
    list: oc.route({ method: 'GET', path: '/api/rollback/list', tags: ['rollback'] }).input(RollbackTarget).output(z.object({ checkpoints: z.array(CheckpointSchema), workspace: z.string(), checkpoint_dir: z.string(), session_diff: CheckpointDiffSchema.optional() })),
    diff: oc.route({ method: 'GET', path: '/api/rollback/diff', tags: ['rollback'] }).input(RollbackTarget.extend({ checkpoint: z.string().optional(), id: z.string().optional() })).output(CheckpointDiffSchema),
    /**
     * Keeps the user's hand-edits unless `all` (TAL-1260). `kept_user_edits` are files left as the user edited them,
     * `skipped_oversize` files the checkpoint size cap kept out, `failed_deletes` Agent-created files that could not be removed
     * (each also an `errors` entry, so any client reports the restore as failed).
     */
    restore: oc.route({ method: 'POST', path: '/api/rollback/restore', tags: ['rollback'] }).input(RollbackTarget.extend({ checkpoint: z.string().optional(), id: z.string().optional(), all: z.boolean().optional() }).catchall(Json)).output(z.object({ ok: z.literal(true), checkpoint: z.string(), workspace: z.string(), files_restored: z.array(z.string()), files_restored_count: z.number().int(), errors: z.array(z.object({ file: z.string(), error: z.string() })), kept_user_edits: z.array(z.string()), skipped_oversize: z.array(z.string()), failed_deletes: z.array(z.string()) })),
  },
  worktree: {
    status: oc.route({ method: 'GET', path: '/api/session/worktree/status', tags: ['sessions'] }).input(SessionQuery).output(z.object({ status: WorktreeStatusSchema })),
    remove: oc.route({ method: 'POST', path: '/api/session/worktree/remove', tags: ['sessions'] }).input(z.object({ session_id: Json.optional(), force: Json.optional() })).output(z.object({ ok: z.literal(true), removed_path: z.string(), warnings: z.array(z.string()).nullable() })),
  },
  upload: {
    rollback: oc.route({ method: 'POST', path: '/api/upload/rollback', tags: ['files'], summary: 'Remove the successful prefix of one failed multi-file chat upload.' }).input(z.object({ session_id: Json.optional(), rollback_tokens: Json.optional() })).output(z.object({ ok: z.boolean(), rolled_back: z.number().int(), failed: z.number().int() })),
  },
}
