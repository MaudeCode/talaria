import { describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'
import type { SessionRow } from '@maudecode/talaria-web-contracts'

vi.mock(import('@tanstack/react-router'), async (importOriginal) => ({ ...(await importOriginal()), useNavigate: () => vi.fn() }))
import { SessionContextMenu } from './SessionContextMenu'
import { Toaster } from '../toast/Toaster'
import * as api from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import { testQueryClient } from '../../test/fixtures'
import { sessionRowResult } from '../../test/responses'
import { teardownAll } from '../../stream/connection'

const writable: SessionRow = { session_id: 'mine', title: 'Mine', is_streaming: false, read_only: false, can_branch: true, can_pin: true, can_archive: true, can_delete: true, can_rename: true, can_move: true, can_duplicate: true, can_share: true, source_kind: 'webui', is_messaging_session: false, sort_ts: 0 }

async function menuItems(row: SessionRow): Promise<string[]> {
  render(<QueryClientProvider client={testQueryClient()}><SessionContextMenu row={row} active={false} /></QueryClientProvider>)
  await userEvent.click(screen.getByRole('button', { name: 'Conversation actions' }))
  return (await screen.findAllByRole('menuitem')).map((item) => item.textContent ?? '')
}

describe('SessionContextMenu', () => {
  it('offers only the actions the server allows for a delegated subagent child (TAL-312)', async () => {
    const items = await menuItems({ ...writable, session_id: 'child', source_tag: 'subagent', read_only: true, can_branch: false, can_pin: false, can_archive: false, can_delete: false, can_rename: false, can_move: false, can_duplicate: false })
    for (const refused of ['Rename', 'Pin', 'Move', 'Duplicate', 'Archive', 'Delete']) expect(items.some((t) => t.startsWith(refused)), refused).toBe(false)
    expect(items.some((t) => t.startsWith('Export'))).toBe(true)
  })

  it('keeps pin, archive and duplicate for a read-only import the server still lets Web organize', async () => {
    const items = await menuItems({ ...writable, session_id: 'import', read_only: true, can_branch: false, can_delete: false, can_rename: false, can_move: false })
    for (const offered of ['Pin', 'Duplicate', 'Archive']) expect(items.some((t) => t.startsWith(offered)), offered).toBe(true)
    for (const refused of ['Rename', 'Move', 'Delete']) expect(items.some((t) => t.startsWith(refused)), refused).toBe(false)
  })

  it.each([
    ['refuses sharing on a shared row', { session_id: 'claude', source_kind: 'claude_code', can_share: false, share_url: '/share/old' }, ['Copy share link', 'Revoke public link'], ['Share publicly', 'Refresh snapshot']],
    ['allows sharing', {}, ['Share publicly'], ['Refresh snapshot']],
    ['allows sharing on a shared row', { session_id: 'shared', share_url: '/share/old' }, ['Refresh snapshot'], ['Share publicly']],
    ['refuses deleting a row it still lets Web edit', { session_id: 'kept', can_delete: false }, ['Rename conversation', 'Move to project'], ['Delete conversation']],
    ['refuses renaming and moving a writable row (TAL-2478)', { session_id: 'locked', can_rename: false, can_move: false }, ['Delete conversation'], ['Rename conversation', 'Move to project']],
  ] as const)('follows the server where it %s (TAL-732)', async (_, extra, offered, refused) => {
    const items = await menuItems({ ...writable, ...extra })
    for (const name of offered) expect(items, name).toContain(name)
    for (const name of refused) expect(items, name).not.toContain(name)
  })

  it('starts with Open in new tab, which opens the conversation without an opener (TAL-699)', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    expect((await menuItems({ ...writable, session_id: 'a b' }))[0]).toBe('Open in new tab')
    await userEvent.click(screen.getByRole('menuitem', { name: 'Open in new tab' }))
    expect(open).toHaveBeenCalledWith(new URL('session/a%20b', document.baseURI).href, '_blank', 'noopener')
  })
})


it('removes confirmed deletion from every cached list and session resource', async () => {
  let answer!: (value: Awaited<ReturnType<typeof api.deleteSession>>) => void
  vi.spyOn(api, 'deleteSession').mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
  const qc = testQueryClient()
  for (const key of [keys.sessions.list({}), keys.sessions.list({ include_archived: true }), keys.sessions.search('Mine', {})]) {
    qc.setQueryData(key, { sessions: [writable, { ...writable, session_id: 'keeper' }] })
  }
  qc.setQueryData(keys.sessions.detail('mine'), { session: writable })
  qc.setQueryData(keys.sessions.usage('mine'), { usage: {} })
  render(<QueryClientProvider client={qc}><SessionContextMenu row={writable} active={false} /></QueryClientProvider>)
  await userEvent.click(screen.getByRole('button', { name: 'Conversation actions' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete conversation' }))
  await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
  await waitFor(() => expect(api.deleteSession).toHaveBeenCalledWith('mine'))
  expect(qc.getQueryData<{ sessions: SessionRow[] }>(keys.sessions.list({}))?.sessions).toHaveLength(2)
  act(() => { answer({ ok: true, state_db_cleanup_failed: false }) })
  await waitFor(() => expect(qc.getQueryData<{ sessions: SessionRow[] }>(keys.sessions.list({}))?.sessions.map((r) => r.session_id)).toEqual(['keeper']))
  expect(qc.getQueryData(keys.sessions.search('Mine', {}))).toEqual({ sessions: [{ ...writable, session_id: 'keeper' }] })
  expect(qc.getQueryData(keys.sessions.detail('mine'))).toBeUndefined()
  expect(qc.getQueryData(keys.sessions.usage('mine'))).toBeUndefined()
})

it('offers Undo after archiving from the menu, which unarchives the chat (TAL-3252)', async () => {
  vi.spyOn(api, 'archiveSession').mockImplementation((session_id, archived) => Promise.resolve(sessionRowResult('session.archive', { ...writable, session_id, archived })))
  render(<QueryClientProvider client={testQueryClient()}><SessionContextMenu row={writable} active={false} /><Toaster /></QueryClientProvider>)
  await userEvent.click(screen.getByRole('button', { name: 'Conversation actions' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Archive conversation' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Undo' }))
  expect(vi.mocked(api.archiveSession).mock.calls).toEqual([['mine', true], ['mine', false]])
})

it('retires the archive Undo when the profile or server context changes (TAL-3252)', async () => {
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1 })
  vi.spyOn(api, 'archiveSession').mockImplementation((session_id, archived) => Promise.resolve(sessionRowResult('session.archive', { ...writable, session_id, archived })))
  render(<QueryClientProvider client={testQueryClient()}><SessionContextMenu row={writable} active={false} /><Toaster /></QueryClientProvider>)
  await userEvent.click(screen.getByRole('button', { name: 'Conversation actions' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Archive conversation' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Undo' }).closest('[data-visible]')).toHaveAttribute('data-visible', 'true'))
  act(() => { teardownAll() })
  await userEvent.keyboard('{Meta>}z{/Meta}')
  expect(vi.mocked(api.archiveSession).mock.calls).toEqual([['mine', true]])
  vi.unstubAllGlobals()
})
