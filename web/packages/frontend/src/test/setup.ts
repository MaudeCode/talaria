import '@testing-library/jest-dom/vitest'
import { afterEach, vi } from 'vitest'
import { cleanup, configure } from '@testing-library/react'
import { resetToastsForTests } from '../features/toast/toast'

// Testing Library's findBy*/waitFor and vi.waitFor default to 1 s, a short deadline of their own: a lazy page chunk or a
// query that outlasts it on a loaded runner fails the test (TAL-3258). Every wait defaults to one ceiling, kept below the
// 20 s testTimeout so a wait that never settles still reports its last assertion rather than a bare test timeout.
configure({ asyncUtilTimeout: 15_000 })
const viWaitFor = vi.waitFor
vi.waitFor = (callback, options) => viWaitFor(callback, typeof options === 'number' ? options : { timeout: 15_000, ...options })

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
