import { vi, type Mock } from 'vitest'

type Endpoints = typeof import('../api/endpoints')
type Implementation = (...args: never[]) => unknown

// One mock for each function. The files of a shared worker reuse this module, so a component that an earlier file
// loaded calls the same mocks as the next file.
const mocks = new Map<string, Mock<Implementation>>()
function mockOf(name: string): Mock<Implementation> {
  const mock = mocks.get(name) ?? vi.fn<Implementation>(() => { throw new Error(`api/endpoints ${name} was called without a replacement: give it one with replaceEndpoints (src/test/endpoints.ts)`) })
  mocks.set(name, mock)
  return mock
}

/** The `api/endpoints` module setup gives every test: each function fails by name until a test replaces it. */
export const mockedEndpoints = (real: Endpoints): Endpoints =>
  Object.fromEntries(Object.entries(real).map(([name, value]) => [name, typeof value === 'function' ? mockOf(name) : value])) as unknown as Endpoints

/**
 * Replaces the named `api/endpoints` functions until the end of the test, so call it in `beforeEach` or in a test. A
 * replaced function is a mock: `vi.mocked(api.fetchSettings)` changes its answer and records its calls.
 */
export function replaceEndpoints(replacements: Partial<Endpoints>): void {
  for (const [name, value] of Object.entries(replacements)) if (typeof value === 'function') mockOf(name).mockImplementation(value)
}

/** Lets the named functions, or all of them, send their real request until the end of the test, for tests that answer at the transport. */
export async function callRealEndpoints(...names: (keyof Endpoints)[]): Promise<void> {
  const real = await vi.importActual<Endpoints>('../api/endpoints')
  replaceEndpoints(names.length ? Object.fromEntries(names.map((name) => [name, real[name]])) : real)
}

/** Setup's cleanup after each test: every function fails by name again and has no recorded call. */
export function resetEndpoints(): void {
  for (const mock of mocks.values()) mock.mockReset()
}
