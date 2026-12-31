/** TAL-3607: a chat replay that reaches frames the journal never stored says so. Runs on the storage backend the run selects. */
import { afterAll, beforeAll, expect, it } from 'vitest'
import { journalEvent, type RunSummary } from '../sessions/journal.js'
import { bootTestServer, type TestServer } from '../test/harness.js'

let s: TestServer
let sid = ''
beforeAll(async () => {
  s = await bootTestServer()
  sid = (await s.deps.sessionStore.newSession()).session_id
})
afterAll(() => s.close())

/** A run whose journal holds only the rows with these sequences. */
const store = async (run: string, rows: [seq: number, event: string][], summary: RunSummary | null = null): Promise<void> => {
  await s.deps.sessionStore.deps.storage.journals.importRun(sid, run, { rows: rows.map(([seq, event]) => journalEvent(sid, run, seq, event, { text: String(seq) }, { createdAt: seq })), summary })
}
const replay = async (run: string, after: number) => (await s.sse(`/api/chat/stream?stream_id=${run}&after_seq=${String(after)}`, () => false))
  .map((frame) => frame.event === 'apperror' ? [frame.id, (frame.data as { type: string; terminal_state?: string }).type, (frame.data as { terminal_state?: string }).terminal_state] : [frame.id, frame.event])
/** Without an id, so a client whose cursor is past it still takes it. */
const resync = [null, 'interrupted', 'interrupted']

it.each<{ lost: string; rows: [number, string][]; after: number; expected: unknown[] }>([
  { lost: 'between two stored frames', rows: [[1, 'token'], [2, 'token'], [5, 'token'], [6, 'done']], after: 1, expected: [['run:2', 'token'], resync] },
  { lost: 'right after the cursor', rows: [[1, 'token'], [3, 'done']], after: 1, expected: [resync] },
  { lost: 'before the cursor of a client that got them live', rows: [[1, 'token'], [2, 'token']], after: 4, expected: [resync] },
])('a replay ends with the resync signal when frames $lost were lost', async ({ rows, after, expected }) => {
  await store('run', rows)
  expect(await replay('run', after)).toEqual(expected)
})

it('a replay of a run whose rows retention removed ends with the resync signal', async () => {
  await store('removed', [[1, 'token'], [2, 'done']])
  const summary = (await s.deps.journal.summary(sid, 'removed'))!
  await store('removed', [], { ...summary, journal_pruned: true })
  expect(await replay('removed', 1)).toEqual([resync])
})

it('a replay of a whole journal carries no resync signal', async () => {
  await store('whole', [[1, 'token'], [2, 'token'], [3, 'done']])
  expect(await replay('whole', 1)).toEqual([['whole:2', 'token'], ['whole:3', 'done']])
  expect(await replay('whole', 3)).toEqual([])
})
