/** The built `talaria-web` bin: `self-check` loads the server graph and exits without touching state (TAL-1012). */
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { tempDir } from '../test/temp-dir.js'

it('self-check against the built dist exits 0 and leaves HOME untouched', () => {
  const home = tempDir('talaria-self-check-')
  const bin = join(import.meta.dirname, '../../dist/bin/talaria-web.js')
  execFileSync(process.execPath, [bin, 'self-check'], { env: { PATH: process.env.PATH, HOME: home, HERMES_HOME: join(home, '.hermes') }, timeout: 30_000, stdio: 'pipe' })
  expect(readdirSync(home)).toEqual([])
})
