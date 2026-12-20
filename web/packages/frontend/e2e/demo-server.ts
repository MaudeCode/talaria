import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CronHistoryDestination } from '@maudecode/talaria-web-contracts'
import type { SidecarResult } from '@maudecode/talaria-web-contracts/sidecar'
import { bootTestServer } from '../../server/dist/test/harness.js'
import { FakeSidecar } from '../../server/dist/sidecar/fake.js'
import { groupFixture } from '../../server/dist/test/group-fixture.js'
import { Session } from '../../server/dist/sessions/session.js'
import { writeEnvFile } from '../../server/dist/test/env-file.js'

/** The seeded chat with tool calls and thinking; `/session/<id>` opens its transcript. */
export const DEMO_SESSION_ID = '20261108_120000_demo'
export const DEMO_CRON_COMPLETIONS = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../contracts/fixtures/cron-completion-notifications.json'), 'utf8')) as {
  executions: NonNullable<SidecarResult<'cron.list'>['completions']>
  destination: CronHistoryDestination
}

const DAY = 86_400
const toolCall = (id: string, name: string, args: object) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
const choices = (topic: string) => [{ value: 'keep', label: `Keep ${topic}`, effect: 'Nothing changes.' }, { value: 'change', label: `Change ${topic}`, effect: `${topic} changes tonight.` }]
/** One decision review item as the harness toolset sends it. */
export const decisionItem = (id: string, topic: string) => ({ id, title: `${topic} policy`, question: `Should ${topic} change?`, explanation: `${topic} affects every chat.`, example: null, current: `${topic} stays as it is.`, recommendation: 'Keep it.', recommended_choice: 'keep', choices: choices(topic), technical: { detail: 'Set in config.yaml.', sources: ['https://example.com/docs'] } })
// Persisted shape from the Agent's cron store, as `packages/server/src/tools/crons.test.ts` uses it; synthetic ids only.
const job = (id: string, name: string, extra: object) => ({ id, name, prompt: `${name}: synthetic prompt`, schedule: { kind: 'cron', expr: '0 9 * * *', display: '0 9 * * *' }, repeat: { times: null, completed: 12 }, enabled: true, state: 'scheduled', next_run_at: '2026-11-10T09:00:00+00:00', last_status: 'ok', profile: null, toast_notifications: true, monitor: '', continuity: false, ...extra })

const BUNDLED_PLUGINS: Record<string, string> = {
  browser: 'browser_use browserbase firecrawl',
  dashboard_auth: 'basic drain nous self_hosted session_token',
  delegation: 'default',
  image_gen: 'deepinfra fal krea meta-ai openai openai-codex openrouter xai',
  platforms: 'a2a bluebubbles buzz dingtalk discord email feishu google_chat irc line matrix mattermost ntfy photon qqbot raft signal simplex slack sms teams telegram wecom weixin whatsapp whatsapp_cloud',
  video_gen: 'deepinfra fal openrouter xai',
  web: 'brave_free ddgs exa firecrawl keenable openai_native parallel perplexity searxng tavily xai',
  '': 'disk-cleanup google_meet security-guidance teams_pipeline',
}
const plugin = (key: string, name: string, extra: object) => ({ key, name, version: '1.0.0', description: `${name}: synthetic description`, enabled: true, kind: 'backend', activation: 'enabled', hooks: [], can_toggle: true, ...extra })
/** `plugins.list` rows: the Agent's own plugins (its four standalone ones off, as shipped) and the profile's `meshy` and `team-notes`; an exclusive backend has no switch. */
const DEMO_PLUGINS = [
  plugin('meshy', 'meshy', { version: '1.2.0', category: '', source: 'installed', kind: 'standalone', update_available: true, latest_revision: '1.3.0' }),
  plugin('team-notes', 'team-notes', { version: '0.3.1', description: 'Shared notes the agent can read and append to', category: '', source: 'installed', kind: 'standalone', enabled: false, activation: 'disabled' }),
  ...Object.entries(BUNDLED_PLUGINS).flatMap(([category, names]) => names.split(' ').map((name) => plugin(category ? `${category}/${name}` : name, name, {
    category, source: 'bundled',
    ...(category ? {} : { kind: 'standalone', enabled: false, activation: 'disabled' }),
    ...(category === 'image_gen' && name === 'fal' ? { kind: 'exclusive', activation: 'exclusive', is_active_provider: true, can_toggle: false, description: 'flux-2-klein, flux-2-pro, nano-banana-2' } : {}),
  }))),
]

