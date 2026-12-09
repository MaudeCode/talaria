import '@testing-library/jest-dom/vitest'
import { afterEach, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { resetToastsForTests } from '../features/toast/toast'

// Component tests own synthetic session data. Feed behavior is exercised by the
// transcript hook's explicit transport mock and the browser's real SSE tests.
vi.mock('../api/sse', async (original) => ({
  ...await original<object>(),
  openSessionStream: () => ({ close: () => undefined, readyState: () => 1 }),
}))

// jsdom has no matchMedia: a page that reads a media query (Settings › Chat's phone rule, TAL-2160) renders as on a wide
// screen unless its test stubs one.
window.matchMedia ??= ((query: string) => ({ matches: false, media: query, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false })) as unknown as typeof window.matchMedia

// jsdom has no element scrollTo: the transcript calls it to follow the newest row, and Streamdown's streaming code block
// calls it to follow its last line. A test that asserts on scroll calls spies on this method.
if (!Reflect.has(HTMLElement.prototype, 'scrollTo')) HTMLElement.prototype.scrollTo = () => undefined

afterEach(() => {
  cleanup()
  // A dismissed toast stays in the module-global store until a real timer removes it; the next test must not read it (TAL-2602).
  resetToastsForTests()
  window.localStorage.clear()
  window.sessionStorage.clear()
})
