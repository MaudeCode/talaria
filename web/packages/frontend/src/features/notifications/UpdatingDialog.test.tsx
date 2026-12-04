import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import type { UpdateNotification } from '../../contracts'
import { UpdatingDialog } from './UpdatingDialog'

/** TAL-2841's shared records, one per update state, as the server publishes them. */
const FIXTURES = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../../contracts/fixtures/update-progress.json'), 'utf8')) as Record<'installing' | 'waiting' | 'restarting' | 'succeeded' | 'failed', UpdateNotification>

function show(row: UpdateNotification, options: { reconnecting?: boolean; reconnectAttempt?: number } = {}) {
  const onAction = vi.fn()
  const onClose = vi.fn()
  const onHide = vi.fn()
  render(<UpdatingDialog target={row.target === 'agent' ? 'agent' : 'webui'} row={row} message={null} lost={false} reconnecting={options.reconnecting ?? false}
    reconnectAttempt={options.reconnectAttempt ?? 0} checking={false} actionPending={false} onAction={onAction} onCheckAgain={vi.fn()} onClose={onClose} onHide={onHide} />)
  return { dialog: screen.getByRole('dialog'), onAction, onClose, onHide }
}
const step = (dialog: HTMLElement, label: string) => within(dialog).getAllByRole('listitem').find((item) => item.querySelector('p')?.textContent === label)!
const times = (dialog: HTMLElement) => [...dialog.querySelectorAll('[data-step-time]')].map((node) => node.textContent)
const states = (dialog: HTMLElement) => [...dialog.querySelectorAll('li[data-step]')].map((item) => item.getAttribute('data-step'))

