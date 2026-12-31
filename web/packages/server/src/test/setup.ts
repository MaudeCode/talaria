import { afterAll, expect, vi } from 'vitest'
import { removeFileTempDirs } from './temp-dir.js'

// Allow slow CI workers longer than the libraries' 1 s default. Stay below the 20 s
// test timeout so a failed wait reports its last assertion.
const waitTimeout = 15_000
const waitFor = vi.waitFor
vi.waitFor = (callback, options) => waitFor(callback, typeof options === 'number' ? options : { timeout: waitTimeout, ...options })
const poll = expect.poll
expect.poll = (callback, options) => poll(callback, { timeout: waitTimeout, ...options })

// Directories `tempDir` made outside a test outlive every test of the file. Their deletion grows with what the file
// made (worktrees.test.ts builds dozens of repositories) and outruns the 10 s hook default on a loaded runner, failing a
// file whose tests all passed (TAL-3227), so it gets its own two-minute ceiling.
afterAll(removeFileTempDirs, 120_000)
