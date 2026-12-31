import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mergeSessionMessagesAppendOnly } from './merge.js'
import { stateDbMessageKey } from './state-db-identity.js'

vi.mock('./state-db-identity.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./state-db-identity.js')>()
  return { ...actual, stateDbMessageKey: vi.fn(actual.stateDbMessageKey) }
})

// TAL-1740: a merge serialises a local row's content only when a state.db row shares its role and timestamp.
describe('mergeSessionMessagesAppendOnly content keys without a marker (TAL-1740)', () => {
  const keyed = vi.mocked(stateDbMessageKey)
  const local = Array.from({ length: 1600 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `row ${i} `.repeat(50), timestamp: i }))
  // Only these local rows share a role and timestamp with a state.db row below.
  const sharing = [1598, 1599]
  const replay = { ...local[1598] }
  const sameBucket = { role: 'assistant', content: 'CLI edit', timestamp: 1599 }
  const cliTurn = { role: 'user', content: 'CLI turn', timestamp: 2000 }
  beforeEach(() => { keyed.mockClear() })

  it('keys only local rows sharing a state row bucket', () => {
    expect(mergeSessionMessagesAppendOnly(local, [replay, sameBucket, cliTurn], {})).toEqual([...local, sameBucket, cliTurn])
    const localKeyed = keyed.mock.calls.map(([m]) => local.indexOf(m as never)).filter((i) => i >= 0)
    expect(localKeyed).toHaveLength(sharing.length)
    expect(localKeyed).toEqual(sharing)
  })

  // An archived source key makes the merge without a marker fingerprint every row, the path that also builds the replay keys.
  const sourced = { ...cliTurn, _state_db_source_key: 'unmatched' }
  it('computes no row key twice in one merge', () => {
    expect(mergeSessionMessagesAppendOnly(local, [replay, sameBucket, sourced], {})).toEqual([...local, sameBucket, sourced])
    const rows = keyed.mock.calls.map(([m]) => m)
    expect(rows.length).toBe(new Set(rows).size)
  })
})