describe('UpdatingDialog step details (TAL-2843)', () => {
  it('uses the server waiting flag even without the legacy wait indicators', () => {
    const row = { ...FIXTURES.installing, waiting_for_restart: true }
    const { dialog } = show(row)
    expect(step(dialog, 'Downloading')).toHaveAttribute('data-waiting')
  })

  it('uses the server running flag even with a legacy waiting phase', () => {
    const row = { ...FIXTURES.waiting, waiting_for_restart: false }
    const { dialog } = show(row)
    expect(step(dialog, 'Waiting for 1 gateway task')).not.toHaveAttribute('data-waiting')
  })

  it('shows the installing step\'s measured download as a bar beside the versions', () => {
    const { dialog } = show(FIXTURES.installing)
    expect(dialog.querySelector('[data-update-summary]')).toHaveTextContent(/^1\.25\.2 → 1\.25\.3 · /)
    const bar = within(step(dialog, 'Downloading')).getByRole('progressbar', { name: 'Downloading' })
    expect(bar).toHaveAttribute('aria-valuenow', '3145728')
    expect(bar).toHaveAttribute('aria-valuemax', '8388608')
    expect(bar).toHaveAttribute('aria-valuetext', '3.0 MB of 8.0 MB')
    expect(within(dialog).queryByText('Output')).toBeNull()
  })

  it('lists what the gateway restart waits for on a waiting step, with Restart now and Restart later as symbol buttons', () => {
    const { dialog, onAction, onClose } = show(FIXTURES.waiting)
    expect(states(dialog)).toEqual(['done', 'done', 'done', 'active', 'pending', 'pending'])
    expect(times(dialog)).toEqual(['5s', '<1s', '25s', expect.any(String)])
    const waiting = step(dialog, 'Waiting for 1 gateway task')
    expect(waiting).toHaveAttribute('data-waiting')
    const waits = within(waiting).getByRole('list', { name: 'Waiting for' })
    expect(within(waits).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Gateway task'])
    const buttons = within(dialog).getAllByRole('button')
    expect(buttons.map((button) => [button.getAttribute('aria-label'), button.textContent])).toEqual([['Restart later', ''], ['Restart now', '']])
    fireEvent.click(buttons[1]!)
    expect(onAction).toHaveBeenCalledWith(FIXTURES.waiting.actions[0]!.id)
    fireEvent.click(buttons[0]!)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('offers only Hide while the server runs the update, and Hide keeps it running', () => {
    const { dialog, onHide, onClose } = show(FIXTURES.installing)
    const hide = within(dialog).getByRole('button')
    expect(hide).toHaveAccessibleName('Hide (keeps running)')
    fireEvent.click(hide)
    expect(onHide).toHaveBeenCalledOnce()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('keeps the output tail in a disclosure under the restarting step', () => {
    const { dialog } = show(FIXTURES.restarting)
    const restarting = step(dialog, 'Restarting Talaria Web')
    expect(within(within(restarting).getByRole('list', { name: 'Waiting for' })).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Plan the launch', 'Terminal'])
    const output = within(restarting).getByText('Output').closest('details')!
    expect(output).not.toHaveAttribute('open')
    expect(output.querySelector('pre')).toHaveTextContent('npm warn deprecated inflight@1.0.6 added 618 packages in 14s')
  })

  it('shows a succeeded update as the product, its version and duration, closing by itself', () => {
    const { dialog } = show(FIXTURES.succeeded)
    expect(within(dialog).getByRole('status')).toHaveTextContent(/^Talaria Web 1\.25\.3Updated in 1m 10sClosing…$/)
    expect(dialog.querySelector('[data-update-summary]')).toHaveTextContent('1.25.2 → 1.25.3 · 1m 10s')
    expect(within(dialog).queryByRole('button')).toBeNull()
  })

  it('times the whole update by the server\'s finish, not by its steps', () => {
    const { dialog } = show({ ...FIXTURES.succeeded, finished_at: '2026-12-03T10:00:50.000Z' })
    expect(dialog.querySelector('[data-update-summary]')).toHaveTextContent('1.25.2 → 1.25.3 · 50s')
  })

  it('shows a failed step\'s explanation and output', () => {
    const { dialog } = show(FIXTURES.failed)
    expect(states(dialog)).toEqual(['failed', 'pending', 'pending', 'pending'])
    const failed = step(dialog, 'Fetching')
    expect(failed).toHaveTextContent('fetch failed: Could not reach the remote repository.')
    expect(within(failed).getByText('Output').closest('details')!.querySelector('pre')).toHaveTextContent('fatal: unable to access the remote')
    expect(dialog.querySelector('[data-update-summary]')).toHaveTextContent(/^15s$/)
    expect(within(dialog).getByRole('button', { name: 'Close' })).toBeVisible()
  })

  it('lists the owner\'s four stopped-recovery reasons once under one summary line', () => {
    const reasons = [
      { subject: 'ai.hermes.dashboard', reason: 'readiness is unverified at its original endpoint' },
      { subject: 'ai.hermes.gateway', reason: 'configuration changed' },
      { subject: 'ai.hermes.gateway-homeassistant', reason: 'configuration changed' },
      { subject: 'ai.hermes.gateway-maggie', reason: 'configuration changed' },
    ]
    const { dialog } = show({
      ...FIXTURES.failed, phase: 'blocked', message: 'Automatic recovery could not finish.', failure_summary: '4 services could not recover', failure_reasons: reasons,
      detail: 'ai.hermes.dashboard readiness is unverified at its original endpoint; recovery remains owed.',
      steps: [{ id: 'gateway_restart', label: 'Restarted gateway', state: 'done' }, { id: 'recovery', label: 'Recovery couldn\'t finish', state: 'failed' }, { id: 'agent_ready', label: 'Agent responding', state: 'pending' }],
    })
    const failed = step(dialog, 'Recovery couldn\'t finish')
    expect(within(failed).getAllByText('4 services could not recover')).toHaveLength(1)
    expect(within(failed).getAllByRole('listitem').map((item) => item.textContent)).toEqual(reasons.map(({ subject, reason }) => `${subject}: ${reason}`))
    expect(failed.querySelectorAll('[data-dot="warning"]')).toHaveLength(4)
    expect(dialog).not.toHaveTextContent('remains owed')
  })

  it('names the read attempt while reconnecting', () => {
    const { dialog } = show(FIXTURES.restarting, { reconnecting: true, reconnectAttempt: 4 })
    expect(within(dialog).getByRole('status')).toHaveTextContent('Server offline, reconnecting · try 4')
  })
})
