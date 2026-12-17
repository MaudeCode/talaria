/**
 * TAL-818: the Connectors page and connect card, composed from the sidecar's raw `connectors.*` answers. The policy model
 * follows the Agent desktop's (`apps/desktop/.../connectors/data/join.ts`): the member layer is the user's own rules and
 * the one a change writes; organization and role layers lock an app or tool off.
 */
import type { ConnectorDisplayAction, ConnectorOperationView, ConnectorsPage, ConnectorToolsView, ConnectorSignInOffer, SidecarResult } from '@maudecode/talaria-web-contracts'
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { updateDocument } from '../sessions/storage/document.js'
import type { DocumentBackend } from '../sessions/storage/backend.js'
import type { SidecarLike } from '../sidecar/client.js'
import { redactString } from '../redact.js'
import { appTitle, connectorLogo, mcpDisplayAction, mcpDoneState, rememberConnectorLogos, settledToolCount } from '../sessions/tool-display.js'

const OfferRecord = z.object({ guest_id: z.string(), offer_id: z.string(), visible: z.boolean() })

/** Page-result custody, separate from the Agent's install-wide schedule and backoff. */
export class ConnectorOffers {
  constructor(private readonly documents: DocumentBackend) {}

  view(home: string, sidecar: SidecarLike, dismiss?: string): Promise<ConnectorSignInOffer> {
    const key = createHash('sha256').update(home).digest('hex')
    // Keep a successful CAS through a storage revision retry; never claim the same native due offer twice.
    let claimed: z.infer<typeof OfferRecord> | null = null
    return updateDocument(this.documents, 'connector-offers', key, async (value) => {
      const parsed = OfferRecord.safeParse(value)
      let record = parsed.success ? parsed.data : null
      const status = await sidecar.call('connectors.offer.status', { profile_home: home }).catch(() => null)
      // Confirmed identity/ineligibility retires the result; unavailable reads retain this profile's generic prompt.
      if (status?.available && (!status.guest_id || !status.eligible)) record = null
      else if (status?.guest_id && record?.guest_id !== status.guest_id) record = null
      if (dismiss) {
        // Repeating the same acknowledgement is safe; another guest or a later offer cannot be dismissed.
        if (record?.offer_id === dismiss) record = { ...record, visible: false }
      } else if (status?.available && status.eligible && status.guest_id && !record?.visible) {
        if (!claimed && status.due_in === 0) {
          const claim = await sidecar.call('connectors.offer.claim', { profile_home: home, guest_id: status.guest_id })
          if (claim.available && claim.eligible && claim.claimed && claim.guest_id === status.guest_id) claimed = { guest_id: status.guest_id, offer_id: randomUUID(), visible: true }
        }
        if (claimed?.guest_id === status.guest_id) record = claimed
      }
      const visible = record?.visible === true
      const result: ConnectorSignInOffer = {
        available: status?.available ?? false, due: status?.available === true && status.eligible && status.due_in === 0, visible,
        offer_id: visible ? record!.offer_id : null,
        actions: visible ? status?.available && status.eligible ? ['sign_in', 'dismiss'] : ['dismiss'] : [],
        refresh_after: status?.due_in ? Math.max(1, Math.min(status.due_in, 30)) : 30,
      }
      return { value: record, result, skip: !value && !record }
    })
  }
}

type Policy = SidecarResult<'connectors.policy.get'>
type Body = Policy['layers'][number]['body']
type Catalog = SidecarResult<'connectors.catalog'>['connectors']
type Accounts = SidecarResult<'connectors.accounts'>['accounts']
type Tools = SidecarResult<'connectors.tools'>
type Snapshot = SidecarResult<'connectors.operation'>

interface Rules { allowed: Set<string> | null; denied: Set<string>; tools: Record<string, string[]>; tags: { enable: string[]; disable: string[] }; revision: string }

function rulesOf(body: Body, revision: string): Rules {
  const tools = Object.fromEntries(Object.entries(body.tools ?? {}).map(([slug, rule]) => [slug, rule.disable]))
  const tags = { enable: body.tags?.enable ?? [], disable: body.tags?.disable ?? [] }
  if (body.mode === 'unrestricted') return { allowed: null, denied: new Set(), tools: {}, tags: { enable: [], disable: [] }, revision }
  if (body.mode === 'deny-all') return { allowed: new Set(), denied: new Set(), tools: {}, tags: { enable: [], disable: [] }, revision }
  if (body.mode === 'allow') return { allowed: new Set(body.connectors ?? []), denied: new Set(), tools, tags, revision }
  return { allowed: null, denied: new Set(body.disabled_connectors ?? []), tools, tags, revision }
}

