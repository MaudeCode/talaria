import { globSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseSync, Visitor } from 'oxc-parser'
import { configDefaults, defineConfig } from 'vitest/config'

const serverTests = 'src/**/*.test.ts'
const stateDbLatencyTests = ['src/sessions/state-db-worker.test.ts']
const builtFrontendTests = ['src/built-frontend.test.ts']

// Only a top-level hook pins the whole file. A nested suite can opt back into the selected backend.
function pinsJson(file: string): boolean {
  const source = readFileSync(join(import.meta.dirname, file), 'utf8')
  if (!source.includes('useJsonStorage')) return false
  const { program, errors } = parseSync(file, source)
  if (errors.length) return false
  const pinned = program.body.some(statement =>
    statement.type === 'ExpressionStatement' && statement.expression.type === 'CallExpression'
    && statement.expression.callee.type === 'Identifier' && statement.expression.callee.name === 'useJsonStorage')
  if (!pinned || !source.includes('useSelectedStorage')) return pinned
  let mixed = false
  new Visitor({
    CallExpression({ callee }) {
      if (callee.type === 'Identifier' && callee.name === 'useSelectedStorage') mixed = true
    },
  }).visit(program)
  return !mixed
}

const storage = process.env.TALARIA_STORAGE
const exclude = [...configDefaults.exclude]
if (storage && storage !== 'json') exclude.push(...globSync(serverTests, { cwd: import.meta.dirname }).filter(pinsJson))

export default defineConfig({
  test: {
    environment: 'node',
    // Shared CI runners stall individual HTTP tests past the 5 s default under two workers.
    testTimeout: 20_000,
    // Raises vi.waitFor's 1 s default to a ceiling below testTimeout.
    setupFiles: ['src/test/setup.ts'],
    // TALARIA_STORAGE=postgres runs share one embedded Postgres (TAL-1067).
    globalSetup: ['src/test/postgres-global-setup.ts'],
    // Measure the event-loop budgets without another test file competing for the runner's CPU.
    projects: [
      { extends: true, test: { name: 'state-db-latency', include: stateDbLatencyTests, exclude, sequence: { groupOrder: 0 } } },
      { extends: true, test: { name: 'built-frontend', include: builtFrontendTests, exclude, sequence: { groupOrder: 1 } } },
      { extends: true, test: { name: 'server', include: [serverTests], exclude: [...exclude, ...stateDbLatencyTests, ...builtFrontendTests], sequence: { groupOrder: 2 } } },
    ],
  },
})
