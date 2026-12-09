import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ensureSpawnHelperExecutable } from './terminal.js'
import { tempDir } from '../test/temp-dir.js'

function ptyRoot(mode: number | null): { root: string; helper: string } {
  const root = tempDir('talaria-node-pty-')
  const helper = join(root, 'prebuilds', 'darwin-arm64', 'spawn-helper')
  if (mode !== null) {
    mkdirSync(join(helper, '..'), { recursive: true })
    writeFileSync(helper, 'synthetic helper')
    chmodSync(helper, mode)
  }
  return { root, helper }
}

it("makes node-pty 1.1.0's non-executable prebuilt spawn-helper executable (TAL-384)", () => {
  const { root, helper } = ptyRoot(0o644)
  ensureSpawnHelperExecutable(root, 'darwin', 'arm64')
  expect(statSync(helper).mode & 0o777).toBe(0o755)
})

it('leaves an executable helper unchanged and ignores missing prebuilds', () => {
  const executable = ptyRoot(0o700)
  ensureSpawnHelperExecutable(executable.root, 'darwin', 'arm64')
  expect(statSync(executable.helper).mode & 0o777).toBe(0o700)
  const missing = ptyRoot(null)
  expect(() => { ensureSpawnHelperExecutable(missing.root, 'darwin', 'arm64') }).not.toThrow()
  expect(existsSync(join(missing.root, 'prebuilds'))).toBe(false)
})
