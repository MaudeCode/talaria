import { afterAll, vi } from 'vitest'
import { removeFileTempDirs } from './temp-dir.js'

// vi.waitFor's 1 s default is a short deadline of its own: a request that outlasts it on a loaded runner fails the
// test (TAL-2583). Every wait defaults to one ceiling, kept below the 20 s testTimeout so a wait that never settles
// still reports its last assertion rather than a bare test timeout.
const waitFor = vi.waitFor
vi.waitFor = (callback, options) => waitFor(callback, typeof options === 'number' ? options : { timeout: 15_000, ...options })

// Directories `tempDir` made outside a test outlive every test of the file. Their deletion grows with what the file
// made (worktrees.test.ts builds dozens of repositories) and outruns the 10 s hook default on a loaded runner, failing a
// file whose tests all passed (TAL-3227), so it gets its own two-minute ceiling.
afterAll(removeFileTempDirs, 120_000)