/** A server whose fake sidecar answers `gateway.groups` from the group fixture: one discussion, "Design review", between two profiles. */
export async function discussionServer() {
  const sidecar = new FakeSidecar(), fixture = groupFixture(sidecar)
  const server = await bootTestServer({ sidecar, env: { TALARIA_WEB_SKIP_ONBOARDING: '1' }, deps: (deps) => {
    deps.profiles.list = () => Promise.resolve([
      { name: 'default', is_default: true, display_name: 'Writer', model: 'claude-sonnet-4-6', provider: 'anthropic' },
      { name: 'helper', display_name: 'Reviewer' },
    ])
  } })
  return { sidecar, fixture, server }
}

/**
 * A real server with synthetic data on the pages the replay server leaves empty: chats with a tool-call transcript and
 * token usage (Insights reads the same sessions), scheduled jobs, an open decision review and a discussion. Everything
 * is stored or answered server-side, so each page shows the server's own computed fields. `demo-tour.spec.ts` is its
 * check; `TOUR_SHOTS=<dir>` there saves a screenshot of every page. A failed seed closes the server before it throws.
 */
export async function bootDemoServer() {
  const { sidecar, fixture, server } = await discussionServer()
  try {
    return { server, sidecar, reviewId: await seed(server, sidecar, fixture) }
  } catch (error) {
    await server.close()
    throw error
  }
}

