import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Splits test files between a project that reuses each worker's module cache (`shared`) and one that gives every file
 * a fresh environment (`isolated`): files that replace modules, and `exceptions`, which each name their reason.
 */
export function splitByModuleMocks(root: string, files: string[], exceptions: ReadonlySet<string> = new Set()): { shared: string[]; isolated: string[] } {
  // Include typed mocks and calls split across lines, but not vi.mocked (a type helper).
  const isolates = (file: string): boolean =>
    exceptions.has(file) || /\bvi\s*\.\s*(?:mock|doMock|resetModules)\b/.test(readFileSync(join(root, file), 'utf8'))
  return { shared: files.filter(file => !isolates(file)), isolated: files.filter(isolates) }
}
