import { describe, expect, it } from 'vitest'
import type { Message } from './session.js'
import { truncateContextForDisplayKeep } from './service.js'

const contents = (rows: Message[]): unknown[] => rows.map((row) => row.content)
const row = (role: string, content: string, uid = content): Message => ({ role, content, message_uid: uid })

/** #5096: the context of a cut transcript ends where the transcript does, found by row id (TAL-3610). */
describe('truncateContextForDisplayKeep', () => {
  const [u1, a1, u2, a2] = [row('user', 'u1'), row('assistant', 'a1'), row('user', 'u2'), row('assistant', 'a2')]
  const full = [u1, a1, u2, a2]
  const summary = row('user', 'summary'), call = row('assistant', 'call'), result = row('tool', 'result')

  it.each([
    { name: 'drops the rows from the first removed one on, interleaved tool work included', context: [u1, a1, u2, call, result, a2], keep: 2, expected: ['u1', 'a1'] },
    { name: 'keeps the tool rows of the last kept reply', context: [u1, a1, call, result, u2, a2], keep: 2, expected: ['u1', 'a1', 'call', 'result'] },
    { name: 'ends at a kept prompt, before its tool rows', context: [u1, a1, u2, call, result, a2], keep: 3, expected: ['u1', 'a1', 'u2'] },
    { name: 'keeps a leading summary', context: [summary, u2, a2], keep: 3, expected: ['summary', 'u2'] },
    { name: 'ends after the last kept row when the first removed one is not in the context', context: [summary, u1, a1, call], keep: 2, expected: ['summary', 'u1', 'a1'] },
    { name: 'keeps the whole context when nothing is cut', context: [summary, call], keep: 4, expected: ['summary', 'call'] },
    { name: 'clears a context that names neither row', context: [summary, call, a2], keep: 2, expected: [] },
  ])('$name', ({ context, keep, expected }) => {
    expect(contents(truncateContextForDisplayKeep(structuredClone(context), full, keep))).toEqual(expected)
  })

  it('tells rows with the same text and time apart by id', () => {
    const twins = [row('user', 'ok', 'p1'), row('assistant', 'done', 'r1'), row('user', 'ok', 'p2'), row('assistant', 'done', 'r2')]
    expect(truncateContextForDisplayKeep(structuredClone(twins), twins, 2)).toEqual(twins.slice(0, 2))
  })

  it('tells rows apart when a recreated state.db hands their numbers out again', () => {
    const numbered = (generation: string, id: number, copy = ''): Message => ({ role: id % 2 ? 'user' : 'assistant', content: `${generation}${String(id)}`, message_id: `agent:row-${String(id)}${copy}`, _state_db_row_id: id, _state_db_generation: generation })
    const rows = [...[1, 2, 3, 4].map((id) => numbered('old', id)), ...[1, 2].map((id) => numbered('new', id, ':2'))]
    expect(contents(truncateContextForDisplayKeep(structuredClone(rows), rows, 4))).toEqual(['old1', 'old2', 'old3', 'old4'])
  })

  it('finds the Agent rows a transcript row stands for', () => {
    const partial: Message = { role: 'assistant', content: 'shown', message_id: 'x', _absorbed_message_uids: ['a1', 'call'] }
    expect(contents(truncateContextForDisplayKeep([u1, a1, call, u2], [u1, partial, { role: 'user', content: 'u2' }], 2))).toEqual(['u1', 'a1', 'call'])
  })
})
