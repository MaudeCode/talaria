import type { InsightsQuery } from './endpoints'

const checkpointTargetKey = (sessionId: string, workspace: string) => ['checkpoints', sessionId, workspace] as const

/** Query key families. Session refreshes use `invalidateSessionQueries` to preserve unrelated transcripts. */
export const keys = {
  toolsets: (sessionId: string | undefined, value: string[] | null, q: string) => ['toolsets', sessionId, value, q] as const,
  toolsetDefaults: ['toolset-defaults'] as const,
  executionModes: ['execution-modes'] as const,
  /**
   * TAL-1672: outside `sessions`, so session refreshes never reread an open inspector; the server's identity changes
   * with owner epoch, model and context, and a new identity is a new read.
   */
  contextDetail: (id: string, identity: string) => ['context-detail', id, identity] as const,
  /** TAL-3609: outside `sessions`: written from the server's answers and events, never fetched under this key. */
  messageQueue: (sessionId: string) => ['message-queue', sessionId] as const,
  bootstrap: ['bootstrap'] as const,
  whatsNew: (scope: string) => ['whats-new', scope] as const,
  auth: ['auth'] as const,
  settings: ['settings'] as const,
  profiles: ['profiles'] as const,
  agentImports: ['profile', 'imports'] as const,
  activeProfile: ['profile', 'active'] as const,
  models: ['models'] as const,
  /** TAL-2481: the server's searches of the catalog, one per query. */
  modelSearches: ['models', 'search'] as const,
  modelSearch: (q: string) => ['models', 'search', q] as const,
  /** TAL-1647: a chat's own effort; the model fields refetch it when the chat's model changes. */
  reasoning: (sessionId: string | null | undefined, model: string | null | undefined, provider: string | null | undefined) => ['reasoning', sessionId ?? null, model ?? null, provider ?? null] as const,
  providers: ['providers'] as const,
  /** TAL-3127: profile-scoped environment keys and secret settings, keyed per active profile and search query. */
  envKeys: {
    all: ['env-keys'] as const,
    list: (profile: string | undefined, q = '') => ['env-keys', profile ?? '', q] as const,
  },
  /** TAL-3243: the profile's image and video generation models. */
  mediaModels: ['media-models'] as const,
  mediaModelsFound: (query: object) => ['media-models', query] as const,
  /** TAL-2854: the profile's speaking voice, and one ElevenLabs voice search per source and filters. */
  speechVoice: ['speech', 'voice'] as const,
  speechVoices: (query: object) => ['speech', 'voices', query] as const,
  providerQuotas: ['providers', 'quotas'] as const,
  providerCostHistory: ['providers', 'cost-history', 'openrouter'] as const,
  /** TAL-2681: every quota source's banked usage-limit resets, which a quota refresh rereads, and one source's. */
  resetCreditsAll: ['providers', 'reset-credits'] as const,
  resetCredits: (source: string) => ['providers', 'reset-credits', source] as const,
  personalities: ['personalities'] as const,
  auxiliaryModels: ['models', 'auxiliary'] as const,
  fallbackCheck: ['models', 'fallback'] as const,
  transcribeCapability: ['transcribe', 'capability'] as const,
  feedbackDiagnostics: ['feedback', 'diagnostics'] as const,
  feedbackOptions: ['feedback', 'options'] as const,
  webPush: ['notifications', 'web-push'] as const,
  sessions: {
    all: ['sessions'] as const,
    list: (params: Record<string, string | boolean | number | undefined>) => ['sessions', 'list', params] as const,
    detail: (id: string) => ['sessions', 'detail', id] as const,
    status: (id: string) => ['sessions', 'status', id] as const,
    usage: (id: string) => ['sessions', 'usage', id] as const,
    /** TAL-1649: refreshed with the session's other per-session reads when its turn settles. */
    skills: (id: string) => ['sessions', 'skills', id] as const,
    worktree: (id: string) => ['sessions', 'worktree', id] as const,
    /** TAL-2641: the chat's native handoff, read while its dialog is open. */
    handoff: (id: string) => ['sessions', 'handoff', id] as const,
    search: (q: string, filters: object) => ['sessions', 'search', q, filters] as const,
  },
  projects: ['projects'] as const,
  prompts: ['prompts'] as const,
  commands: ['commands'] as const,
  /** TAL-2314: the server's palette rows, one read per typed prefix. */
  commandSuggestions: (prefix: string, sessionId: string | null) => ['commands', 'suggestions', prefix, sessionId] as const,
  pathCompletions: (sessionId: string, before: string) => ['chat', 'path-completions', sessionId, before] as const,
  /** TAL-1927: under `commands`, so a catalog refresh drops the decisions it made. */
  commandDecision: (text: string, sessionId: string | null) => ['commands', 'decision', sessionId, text] as const,
  commandExec: (sessionId: string | null) => ['command-exec', sessionId] as const,
  workspaces: ['workspaces'] as const,
  files: {
    lists: (workspace: string) => ['files', 'list', workspace] as const,
    /** One directory's listings, hidden entries shown or not. */
    dir: (workspace: string, path: string) => ['files', 'list', workspace, path] as const,
    list: (workspace: string, path: string, hidden: boolean, sessionId: string) => ['files', 'list', workspace, path, hidden, sessionId] as const,
    contents: (workspace: string) => ['files', 'content', workspace] as const,
    content: (workspace: string, path: string) => ['files', 'content', workspace, path] as const,
    git: (workspace: string) => ['files', 'git', workspace] as const,
    /** TAL-2652: one verdict per failed load of a byte URL; a retry is a new load and a new verdict. */
    access: (url: string, attempt: number) => ['files', 'access', url, attempt] as const,
  },
  checkpoints: {
    all: checkpointTargetKey,
    list: (sessionId: string, workspace: string) => [...checkpointTargetKey(sessionId, workspace), 'list'] as const,
    diff: (sessionId: string, workspace: string, id: string) => [...checkpointTargetKey(sessionId, workspace), 'diff', id] as const,
  },
  skills: { all: ['skills'] as const, list: ['skills', 'list'] as const, content: (name: string, file?: string) => ['skills', 'content', name, file ?? null] as const, revisions: (name: string, revision?: string, compareTo?: string) => ['skills', 'revisions', name, revision ?? null, compareTo ?? null] as const, replays: (name: string) => ['skills', 'replays', name] as const, usage: ['skills', 'usage'] as const },
  memory: ['memory'] as const,
  pendingWrites: (kind: 'skills' | 'memory') => ['pending-writes', kind] as const,
  crons: { blueprints: ['crons', 'blueprints'] as const, contextSources: (profile: string, editingId: string, excludeId: string, refs: string[]) => ['crons', 'context-sources', profile, editingId, excludeId, refs] as const, all: ['crons'] as const, lists: ['crons', 'list'] as const, list: (allProfiles: boolean) => ['crons', 'list', allProfiles] as const, status: ['crons', 'status'] as const, history: (id: string, profile?: string) => ['crons', 'history', id, ...(profile ? [{ profile }] : [])] as const, run: (id: string, filename: string, profile?: string) => ['crons', 'history', id, ...(profile ? [{ profile }] : []), filename] as const, output: (id: string) => ['crons', 'output', id] as const, deliveryOptions: ['crons', 'delivery-options'] as const, scripts: ['crons', 'scripts'] as const },
  kanban: { boards: ['kanban', 'boards'] as const, inspection: ['kanban', 'inspection'] as const, board: (slug: string | undefined) => ['kanban', 'board', slug ?? ''] as const },
  insights: ({ days, start, end }: InsightsQuery) => ['insights', days, start ?? null, end ?? null] as const,
  /** TAL-1964: one decision review; its session's `decision_review` events refresh it. */
  decisionReviews: ['decision-reviews'] as const,
  decisionReview: (id: string) => ['decision-review', id] as const,
  /** TAL-1967: one proposal; its session's `proposal` events refresh it. */
  proposal: (id: string) => ['proposal', id] as const,
  /** TAL-2152: outside the `sessions` family, so a stream event or a settled turn never rereads it; `revision` and a history cut do. */
  sessionOutline: (id: string, revision?: string) => revision === undefined ? ['session-outline', id] as const : ['session-outline', id, revision] as const,
  /** TAL-1968: one `show` block; it never changes, but an HTML block's frame grant is minted per read. */
  showBlock: (id: string) => ['show-block', id] as const,
  logs: (file: string, tail: number, q = '', level?: string) => ['logs', file, tail, q, level ?? 'all'] as const,
  onboarding: ['onboarding'] as const,
  extensions: { all: ['extensions'] as const, status: ['extensions', 'status'] as const, registry: ['extensions', 'registry'] as const, manifests: ['extensions', 'manifests'] as const },
  dashboard: ['dashboard'] as const,
  health: { agent: ['health', 'agent'] as const, system: ['health', 'system'] as const },
  updates: { check: ['updates', 'check'] as const, summary: ['updates', 'summary'] as const },
  updateNotifications: ['update-notifications'] as const,
  agentBackup: ['agent-backup'] as const,
  agentRestore: ['agent-restore'] as const,
  plugins: ['plugins'] as const,
  pluginCatalog: ['plugin-catalog'] as const,
  mcp: { all: ['mcp'] as const, servers: ['mcp', 'servers'] as const, tools: ['mcp', 'tools'] as const },
  connectors: { all: ['connectors'] as const, available: ['connectors', 'available'] as const, page: ['connectors', 'page'] as const, tools: (slug: string, q = '') => ['connectors', 'tools', slug, q] as const, operation: (opId: string) => ['connectors', 'operation', opId] as const },
  notes: { sources: ['notes', 'sources'] as const },
  approval: (sid: string) => ['approval', sid] as const,
  clarify: (sid: string) => ['clarify', sid] as const,
  yolo: (sid: string) => ['yolo', sid] as const,
  /** Under `sessions`, so a `sessions_changed` for the session refreshes its background work too (TAL-372). */
  background: (sid: string) => ['sessions', 'background', sid] as const,
  backgroundResult: (sid: string, taskId: string) => ['sessions', 'background', sid, 'result', taskId] as const,
  /** TAL-373: the Agents page's delegations; under `background(sid)`, so the same events refresh it. */
  backgroundAgents: (sid: string) => ['sessions', 'background', sid, 'agents'] as const,
  /** TAL-2684: the canonical Bot Chat's teammate requests; under `sessions`, so a `sessions_changed` refreshes them. */
  botDeliveries: (sid: string) => ['sessions', 'bot-deliveries', sid] as const,
  share: (token: string) => ['share', token] as const,
  streamStatus: (streamId: string) => ['stream', 'status', streamId] as const,
}
