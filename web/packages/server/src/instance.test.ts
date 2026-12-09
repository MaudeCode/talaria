import { realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadInstanceId } from './instance.js'
import { tempDir } from './test/temp-dir.js'

describe('loadInstanceId (TAL-2663)', () => {
  const stateDir = (): string => realpathSync(tempDir('talaria-instance-'))

  it('mints a private ID once and returns it on every later start from the same state directory', () => {
    const dir = stateDir()
    const id = loadInstanceId(dir)
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(statSync(join(dir, 'instance_id')).mode & 0o777).toBe(0o600)
    expect(loadInstanceId(dir)).toBe(id)
  })

  it('two fresh state directories get different IDs', () => {
    expect(loadInstanceId(stateDir())).not.toBe(loadInstanceId(stateDir()))
  })
})
