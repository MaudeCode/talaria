import type { Session } from '@maudecode/talaria-web-contracts'
import { m } from '../../paraglide/messages.js'
import { HelpTip } from '../../ui/Field'
import type { ComposerNotice } from '../composer/ComposerNotices'

/** TAL-2677: the composer chip for a worktree chat whose worktree is gone, with the server's restore command behind its help. */
export function worktreeNotice(session: Pick<Session, 'worktree_retained' | 'worktree_branch' | 'worktree_path' | 'worktree_restore_command'> | null | undefined): ComposerNotice | null {
  if (!session?.worktree_retained) return null
  const command = session.worktree_restore_command
  return {
    id: 'worktree-missing', tone: 'warning',
    content: (
      <span className="flex min-w-0 items-center">
        <span className="truncate">{m.worktree_missing_chip({ name: session.worktree_branch ?? session.worktree_path ?? '' })}</span>
        {command && <HelpTip label={m.worktree_missing_help({ command })} className="shrink-0"><code>{command.split(' ').map((word, i) => <span key={i}>{i > 0 && ' '}<span className="whitespace-nowrap">{word}</span></span>)}</code></HelpTip>}
      </span>
    ),
  }
}
