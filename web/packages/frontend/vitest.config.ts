import { defineConfig } from 'vitest/config'
import { BaseSequencer, type TestSpecification } from 'vitest/node'
import viteReact from '@vitejs/plugin-react'
import { globSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { paraglideLocaleSplit } from './src/i18n/localeSplit'
import { hermesTheme } from './src/theme/themePlugin'
import fileTimes from './src/test/file-times.json'
import { dealShards } from './src/test/shards'

class TimedShards extends BaseSequencer {
  override shard(specs: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config
    if (!shard) return super.shard(specs)
    const file = (spec: TestSpecification) => relative(root, spec.moduleId)
    const mine = dealShards(specs.map(file), fileTimes, shard.count)[shard.index - 1] ?? []
    return Promise.resolve(mine.flatMap((path) => specs.filter((spec) => file(spec) === path)))
  }

  // Keeps each shard's slowest-first order, shared files before isolated ones. Vitest's default runs shared files last,
  // where one long file keeps the shard waiting while its other workers have nothing left to run.
  override sort(specs: TestSpecification[]): Promise<TestSpecification[]> {
    return Promise.resolve([...specs].sort((a, b) => Number(a.project.config.isolate) - Number(b.project.config.isolate)))
  }
}

const isolationExceptions = new Set([
  'src/api/client.test.ts', // Replaces the page's base URL and leaves a configured transport in the client singleton.
  'src/api/sse.test.ts', // Unmocks the stream transport that setup stubs for component tests.
  'src/lib/appRoot.test.ts', // Tests the first freeze of the page URL, which earlier imports can already have frozen.
])
const shared: string[] = []
const isolated: string[] = []
const patterns = ['src/**/*.test.{ts,tsx}', 'scripts/i18n-gate.test.ts', 'scripts/check-ui-rules.test.ts']
for (const file of globSync(patterns, { cwd: import.meta.dirname })) {
  // Include typed mocks and calls split across lines, but not vi.mocked (a type helper).
  const changesModules = /\bvi\s*\.\s*(?:mock|doMock|resetModules)\b/.test(readFileSync(join(import.meta.dirname, file), 'utf8'))
  if (changesModules || isolationExceptions.has(file)) isolated.push(file)
  else shared.push(file)
}

export default defineConfig({
  plugins: [viteReact({ compiler: true }), paraglideLocaleSplit('./src/paraglide'), hermesTheme(), {
    name: 'timed-shards',
    // Set only for a shard: a sequencer in the config would turn off `--sequence.shuffle.files`.
    configureVitest: ({ vitest }) => { if (vitest.config.shard) vitest.config.sequence.sequencer = TimedShards },
  }],
  resolve: { alias: [{ find: '~', replacement: fileURLToPath(new URL('./src', import.meta.url)) }, { find: /^@maudecode\/talaria-web-contracts$/, replacement: '@maudecode/talaria-web-contracts/browser' }] },
  test: {
    environment: 'jsdom',
    globals: false,
    setupFiles: ['./src/test/setup.ts'],
    // Sits above the 15 s wait ceiling src/test/setup.ts gives Testing Library and vi.waitFor.
    testTimeout: 20_000,
    projects: [
      { extends: true, test: { name: 'shared', include: shared, isolate: false } },
      { extends: true, test: { name: 'isolated', include: isolated, isolate: true } },
    ],
    css: false,
  },
})
