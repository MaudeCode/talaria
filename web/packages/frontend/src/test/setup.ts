import '@testing-library/jest-dom/vitest'
import { afterAll, afterEach, expect, vi } from 'vitest'
import { cleanup, configure } from '@testing-library/react'
import { mockedEndpoints, resetEndpoints } from './endpoints'
import { keepFeedbackReset, resetLoadedFeedback } from './feedback'
import { resetToasts, spiedErrorToast, spiedToast } from './toasts'
// Loaded here so that resetToasts also clears the store for a test that mocks the module.
import '../features/toast/toast'

// Allow slow CI workers longer than the libraries' 1 s default. Stay below the 20 s
// test timeout so a failed wait reports its last assertion.
const waitTimeout = 15_000
configure({ asyncUtilTimeout: waitTimeout })
const viWaitFor = vi.waitFor
vi.waitFor = (callback, options) => viWaitFor(callback, typeof options === 'number' ? options : { timeout: waitTimeout, ...options })
const poll = expect.poll
expect.poll = (callback, options) => poll(callback, { timeout: waitTimeout, ...options })
// Setup runs for every file, even when Vitest reuses the worker and its module cache.
afterAll(() => {
  vi.waitFor = viWaitFor
  expect.poll = poll
  // Unstub first: a requestAnimationFrame stub installed over fake timers restores the fake clock's function.
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

// Component tests own synthetic session data. Feed behavior is exercised by the
// transcript hook's explicit transport mock and the browser's real SSE tests.
vi.mock('../api/sse', async (original) => ({
  ...await original<object>(),
  openSessionStream: () => ({ close: () => undefined, readyState: () => 1 }),
}))

// Vitest keeps a mock for one file, so setup registers these for each file. Their state lives in the modules they use,
// which the files of a shared worker reuse.
vi.mock(import('../api/endpoints'), async (original) => mockedEndpoints(await original()))
vi.mock(import('../features/settings/FeedbackDialog'), async (original) => keepFeedbackReset(await original()))
vi.mock(import('../features/toast/toast'), async (original) => spiedToast(await original()))
// Setup never loads errorToast: it would keep this toast module in a test that mocks its own.
vi.mock(import('../features/toast/errorToast'), async (original) => spiedErrorToast(await original()))

// jsdom has no matchMedia: a page that reads a media query (Settings › Chat's phone rule, TAL-2160) renders as on a wide
// screen unless its test stubs one.
window.matchMedia ??= ((query: string) => ({ matches: false, media: query, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false })) as unknown as typeof window.matchMedia

// jsdom has no element scrollTo: the transcript calls it to follow the newest row, and Streamdown's streaming code block
// calls it to follow its last line. A test that asserts on scroll calls spies on this method.
if (!Reflect.has(HTMLElement.prototype, 'scrollTo')) HTMLElement.prototype.scrollTo = () => undefined

afterEach(() => {
  cleanup()
  // A dismissed toast stays in the module-global store until a real timer removes it; the next test must not read it (TAL-2602).
  resetToasts()
  resetEndpoints()
  resetLoadedFeedback()
  // jsdom has no Clipboard API. user-event, or a test, puts one on the page, which the files of a shared worker reuse.
  Reflect.deleteProperty(navigator, 'clipboard')
  window.localStorage.clear()
  window.sessionStorage.clear()
})
