import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { EnvKeyDeleteResultSchema, EnvKeyMutationResultSchema, EnvKeysListSchema } from './env-keys.js'

describe('environment keys shared contract fixture (TAL-2660)', () => {
  const fixture = JSON.parse(readFileSync(new URL('../../../../contracts/fixtures/env-keys.json', import.meta.url), 'utf8')) as {
    list: unknown
    set: unknown
    delete: unknown
    managed: unknown
  }

  it('validates list, set, delete, and managed envelopes with masked display values only', () => {
    const listed = EnvKeysListSchema.parse(fixture.list)
    expect(listed.sections.map((section) => section.id)).toEqual(['provider', 'tool', 'skill', 'setting', 'custom'])
    expect(listed.set_count).toBe(listed.sections.flatMap((section) => section.keys).filter((item) => item.is_set).length)
    expect(listed.total_count).toBe(listed.sections.flatMap((section) => section.keys).length)

    const mutated = EnvKeyMutationResultSchema.parse(fixture.set)
    expect(mutated.item.masked_value).toBe('sk-c...4433')

    const deleted = EnvKeyDeleteResultSchema.parse(fixture.delete)
    expect(deleted.removed).toBe(true)
    expect(deleted.item).toBeNull()

    const managed = EnvKeysListSchema.parse(fixture.managed)
    expect(managed.managed_install).toBe(true)
    expect(managed.can_add_custom).toBe(false)
    expect(managed.sections[0]?.keys[0]?.masked_value).toBe('***')
  })
})
