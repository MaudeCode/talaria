import type { Page } from '@playwright/test'
import type { PluginsSchema } from '@maudecode/talaria-web-contracts'
import type { z } from 'zod'

/** Stubs `/api/plugins` with `answer(q)`, a literal carrying the server's `q` filter, `total`, groups and figures (TAL-2129, TAL-2132). */
export async function routePlugins(page: Page, answer: (q: string) => z.input<typeof PluginsSchema>): Promise<void> {
  await page.route((url) => url.pathname === '/api/plugins', (route) => route.fulfill({ json: answer(new URL(route.request().url()).searchParams.get('q') ?? '') }))
}