const PROBLEMS = new Set(['pending', 'failed', 'expired', 'revoked', 'inactive'] as const)
type Problem = typeof PROBLEMS extends Set<infer T> ? T : never
/** An account's gateway status while it is not active; a status this server does not know reads as `inactive`. */
const accountProblem = (status: string): Problem | null => status === 'active' ? null : PROBLEMS.has(status as Problem) ? status as Problem : 'inactive'

const FACETS = new Set(['read', 'write', 'destructive', 'unclassified'] as const)
type Facet = typeof FACETS extends Set<infer T> ? T : never
const facetOf = (facet: string): Facet => FACETS.has(facet as Facet) ? facet as Facet : 'unclassified'

/**
 * Catalog names by profile home, kept from the last catalog read so a connect card names `github` GitHub. TAL-2330: the read
 * also keeps each app's logo for its tool calls.
 */
const catalogNameCache = new Map<string, Record<string, string>>()
export function rememberCatalogNames(home: string, catalog: Catalog): Record<string, string> {
  void rememberConnectorLogos(catalog)
  const names = Object.fromEntries(catalog.map((row) => [row.slug, row.name]))
  catalogNameCache.set(home, names)
  return names
}
export const catalogNames = (home: string): Record<string, string> | undefined => catalogNameCache.get(home)

const allows = (rules: Rules, slug: string): boolean => (rules.allowed === null || rules.allowed.has(slug)) && !rules.denied.has(slug)

/** The member layer (null: none, so the rules are read-only) and every other layer. */
function layers(policy: Policy | null): { member: Rules | null; others: Rules[] } {
  const member = policy?.layers.find((layer) => layer.kind === 'member')
  return {
    member: member ? rulesOf(member.body, member.revision) : null,
    others: (policy?.layers ?? []).filter((layer) => layer.kind !== 'member').map((layer) => rulesOf(layer.body, layer.revision)),
  }
}

/** A layer's tag rules keep a tool off: it carries a disabled tag, or the layer enables tags and it carries none of them. */
const tagBlocks = (rules: Rules, hints: string[]): boolean =>
  rules.tags.disable.some((tag) => hints.includes(tag)) || (rules.tags.enable.length > 0 && !rules.tags.enable.some((tag) => hints.includes(tag)))

/**
 * TAL-3236: a name several accounts share gets " (n)" in list order, skipping a numbered form another account already uses,
 * so each row and its Disconnect confirmation name one account. Unique names stay as they are.
 */
function distinctNames(names: string[]): string[] {
  const taken = new Set(names)
  const next = new Map<string, number>()
  return names.map((name) => {
    if (names.indexOf(name) === names.lastIndexOf(name)) return name
    let n = next.get(name) ?? 1
    while (taken.has(`${name} (${n})`)) n++
    next.set(name, n + 1)
    taken.add(`${name} (${n})`)
    return `${name} (${n})`
  })
}

/**
 * `available: false` hides the page. Rules that cannot be read (`policy` null) fail closed: every app reads off and
 * read-only, and `rules_error` says why, instead of showing apps the rules may keep off as on.
 */
