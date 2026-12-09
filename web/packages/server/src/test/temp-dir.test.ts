import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { tempDir } from './temp-dir.js'

describe('tempDir', () => {
  const made: string[] = []
  it('makes a directory the test can use', () => {
    made.push(tempDir('talaria-temp-dir-pass-'))
    expect(existsSync(made[0]!)).toBe(true)
  })
  it.fails('makes a directory in a test that then fails', () => {
    made.push(tempDir('talaria-temp-dir-fail-'))
    throw new Error('this test fails on purpose')
  })
  it('removed both directories once their tests ended', () => {
    expect(made).toHaveLength(2)
    expect(made.filter((dir) => existsSync(dir))).toEqual([])
  })
})
