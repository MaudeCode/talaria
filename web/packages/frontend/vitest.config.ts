import { defineConfig } from 'vitest/config'
import viteReact from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import { paraglideLocaleSplit } from './src/i18n/localeSplit'
import { hermesTheme } from './src/theme/themePlugin'

export default defineConfig({
  plugins: [viteReact({ compiler: true }), paraglideLocaleSplit('./src/paraglide'), hermesTheme()],
  resolve: { alias: [{ find: '~', replacement: fileURLToPath(new URL('./src', import.meta.url)) }, { find: /^@maudecode\/talaria-web-contracts$/, replacement: '@maudecode/talaria-web-contracts/browser' }] },
  test: {
    environment: 'jsdom',
    globals: false,
    setupFiles: ['./src/test/setup.ts'],
    // Sits above the 15 s wait ceiling src/test/setup.ts gives Testing Library and vi.waitFor.
    testTimeout: 20_000,
    include: ['src/**/*.test.{ts,tsx}', 'scripts/i18n-gate.test.ts', 'scripts/check-ui-rules.test.ts'],
    css: false,
  },
})