export function connectorsPage(catalog: Catalog, accounts: Accounts, policy: Policy | null, rulesError: string | null = null, signInRequired = false): ConnectorsPage {
  const { member, others } = layers(policy)
  const slugs = [...new Set([...catalog.map((row) => row.slug), ...accounts.map((row) => row.connector)])]
  const connectors = slugs.map((slug) => {
    const entry = catalog.find((row) => row.slug === slug)
    // Live accounts only (a reconnect retires the one it replaced), active first, then newest.
    const mine = accounts.filter((row) => row.connector === slug && !row.disabled)
      .sort((a, b) => Number(b.active) - Number(a.active) || b.created_at.localeCompare(a.created_at))
    const names = distinctNames(mine.map((row) => row.alias?.trim() || row.label))
    const orgLocked = others.some((rules) => !allows(rules, slug))
    return {
      slug, name: entry?.name || slug, description: entry?.description ?? '', category: entry?.category ?? '', logo_url: connectorLogo(slug),
      connected: mine.length > 0,
      accounts: mine.map((row, i) => ({ connection_id: row.connection_id, name: names[i]!, problem: accountProblem(row.status), status_reason: row.status_reason?.trim() || null, active: row.active, created_at: row.created_at })),
      // The switch shows what Hermes gets: an app another layer locks off reads off, whatever the member rule says.
      enabled: policy !== null && (member === null || allows(member, slug)) && !orgLocked,
      org_locked: orgLocked,
      rules_editable: member !== null && !orgLocked,
      tools_off: member?.tools[slug]?.length ?? 0,
    }
  })
  return { available: true, sign_in_required: signInRequired, connectors, policy_revision: member?.revision ?? null, rules_error: policy === null ? rulesError ?? 'Connector rules are unavailable.' : null }
}

/**
 * Each tool as Hermes gets it: on only when every layer allows the app, no layer turns the tool off by name or tag, and the
 * member rules leave it on. Its switch writes the member's tool rule, so it is editable only where that rule decides.
 * Unreadable rules fail closed: every tool reads off and read-only. A non-blank `q` keeps the tools whose name contains it, ignoring case.
 */
export function connectorTools(listing: Tools, policy: Policy | null, q = ''): ConnectorToolsView {
  const { member, others } = layers(policy)
  const slug = listing.connector
  const off = new Set(member?.tools[slug] ?? [])
  const appOn = policy !== null && (member === null || allows(member, slug)) && others.every((rules) => allows(rules, slug))
  const needle = q.trim().toLowerCase()
  return {
    connector: slug, policy_revision: member?.revision ?? null,
    tools: listing.tools.filter((tool) => tool.name.toLowerCase().includes(needle)).map((tool) => {
      // Another layer's name or tag rule locks the tool; the member's own tag rules keep it off without its switch deciding.
      const locked = others.some((rules) => (rules.tools[slug] ?? []).includes(tool.slug) || tagBlocks(rules, tool.hints))
      const memberTagOff = member !== null && tagBlocks(member, tool.hints)
      return {
        slug: tool.slug, name: tool.name, description: tool.description, facet: facetOf(tool.facet), deprecated: tool.deprecated,
        enabled: appOn && !off.has(tool.slug) && !locked && !memberTagOff, locked,
        // The Agent refuses a tool rule for an app the member rules keep off (`compose_tools_write`).
        editable: member !== null && appOn && !locked && !memberTagOff,
      }
    }),
  }
}

const UNRESOLVED = new Set(['pending', 'initiated', 'failed', 'expired'])

/** Only a valid https link without embedded credentials reaches a client; anything else is withheld rather than rendered as a link. */
function authorizationLink(raw: string | null | undefined): string | null {
  if (!raw) return null
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && !url.username && !url.password ? raw : null
  } catch {
    return null
  }
}

function cardDisplayAction(targets: readonly ConnectorOperationView['targets'][number][]): ConnectorDisplayAction | undefined {
  if (targets.length === 0) return undefined
  if (!targets.every((target) => target.kind === 'mcp' && target.display_action !== undefined)) return undefined
  const first = targets[0]!.display_action!
  if (targets.every((target) => target.display_action === first)) return first
  if (targets.every((target) => target.action === 'install')) return 'install'
  return undefined
}

/**
 * The moves the user may make on each target now (the Agent's transition table, `tools/connectors/contract.py`): skip any
 * unresolved target, retry a failed or expired one, approve an MCP install the card holds. A settled operation is frozen.
 * Only a chat card continues: the model is waiting on it.
 */