async function seed(server: Awaited<ReturnType<typeof discussionServer>>['server'], sidecar: FakeSidecar, discussion: ReturnType<typeof groupFixture>): Promise<string> {
  sidecar.respond('cron.list', () => ({
    jobs: [job('digest', 'Morning digest', { last_run_at: DEMO_CRON_COMPLETIONS.executions[0]!.finished_at }), job('backup', 'Weekly backup', { enabled: false, state: 'paused' }), job('audit', 'Dependency audit', { last_status: 'error', last_error: 'Synthetic failure: registry unreachable' })] as never[],
    completions: DEMO_CRON_COMPLETIONS.executions,
  }))
  // A config.yaml with a default model and two synthetic provider keys gives the model picker a catalog to show.
  writeFileSync(join(server.state, 'config.yaml'), '# demo\n')
  sidecar.respond('config.get', (params) => ({ path: join(params.profile_home, 'config.yaml'), exists: true, config: { model: { default: 'claude-sonnet-4-6', provider: 'anthropic' } } }))
  writeEnvFile(join(server.state, '.env'), { ANTHROPIC_API_KEY: 'sk-ant-demo-0000', OPENROUTER_API_KEY: 'sk-or-demo-0000' })
  // The main model's reasoning levels, so Settings › Models shows its effort and Show thinking rows (TAL-2078).
  sidecar.respond('models.reasoning_efforts', () => ({ efforts: ['low', 'medium', 'high'], supports_reasoning: true }))
  // TAL-2655: a fallback chain with a ready route, an unknown provider, a provider that left core and a missing key.
  const fallback = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../contracts/fixtures/fallback-check.json'), 'utf8'))
  sidecar.respond('providers.fallback_check', () => fallback.mixed.sidecar)
  // TAL-3243: FAL's image and video catalogs, as Agent v1.0.5 lists them.
  const mediaModels = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../contracts/fixtures/media-models.json'), 'utf8'))
  sidecar.respond('plugins.media_models', () => mediaModels.fal.sidecar)
  // TAL-2132: a stock Agent's plugins (v0.23.1's 62, by key) and two the profile installed, one with an update waiting.
  sidecar.respond('plugins.list', () => ({ plugins: DEMO_PLUGINS, supported_hooks: [] }))
  sidecar.respond('plugins.settings', () => ({ supported: true, plugins: [{ key: 'meshy', fields: [{ key: 'quality', type: 'enum', label: 'Quality', description: '', required: false, choices: ['draft', 'final'], value: 'draft' }] }, { key: 'image_gen/fal', fields: [{ key: 'model', type: 'string', label: 'Model', description: '', required: false, value: 'flux-2-pro' }] }] }))
  sidecar.respond('plugins.auto_update', () => ({ supported: true, auto_apply: true, check_hours: 6 }))
  // TAL-2932: a plugin-owned MCP server, connected, with the tool filter the Agent recorded (Settings › Tools › MCP).
  sidecar.respond('mcp.package_servers', () => JSON.parse(readFileSync(join(import.meta.dirname, '../../../../contracts/fixtures/mcp-package-servers.json'), 'utf8')))
  sidecar.respond('mcp.status', () => ({ servers: [{ name: 'pkg', connected: true, tools: 1, transport: 'stdio' }] }))
  // A time `hours` from now (negative: in the past).
  const resetIn = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString()
  // TAL-2664: team-notes' idle tasks: one ran, one failed and one no owner has seeded yet.
  const idleTask = (task: string, extra: object) => ({ plugin: 'team-notes', task, seeded: true, paused: false, run_count: 4, last_run_at: resetIn(-3), next_due_at: resetIn(21), interval_hours: 24, last_status: 'ok' as const, last_result: 'Compacted 12 notes', ...extra })
  const pausedTasks = new Set<string>()
  sidecar.respond('plugins.idle_task_set_paused', (params) => {
    if (params.paused) pausedTasks.add(params.task); else pausedTasks.delete(params.task)
    return idleTask(params.task, { paused: params.paused })
  })
  sidecar.respond('plugins.idle_tasks', () => ({ tasks: [
    idleTask('compact-notes', { paused: pausedTasks.has('compact-notes') }),
    idleTask('sync-index', { paused: pausedTasks.has('sync-index'), last_status: 'error', last_result: 'RuntimeError: index store unreachable' }),
    idleTask('weekly-digest', { seeded: false, run_count: 0, last_run_at: null, next_due_at: null, interval_hours: 168, last_status: null, last_result: null }),
  ] }))
  // TAL-2151: an Anthropic 5h window at 79% used, and the composer's quota chip on, so the chat page shows "21% left".
  // TAL-2513: a weekly and a model-only Opus window too, so the chip's detail lists windows with their resets.
  // TAL-2681: a Codex pool account at 90% of its weekly limit with banked resets (the sidecar's synthetic list), so
  // Insights › Quotas shows its Usage limit resets; spending one restores its windows to the provider's reread values.
  const codex = { list: JSON.parse(readFileSync(join(import.meta.dirname, '../../../sidecar/tests/fixtures/codex_reset_credits.json'), 'utf8')), session: 40, weekly: 90 }
  sidecar.respond('usage.pool_providers', () => ({ providers: ['openai-codex'], keys: {} }))
  sidecar.respond('usage.pool', (params) => ({ entries: params.provider === 'openai-codex' ? [{ credential_id: 'codex-work', label: 'work@example.test', status: 'available', unavailable_reason: null, retry_after: null, matches_api_key: false }] : [] }))
  sidecar.respond('usage.reset_credits', () => structuredClone(codex.list))
  sidecar.respond('usage.redeem_reset_credit', (params) => {
    Object.assign(codex.list.credits.find((c: { id: string }) => c.id === params.credit_id), { status: 'redeemed', redeemed_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') })
    Object.assign(codex, { session: 2, weekly: 11 })
    codex.list.available_count -= 1
    return { outcome: 'reset', http_status: null, windows_reset: 2, credits: structuredClone(codex.list) }
  })
  sidecar.respond('usage.account', (params) => ({ snapshot: params.provider === 'openai-codex'
    ? { provider: params.provider, available: true, title: 'Account limits', plan: 'Pro', details: [], windows: [
      { label: 'Session', used_percent: codex.session, limit_window_seconds: 18_000, reset_at: resetIn(3) },
      { label: 'Weekly', used_percent: codex.weekly, limit_window_seconds: 604_800, reset_at: resetIn(70) },
    ] }
    : { provider: params.provider, available: true, title: 'Claude limits', plan: 'max', details: [], windows: [
      { label: '5h', used_percent: 79, window_seconds: 18_000, reset_at: resetIn(2) },
      { label: 'Opus week', used_percent: 64, window_seconds: 604_800, reset_at: resetIn(100), scope: 'model' },
      { label: 'Weekly', used_percent: 38, window_seconds: 604_800, reset_at: resetIn(100) },
    ] } }))
  await server.deps.settings.save({ show_quota_chip: true })
  server.deps.agentConfig.invalidate()
  server.deps.catalog.invalidate()
  const workspace = server.workspace
  mkdirSync(workspace, { recursive: true })
  // TAL-1762: the default profile's job scripts, listed on Tasks › Scripts.
  mkdirSync(join(server.state, 'scripts', 'feeds'), { recursive: true })
  writeFileSync(join(server.state, 'scripts', 'backup-notes.sh'), '#!/bin/bash\n# Back up the notes vault to the NAS\nrsync -a ~/notes /mnt/nas\n')
  writeFileSync(join(server.state, 'scripts', 'feeds', 'collect_release_notes_from_every_upstream_repository.py'), '"""Collect release notes from every upstream repository the projects depend on."""\n')
  writeFileSync(join(server.state, 'scripts', 'disk-check.py'), 'print(1)\n')
  // The Agent's MemoryStore separates entries with a `§` line; the Memory page shows each as its own block.
  mkdirSync(join(server.state, 'memories'), { recursive: true })
  writeFileSync(join(server.state, 'memories', 'MEMORY.md'), 'Uses **TypeScript** for Web projects.\n§\nDeploys go through the `staging` host first.\n§\nRelease checklist:\n- Run the full suite\n- Tag `vX.Y.Z`\n')
  // TAL-2139: an Agent log with info, warning and error lines and a traceback, in the Agent's own format.
  mkdirSync(join(server.state, 'logs'), { recursive: true })
  writeFileSync(join(server.state, 'logs', 'agent.log'), [
    '2026-11-08 12:01:03,101 INFO gateway.run: connected to telegram',
    '2026-11-08 12:01:07,202 WARNING agent.providers: provider quota read took 4.2s',
    '2026-11-08 12:02:11,303 INFO agent.turn: session 20261108_120000 turn finished in 18.4s',
    '2026-11-08 12:03:40,404 ERROR tools.mcp: server "linear" failed to connect: 401',
    'Traceback (most recent call last):',
    '  File "tools/mcp/client.py", line 88, in connect',
    'ConnectionError: 401 Unauthorized',
    '2026-11-08 12:04:02,505 INFO cron.scheduler: job "Dependency audit" queued',
    '2026-11-08 12:04:19,606 WARNING plugins.loader: plugin web-exa missing EXA_API_KEY',
    '',
  ].join('\n'))
  const now = Math.floor(Date.now() / 1000)
  // TAL-2152: the seeded chat has four questions, so the chat page shows its outline.
  await server.deps.settings.save({ show_conversation_outline: true })
  const saveSession = (data: Record<string, unknown>) => server.deps.sessionStore.save(new Session({ profile: 'default', workspace, ...data }, { workspace, model: null }))

  await saveSession({
    session_id: DEMO_SESSION_ID, title: 'Audit the settings pages', model: 'claude-sonnet-4-6', model_provider: 'anthropic', pinned: true, input_tokens: 48_200, output_tokens: 3_900, estimated_cost: 0.31, created_at: now - 3600, updated_at: now - 600,
    messages: [
      { role: 'user', content: 'Audit the settings pages and tell me which ones need work.', timestamp: now - 3600 },
      { role: 'assistant', content: '', reasoning: 'Read the section components first, then compare each with the design system.', tool_calls: [toolCall('read', 'read_file', { path: 'src/features/settings/ChatSection.tsx' }), toolCall('grep', 'terminal', { command: 'grep -rn "settingKey" src/features/settings | wc -l' })], timestamp: now - 3590 },
      { role: 'tool', tool_call_id: 'read', content: 'export function ChatSection() {\n  // 87 lines\n}', timestamp: now - 3585 },
      { role: 'tool', tool_call_id: 'grep', content: '58', timestamp: now - 3580 },
      { role: 'assistant', content: '## Findings\n\n| Page | Problem |\n| --- | --- |\n| Chat | 19 controls in one group |\n| Sidebar | Destinations wrap inline |\n\n```ts\nconst groups = [\'Composer\', \'Transcript\']\n```\n\n1. Regroup **Chat** first.\n2. Then move the sidebar destinations into rows.', timestamp: now - 3500 },
      { role: 'user', content: 'Which of the two is riskier?', timestamp: now - 3000 },
      { role: 'assistant', content: 'The **Chat** regroup: it moves 19 controls, and two of them have deep links.', timestamp: now - 2950 },
      { role: 'user', content: 'Can the sidebar change ship first?', timestamp: now - 2000 },
      { role: 'assistant', content: 'Yes. It touches only the sidebar rows, so it cannot conflict with the regroup.', timestamp: now - 1950 },
      { role: 'user', content: 'Good. File tickets for both.', timestamp: now - 700 },
      { role: 'assistant', content: 'Filed two tickets and ordered them so they cannot conflict.', timestamp: now - 600 },
    ],
  })
  const older = [
    { title: 'Plan the release', model: 'claude-opus-4-6', daysAgo: 2, input: 91_000, output: 6_400 },
    { title: 'Fix the flaky upload test', model: 'gpt-5.2', daysAgo: 5, input: 23_500, output: 1_800 },
    { title: 'Draft the changelog', model: 'claude-sonnet-4-6', daysAgo: 9, input: 12_100, output: 2_250 },
  ]
  for (const [index, { title, model, daysAgo, input, output }] of older.entries()) {
    const at = now - daysAgo * DAY
    await saveSession({ session_id: `2026110${String(index + 1)}_090000_demo`, title, model, input_tokens: input, output_tokens: output, estimated_cost: input / 200_000, created_at: at, updated_at: at + 900, messages: [{ role: 'user', content: title, timestamp: at }, { role: 'assistant', content: `Done: ${title.toLowerCase()}.`, timestamp: at + 900 }] })
  }

  // TAL-2142: Settings › Extensions shows one gallery install and a gallery of three, one declaring what it can access.
  const extDir = join(server.state, 'extensions', 'flightdeck')
  mkdirSync(extDir, { recursive: true })
  writeFileSync(join(extDir, 'manifest.json'), JSON.stringify({ name: 'Flightdeck', version: '0.2.0', description: 'Live agent instruments beside the chat', panel: 'index.html', capabilities: ['lifecycle', 'session'], permissions: { webui_api: { read: ['session'], write: [] } } }))
  writeFileSync(join(extDir, 'index.html'), '<!doctype html><title>Flightdeck</title>')
  writeFileSync(join(server.state, 'extension-install-manifest.json'), JSON.stringify({ version: 1, installed: { flightdeck: { version: '0.2.0', files: ['manifest.json', 'index.html'], installed_at: '2026-11-01T00:00:00Z' } } }))
  const gallery = { extensions: [
    { id: 'flightdeck', name: 'Flightdeck', version: '0.2.0', description: 'Live agent instruments beside the chat' },
    { id: 'message-pins', name: 'Message Pins', version: '0.1.0', description: 'Pin individual messages in a conversation. Adds a pin button to each message and a header popover listing pinned messages with click-to-jump.', capabilities: ['manifest-bundle'], permissions: { webui_api: { read: ['session'], write: [] }, dom: { owned: true, mutates_core_views: true } }, homepage: 'https://example.com/message-pins' },
    { id: 'model-favorites', name: 'Model Favorites', version: '0.1.0', description: 'Star your most-used models in the composer model picker' },
    { id: 'rss-feeds', name: 'RSS Feeds', version: '0.1.0', description: 'RSS and Atom reader with keyword filters and AI summaries' },
  ] }
  const realFetch = server.deps.fetch
  ;(server.deps as { fetch: typeof fetch }).fetch = (input, init) => String(input instanceof Request ? input.url : input).endsWith('/registry.json') ? Promise.resolve(new Response(JSON.stringify(gallery), { status: 200 })) : realFetch(input, init)

  const review = await sidecar.serverRequest('server.decision_review_put', { caller_session_id: DEMO_SESSION_ID, title: 'Settings audit', items: [decisionItem('retention', 'Retention'), decisionItem('telemetry', 'Telemetry'), decisionItem('autosave', 'Autosave')] })
  if (!('result' in review)) throw new Error(JSON.stringify(review))

  // The group fixture stamps events near the epoch; a tour reads better with recent times.
  discussion.append('message.user', 'Review this proposal before Friday.').created_at = now - 1800
  discussion.append('message.member', 'The rollout plan looks right; the rollback step needs an owner.').created_at = now - 1700
  return (review.result as { review_id: string }).review_id
}
