import type { Page } from '@playwright/test'
import type { ProvidersSchema } from '@maudecode/talaria-web-contracts'
import type { z } from 'zod'

/** Stubs `/api/providers` with `answer()`, a literal carrying the server's `setup` per row and its `groups` (TAL-2127, TAL-2136). */
export async function routeProviders(page: Page, answer: () => z.input<typeof ProvidersSchema>): Promise<void> {
  await page.route((url) => url.pathname === '/api/providers', (route) => route.fulfill({ json: answer() }))
}
