import { afterAll, beforeAll, expect, vi } from 'vitest'
import { removeFileTempDirs } from './temp-dir.js'

// Allow slow CI workers longer than the libraries' 1 s default. Stay below the 20 s
// test timeout so a failed wait reports its last assertion.
const waitTimeout = 15_000
const waitFor = vi.waitFor
vi.waitFor = (callback, options) => waitFor(callback, typeof options === 'number' ? options : { timeout: waitTimeout, ...options })
const poll = expect.poll
expect.poll = (callback, options) => poll(callback, { timeout: waitTimeout, ...options })
// Setup runs for every file, even when Vitest reuses the worker and its module cache, so no file passes on a stubbed
// global, environment variable, clock or spy.
afterAll(() => {
  vi.waitFor = waitFor
  expect.poll = poll
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

// Directories `tempDir` made outside a test outlive every test of the file. Their deletion grows with what the file
// made (worktrees.test.ts builds dozens of repositories) and outruns the 10 s hook default on a loaded runner, failing a
// file whose tests all passed (TAL-3227), so it gets its own two-minute ceiling.
afterAll(removeFileTempDirs, 120_000)

// Share the readers across isolated server directories. Capture the file's module after its SQLite
// mocks are installed, before any test can reset the module cache. Vitest runs afterAll in reverse order.
let stopWorkers: () => Promise<void>
beforeAll(async () => { stopWorkers = (await import('../sessions/state-db.js')).stopStateDbWorker })
afterAll(() => stopWorkers())
