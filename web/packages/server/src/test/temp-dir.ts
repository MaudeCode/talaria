import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished } from 'vitest'

const fileDirs: string[] = []

/**
 * A fresh directory under `parent` (the system temp directory by default), removed when the test that made it ends,
 * after its `afterEach` hooks, whether it passed or failed. One made outside a test (module scope, `beforeAll`) is
 * removed once the file's tests end (`src/test/setup.ts`).
 */
export function tempDir(prefix: string, parent = tmpdir()): string {
  const dir = mkdtempSync(join(parent, prefix))
  try {
    onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  } catch {
    fileDirs.push(dir)
  }
  return dir
}

export function removeFileTempDirs(): void {
  for (const dir of fileDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
}