export function connectorOperation(snapshot: Snapshot, names: Record<string, string> = {}): ConnectorOperationView {
  const open = !snapshot.settled
  const targets = snapshot.targets.map((target): ConnectorOperationView['targets'][number] => {
    const local = target.kind !== 'connector'
    const actions: ('skip' | 'retry' | 'approve')[] = []
    if (open && local && target.state === 'pending') actions.push('approve')
    if (open && (target.state === 'failed' || target.state === 'expired')) actions.push('retry')
    if (open && UNRESOLVED.has(target.state)) actions.push('skip')
    const displayAction = mcpDisplayAction(target)
    const doneState = mcpDoneState(target)
    const toolCount = settledToolCount(target)
    const hideLaunch = target.action === 'remove' || target.removed === true
    return {
      name: target.name, title: names[target.name] ?? appTitle(target.name), kind: target.kind, state: target.state, detail: target.detail,
      connect_url: open && target.state === 'initiated' ? authorizationLink(target.connect_url) : null,
      // The Agent's consent line as written: redaction could mask part of the program the user is approving. Omitted on remove.
      launch: open && UNRESOLVED.has(target.state) && !hideLaunch ? target.launch ?? null : null,
      actions,
      // An approval (or a failed install's retry) sends the credentials the install still needs.
      env_fields: open && local && (target.state === 'pending' || target.state === 'failed') ? target.required_env.map((field) => ({ name: field.name, label: field.prompt.trim() || field.name, required: field.required, secret: field.secret })) : [],
      ...(target.action !== undefined ? { action: target.action } : {}),
      ...(target.update !== undefined ? { update: target.update } : {}),
      ...(target.disabled !== undefined ? { disabled: target.disabled } : {}),
      ...(target.removed !== undefined ? { removed: target.removed } : {}),
      ...(toolCount !== undefined ? { tool_count: toolCount } : {}),
      ...(displayAction !== undefined ? { display_action: displayAction } : {}),
      ...(doneState !== undefined ? { done_state: doneState } : {}),
    }
  })
  const cardAction = cardDisplayAction(targets)
  return {
    op_id: snapshot.op_id, settled: snapshot.settled, tool_call_id: snapshot.tool_call_id,
    outcome: open ? null : snapshot.targets.every((target) => target.state === 'connected') ? 'connected' : 'not_connected',
    can_continue: open && snapshot.owner === 'session',
    ...(cardAction !== undefined ? { card_action: cardAction } : {}),
    targets,
  }
}

/** TAL-1317: a canonical owner's operation, bound to that owner. The owner's detail text is redacted whatever the API redaction setting says. */
export function ownerConnection(snapshot: Snapshot, owner: NonNullable<ConnectorOperationView['owner']>, names?: Record<string, string>): ConnectorOperationView {
  const view = connectorOperation(snapshot, names)
  return { ...view, owner, can_wake: !view.settled && view.targets.some((target) => target.state === 'initiated'),
    targets: view.targets.map((target) => ({ ...target, detail: redactString(target.detail, true) })) }
}

/** The owner closed the operation with no final snapshot to read: the last view, frozen. */
export function settledConnection(view: ConnectorOperationView): ConnectorOperationView {
  return { ...view, settled: true, can_continue: false, can_wake: false,
    outcome: view.targets.every((target) => target.state === 'connected') ? 'connected' : 'not_connected',
    targets: view.targets.map((target) => ({ ...target, connect_url: null, launch: null, actions: [], env_fields: [] })) }
}

export interface ConnectorMove { action: ConnectorOperationView['targets'][number]['actions'][number] | 'continue' | 'wake'; target?: string | undefined; env?: Record<string, string> | undefined }

/**
 * The one gate every connection move passes: a move the operation offers now, with only the credentials its target asked
 * for. Continue ends the wait for the rest, so it never carries a row's move. Null when the operation does not offer it.
 */
export function offeredMove(view: ConnectorOperationView, { action, target, env }: ConnectorMove): ConnectorMove | null {
  if (action === 'wake') return view.can_wake ? { action } : null
  if (action === 'continue') return view.can_continue && target === undefined && env === undefined ? { action } : null
  const row = view.targets.find((candidate) => candidate.name === target && candidate.actions.includes(action))
  if (!row) return null
  const asked = Object.entries(env ?? {}).filter(([name]) => row.env_fields.some((field) => field.name === name))
  return { action, target: row.name, ...(asked.length ? { env: Object.fromEntries(asked) } : {}) }
}

/** Whether a connection move mutates local host state (non-hosted approve or retry) and requires server-owner authority. */
export function moveRequiresOwner(view: ConnectorOperationView, move: ConnectorMove): boolean {
  if (move.action !== 'approve' && move.action !== 'retry') return false
  const row = view.targets.find((candidate) => candidate.name === move.target)
  return row?.kind !== 'connector'
}
