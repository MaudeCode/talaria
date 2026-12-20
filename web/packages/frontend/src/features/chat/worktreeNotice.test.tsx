import { describe, expect, it } from 'vitest'
import { createRef } from 'react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ComposerNotices } from '../composer/ComposerNotices'
import { worktreeNotice } from './worktreeNotice'

const shown = (session: Parameters<typeof worktreeNotice>[0]) => {
  const notice = worktreeNotice(session)
  return render(<ComposerNotices notices={notice ? [notice] : []} fallbackFocus={createRef()} />)
}

describe('worktreeNotice (TAL-2677)', () => {
  it('shows a retained worktree as one chip whose help carries the server restore command', async () => {
    const { container } = shown({ worktree_path: '/repo/.worktrees/hermes-1', worktree_branch: 'hermes/1', worktree_retained: true, worktree_restore_command: 'hermes worktree restore hermes-1' })
    const chip = container.querySelector('.composer-notice[data-notice="worktree-missing"]')
    expect(chip).toHaveTextContent('Worktree hermes/1 is gone')
    await userEvent.click(screen.getByRole('button', { name: 'Restore it in its repository with: hermes worktree restore hermes-1' }))
    expect(await screen.findByText((_, el) => el?.tagName === 'CODE' && el.textContent === 'hermes worktree restore hermes-1')).toBeVisible()
  })

  it('shows nothing while the worktree exists', () => {
    const { container } = shown({ worktree_path: '/repo/.worktrees/hermes-1', worktree_branch: 'hermes/1' })
    expect(container.querySelector('.composer-notices')).toBeNull()
  })
})
