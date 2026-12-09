/**
 * A test `Transport` held to the route contract on both sides (TAL-3033). Each request must name a route
 * `routeContract` or `RAW_ROUTES` defines and carry an input its schema accepts; each answer must match the route's
 * output schema. Anything else throws, so a test fails on a request no server would accept or an answer no server
 * would send, where `createMemoryAdapter` alone answers 404 or whatever it is given.
 *
 * Routes the test does not answer fall through to `createMemoryAdapter`, whose bootstrap and session fixtures it
 * keeps. The adapter is wrapped, not given an option: its route table matches exact `METHOD path` keys and hands
 * handlers the raw body, while contract routes carry `{param}` path segments and bracket-notation queries, and the
 * checks must surround its built-in fixtures as well as the test's own answers.
 */
import type { InferContractRouterInputs, InferContractRouterOutputs } from '@orpc/contract'
import { StandardBracketNotationSerializer } from '@orpc/openapi-client/standard'
import { RAW_ROUTES, routeContract } from '@maudecode/talaria-web-contracts'
import type { Transport, TransportRequest } from '../api/client'
import { createMemoryAdapter, type MemoryAdapterOptions } from '../schemas/adapters/memory'

type Contract = typeof routeContract
type Keys<T, P extends string = ''> = { [K in keyof T & string]: T[K] extends { '~orpc': unknown } ? `${P}${K}` : Keys<T[K], `${P}${K}.`> }[keyof T & string]
type At<T, K extends string> = K extends `${infer H}.${infer R}` ? H extends keyof T ? At<T[H], R> : never : K extends keyof T ? T[K] : never
/** A contract route by its client path, as `orpc()` calls it: `settings.save`, `files.list`. */
export type RouteKey = Keys<Contract>
type RouteInput<K extends RouteKey> = At<InferContractRouterInputs<Contract>, K>
export type RouteOutput<K extends RouteKey> = At<InferContractRouterOutputs<Contract>, K>
/** The test's answers: each gets the decoded, contract-checked input and returns the route's output. */
export type ContractRoutes = { [K in RouteKey]?: (input: RouteInput<K>, request: TransportRequest) => RouteOutput<K> | Promise<RouteOutput<K>> }

interface Schema { '~standard': { validate: (value: unknown) => { issues?: readonly unknown[] | undefined } | Promise<{ issues?: readonly unknown[] | undefined }> } }
interface Route { key: string; method: string; path: RegExp; params: string[]; input?: Schema | undefined; output?: Schema | undefined }

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
function route(key: string, method: string, path: string, input?: Schema, output?: Schema): Route {
  const params: string[] = []
  const source = path.split(/(\{\+?[^}]+\})/).map((part) => {
    const param = /^\{(\+?)([^}]+)\}$/.exec(part)
    if (!param) return escape(part)
    params.push(param[2]!)
    return param[1] ? '(.+)' : '([^/]+)'
  }).join('')
  return { key, method, path: new RegExp(`^${source}$`), params, input, output }
}

const ROUTES: Route[] = []
const walk = (node: object, prefix: string) => {
  for (const [name, value] of Object.entries(node)) {
    const spec = (value as { '~orpc'?: { route: { method?: string; path?: string }; inputSchema?: Schema; outputSchema?: Schema } })['~orpc']
    if (!spec) walk(value as object, `${prefix}${name}.`)
    else if (spec.route.path) ROUTES.push(route(`${prefix}${name}`, spec.route.method ?? 'POST', spec.route.path, spec.inputSchema, spec.outputSchema))
  }
}
walk(routeContract, '')
const RAW = RAW_ROUTES.map((raw) => ({ ...route(`${raw.method} ${raw.path}`, raw.method, raw.path), required: Object.entries(raw.query ?? {}).filter(([, query]) => query.required).map(([name]) => name) }))
const bracket = new StandardBracketNotationSerializer()

async function check(schema: Schema | undefined, value: unknown, what: string): Promise<void> {
  const result = schema ? await schema['~standard'].validate(value) : {}
  if (result.issues) throw new Error(`${what} fails its contract: ${JSON.stringify(result.issues)}`)
}

/** The route a request names and the input the server would decode from it, as oRPC's compact input structure does. */
async function resolve(req: TransportRequest): Promise<{ route: Route; input: unknown }> {
  const path = req.url.pathname.replace(/^.*?\/api\//, '/api/')
  const named = (candidate: { method: string; path: RegExp }) => candidate.method === req.method && candidate.path.test(path)
  const found = ROUTES.find(named)
  if (!found) {
    const raw = RAW.find(named)
    if (!raw) throw new Error(`No contract route for ${req.method} ${path}`)
    const missing = raw.required.filter((name) => !req.url.searchParams.has(name))
    if (missing.length) throw new Error(`${raw.key} request fails its contract: missing ${missing.join(', ')}`)
    return { route: raw, input: undefined }
  }
  const values = found.path.exec(path)!.slice(1).map(decodeURIComponent)
  const params = Object.fromEntries(found.params.map((name, index) => [name, values[index]]))
  const data: unknown = req.method === 'GET' ? bracket.deserialize([...req.url.searchParams.entries()]) : typeof req.body === 'string' ? JSON.parse(req.body) : undefined
  const input = data === undefined ? (found.params.length ? params : undefined) : data !== null && typeof data === 'object' && !Array.isArray(data) ? { ...params, ...data } : data
  await check(found.input, input, `${found.key} request`)
  return { route: found, input }
}

export function contractTransport(routes: ContractRoutes = {}, memory: MemoryAdapterOptions = {}): Transport & { calls: TransportRequest[] } {
  const fallback = createMemoryAdapter(memory)
  const calls: TransportRequest[] = []
  const transport = (async (req: TransportRequest) => {
    calls.push(req)
    const { route: found, input } = await resolve(req)
    const answer = (routes as Record<string, ((input: unknown, request: TransportRequest) => unknown) | undefined>)[found.key]
    const response = answer
      ? new Response(JSON.stringify(await answer(input, req)), { status: 200, headers: { 'Content-Type': 'application/json' } })
      : await fallback(req)
    if (response.ok && found.output) await check(found.output, await response.clone().json(), `${found.key} response`)
    return response
  }) as Transport & { calls: TransportRequest[] }
  transport.calls = calls
  return transport
}
