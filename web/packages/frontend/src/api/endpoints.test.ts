import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { configureClient, resetClientForTests, type TransportRequest } from './client'
import * as api from './endpoints'
import { loadedBuild, tabId } from '../app/tabBuild'
import { resetAppRootForTests } from '../lib/appRoot'
import { contractTransport } from '../test/contractTransport'
import { callRealEndpoints } from '../test/endpoints'

/**
 * TAL-3033: the owner table for the wrappers in `endpoints.ts` that do more than forward. A wrapper is forwarding-only
 * when its body is one `orpc()` call that passes its parameters unchanged (the parameter itself, or an object literal
 * holding each parameter as is under some key, or no input) with no call options; the generated client's types check
 * those. Every other wrapper has a row here: one that defaults, renames, converts, spreads or drops an argument, adds a
 * constant or a field from elsewhere, picks a route by an argument, sets a deadline or takes the caller's signal,
 * builds a URL, or uploads outside oRPC. Each row is the call and the request it must send through the contract
 * transport, which refuses an input the route's schema rejects; `deadline` is the `AbortSignal.timeout` the call
 * starts (30 s, the client default, when omitted; `null` for none) and `signal` says the caller's signal aborts the
 * request.
 */

interface Sent { method: string; path: string; query?: Record<string, string>; body?: unknown }
interface Row { name: string; call: (signal: AbortSignal) => unknown; sends: Sent; deadline?: number | null; signal?: true }

const REVISION = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const OLDER = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const NOTICE = '00000000-0000-4000-8000-000000000001'
const file = (name: string, type = 'text/plain') => new File(['data'], name, { type })
const bodyOf = (body: BodyInit): unknown => {
  if (typeof body === 'string') return JSON.parse(body)
  if (body instanceof FormData) return Object.fromEntries([...body.entries()].map(([key, value]) => [key, value instanceof File ? `file:${value.name}` : value]))
  if (body instanceof File) return `file:${body.name}`
  return body
}
const sent = (req: TransportRequest): Sent => {
  const query = Object.fromEntries(req.url.searchParams)
  return { method: req.method, path: req.url.pathname, ...(Object.keys(query).length ? { query } : {}), ...(req.body == null ? {} : { body: bodyOf(req.body) }) }
}
const fromUrl = (href: string): Sent => {
  const url = new URL(href, 'http://localhost/')
  return { method: 'GET', path: url.pathname, ...(url.search ? { query: Object.fromEntries(url.searchParams) } : {}) }
}

const ROWS: Row[] = [
  // Groups
  { name: 'fetchGroups', call: () => api.fetchGroups(), sends: { method: 'GET', path: '/api/groups', query: { offset: '0' } } },
  { name: 'fetchGroup', call: (signal) => api.fetchGroup('room-1', undefined, signal), sends: { method: 'GET', path: '/api/groups/view', query: { room_id: 'room-1' } }, deadline: null, signal: true },
  { name: 'fetchGroup before', call: () => api.fetchGroup('room-1', 7), sends: { method: 'GET', path: '/api/groups/view', query: { room_id: 'room-1', before_seq: '7' } } },
  { name: 'uploadGroupFile', call: () => api.uploadGroupFile('room-1', 'identity-1', file('notes.txt', '')), sends: { method: 'POST', path: '/api/groups/upload', body: { room_id: 'room-1', identity: 'identity-1', upload_id: expect.any(String), name: 'notes.txt', mime: 'application/octet-stream', data_base64: 'ZGF0YQ==' } } },
  { name: 'completePaths', call: (signal) => api.completePaths('s1', 'src/', signal), sends: { method: 'POST', path: '/api/chat/path-completions', body: { session_id: 's1', before: 'src/' } }, deadline: null, signal: true },
  // Auth
  { name: 'login', call: () => api.login('secret', { next: '/chat', mount_path: '/' }), sends: { method: 'POST', path: '/api/auth/login', body: { password: 'secret', next: '/chat', mount_path: '/' } } },
  { name: 'passkeyLogin', call: () => api.passkeyLogin({ id: 'cred-1', type: 'public-key' }, { next: '/chat' }), sends: { method: 'POST', path: '/api/auth/passkey/login', body: { id: 'cred-1', type: 'public-key', next: '/chat' } } },
  { name: 'passkeyRegister', call: () => api.passkeyRegister({ id: 'cred-1' }, 'Laptop'), sends: { method: 'POST', path: '/api/auth/passkey/register', body: { id: 'cred-1', name: 'Laptop' } } },
  { name: 'passkeyRegister unnamed', call: () => api.passkeyRegister({ id: 'cred-1' }), sends: { method: 'POST', path: '/api/auth/passkey/register', body: { id: 'cred-1' } } },
  // Settings, profiles, models
  { name: 'fetchModels', call: () => api.fetchModels(), sends: { method: 'GET', path: '/api/models' } },
  { name: 'fetchModels visit', call: () => api.fetchModels('session_visit', 'gpt'), sends: { method: 'GET', path: '/api/models', query: { freshness: 'session_visit', q: 'gpt' } } },
  { name: 'setDefaultModel', call: () => api.setDefaultModel('gpt-5', null), sends: { method: 'POST', path: '/api/default-model', body: { model: 'gpt-5' } } },
  { name: 'setDefaultModel advanced', call: () => api.setDefaultModel('gpt-5', 'openai', { service_tier: 'priority' }), sends: { method: 'POST', path: '/api/default-model', body: { model: 'gpt-5', provider: 'openai', advanced: { service_tier: 'priority' } } } },
  { name: 'setAuxiliaryModel', call: () => api.setAuxiliaryModel('vision', { model: 'gpt-5', provider: 'openai', reasoning_effort: null }), sends: { method: 'POST', path: '/api/model/set', body: { scope: 'auxiliary', task: 'vision', model: 'gpt-5', provider: 'openai', reasoning_effort: null } } },
  { name: 'setAuxiliaryModel effort only', call: () => api.setAuxiliaryModel('vision', { provider: null, reasoning_effort: 'low' }), sends: { method: 'POST', path: '/api/model/set', body: { scope: 'auxiliary', task: 'vision', reasoning_effort: 'low' } } },
  { name: 'fetchProviders', call: () => api.fetchProviders('open'), sends: { method: 'GET', path: '/api/providers', query: { q: 'open' } } },
  { name: 'fetchProviderQuotas', call: () => api.fetchProviderQuotas(), sends: { method: 'GET', path: '/api/provider/quotas' }, deadline: 45_000 },
  { name: 'fetchProviderQuotas refresh', call: () => api.fetchProviderQuotas(true, 'openai'), sends: { method: 'GET', path: '/api/provider/quotas', query: { refresh: '1', provider: 'openai' } }, deadline: 45_000 },
  { name: 'fetchResetCredits', call: () => api.fetchResetCredits('codex'), sends: { method: 'GET', path: '/api/provider/quotas/reset-credits', query: { source: 'codex' } }, deadline: 45_000 },
  { name: 'redeemResetCredit', call: () => api.redeemResetCredit({ source: 'codex', credit_id: 'credit-1', request_id: 'request-1' }), sends: { method: 'POST', path: '/api/provider/quotas/reset-credits/redeem', body: { source: 'codex', credit_id: 'credit-1', request_id: 'request-1' } }, deadline: 90_000 },
  { name: 'fetchOpenRouterCostHistory', call: () => api.fetchOpenRouterCostHistory(), sends: { method: 'GET', path: '/api/provider/cost-history', query: { provider: 'openrouter' } }, deadline: 45_000 },
  { name: 'fetchReasoning', call: () => api.fetchReasoning(), sends: { method: 'GET', path: '/api/reasoning' } },
  { name: 'fetchReasoning chat', call: () => api.fetchReasoning('s1', 'gpt-5', 'openai'), sends: { method: 'GET', path: '/api/reasoning', query: { session_id: 's1', model: 'gpt-5', provider: 'openai' } } },
  { name: 'setReasoningEffort', call: () => api.setReasoningEffort('high', 'gpt-5', 'openai', 's1'), sends: { method: 'POST', path: '/api/reasoning', body: { effort: 'high', session_id: 's1', model: 'gpt-5', provider: 'openai' } } },
  { name: 'setReasoningEffort reset', call: () => api.setReasoningEffort('', 'gpt-5', 'openai', 's1'), sends: { method: 'POST', path: '/api/reasoning', body: { effort: '', session_id: 's1', model: 'gpt-5', provider: 'openai' } } },
  { name: 'setReasoningEffort profile', call: () => api.setReasoningEffort('low'), sends: { method: 'POST', path: '/api/reasoning', body: { effort: 'low' } } },
  // Sessions
  { name: 'fetchSessions', call: (signal) => api.fetchSessions({ include_archived: true, all_profiles: false, sidebar_source: 'webui', project_id: 'none' }, signal), sends: { method: 'GET', path: '/api/sessions', query: { include_archived: '1', sidebar_source: 'webui', project_id: 'none' } }, deadline: 45_000, signal: true },
  { name: 'searchSessions', call: (signal) => api.searchSessions('deploy', { project_id: undefined, sidebar_source: 'cli', include_archived: false }, 5, signal), sends: { method: 'GET', path: '/api/sessions/search', query: { q: 'deploy', content: '1', depth: '5', sidebar_source: 'cli', include_archived: '0' } }, deadline: 30_000, signal: true },
  { name: 'fetchSession', call: (signal) => api.fetchSession('s1', { messages: false, msg_limit: 30, before_id: 'm90', resolve_model: false }, signal), sends: { method: 'GET', path: '/api/session', query: { session_id: 's1', messages: '0', msg_limit: '30', before_id: 'm90', resolve_model: '0' } }, deadline: 60_000, signal: true },
  { name: 'fetchAnchorScene', call: (signal) => api.fetchAnchorScene('s1', 'm-3', 40, signal), sends: { method: 'GET', path: '/api/session/anchor-scene', query: { session_id: 's1', message_ref: 'm-3', before: '40', limit: '80' } }, deadline: 30_000, signal: true },
  { name: 'fetchToolResult', call: (signal) => api.fetchToolResult('s1', 'call-1', signal), sends: { method: 'GET', path: '/api/session/tool-result', query: { session_id: 's1', tool_call_id: 'call-1' } }, deadline: 30_000, signal: true },
  { name: 'fetchOutboundDraft', call: (signal) => api.fetchOutboundDraft({ session_id: 's1', tool_call_id: 'call-1', draft_id: 'd_0123abcd', card: 1 }, signal), sends: { method: 'GET', path: '/api/session/outbound-draft', query: { session_id: 's1', tool_call_id: 'call-1', draft_id: 'd_0123abcd', card: '1' } }, deadline: null, signal: true },
  { name: 'fetchDecisionReviews', call: (signal) => api.fetchDecisionReviews(signal), sends: { method: 'GET', path: '/api/decisions' }, deadline: null, signal: true },
  { name: 'fetchDecisionReview', call: (signal) => api.fetchDecisionReview('review-1', signal), sends: { method: 'GET', path: '/api/decisions/review-1' }, deadline: null, signal: true },
  { name: 'fetchProposal', call: (signal) => api.fetchProposal('proposal-1', signal), sends: { method: 'GET', path: '/api/proposals/proposal-1' }, deadline: null, signal: true },
  { name: 'fetchShowBlock', call: (signal) => api.fetchShowBlock('block-1', signal), sends: { method: 'GET', path: '/api/show/block-1' }, deadline: null, signal: true },
  { name: 'fetchSessionOutline', call: (signal) => api.fetchSessionOutline('s1', signal), sends: { method: 'GET', path: '/api/session/outline', query: { session_id: 's1' } }, deadline: null, signal: true },
  { name: 'fetchWebPushStatus', call: () => api.fetchWebPushStatus('https://push.example/1'), sends: { method: 'GET', path: '/api/notifications/web-push', query: { endpoint: 'https://push.example/1' } } },
  { name: 'fetchWebPushStatus without endpoint', call: () => api.fetchWebPushStatus(), sends: { method: 'GET', path: '/api/notifications/web-push' } },
  { name: 'fetchSourceReferences', call: (signal) => api.fetchSourceReferences('release', signal), sends: { method: 'GET', path: '/api/sessions/references', query: { q: 'release' } }, deadline: 30_000, signal: true },
  { name: 'branchSession', call: () => api.branchSession('s1', 'm4'), sends: { method: 'POST', path: '/api/session/branch', body: { session_id: 's1', message_id: 'm4' } } },
  { name: 'branchSession whole', call: () => api.branchSession('s1'), sends: { method: 'POST', path: '/api/session/branch', body: { session_id: 's1' } } },
  { name: 'truncateSession', call: () => api.truncateSession('s1', 'm2'), sends: { method: 'POST', path: '/api/session/truncate', body: { session_id: 's1', message_id: 'm2', confirm_deep_truncate: false } } },
  { name: 'truncateSession confirmed', call: () => api.truncateSession('s1', 'm2', 'token-1'), sends: { method: 'POST', path: '/api/session/truncate', body: { session_id: 's1', message_id: 'm2', confirm_deep_truncate: true, confirm_token: 'token-1' } } },
  { name: 'regenerateTitle', call: () => api.regenerateTitle('s1'), sends: { method: 'POST', path: '/api/session/title/regenerate', body: { session_id: 's1' } }, deadline: 60_000 },
  { name: 'exportSessionUrl', call: () => api.exportSessionUrl('s1'), sends: { method: 'GET', path: '/api/session/export', query: { session_id: 's1', format: 'json' } } },
  { name: 'exportSessionUrl markdown', call: () => api.exportSessionUrl('s1', 'markdown'), sends: { method: 'GET', path: '/api/session/export', query: { session_id: 's1', format: 'markdown' } } },
  { name: 'updateSession', call: () => api.updateSession('s1', { model: 'gpt-5', model_provider: null }), sends: { method: 'POST', path: '/api/session/update', body: { session_id: 's1', model: 'gpt-5', model_provider: null } } },
  { name: 'fetchToolsetsCatalog', call: () => api.fetchToolsetsCatalog(['web'], 's1', 'search'), sends: { method: 'POST', path: '/api/toolsets', body: { toolsets: ['web'], session_id: 's1', q: 'search' } } },
  { name: 'fetchToolsetsCatalog defaults', call: () => api.fetchToolsetsCatalog(null), sends: { method: 'POST', path: '/api/toolsets', body: { toolsets: null } } },
  { name: 'saveDraft', call: () => api.saveDraft({ session_id: 's1', draft: { text: 'Draft' } }), sends: { method: 'POST', path: '/api/session/draft', body: { session_id: 's1', text: 'Draft', files: [], draft_version: null } } },
  { name: 'createProject', call: () => api.createProject('Docs'), sends: { method: 'POST', path: '/api/projects/create', body: { name: 'Docs', color: null } } },
  { name: 'renameProject', call: () => api.renameProject('p1', 'Docs'), sends: { method: 'POST', path: '/api/projects/rename', body: { project_id: 'p1', name: 'Docs' } } },
  { name: 'renameProject color', call: () => api.renameProject('p1', 'Docs', '#336699'), sends: { method: 'POST', path: '/api/projects/rename', body: { project_id: 'p1', name: 'Docs', color: '#336699' } } },
  // Chat
  { name: 'startChat', call: () => api.startChat({ session_id: 's1', message: 'Hello' }), sends: { method: 'POST', path: '/api/chat/start', body: { session_id: 's1', message: 'Hello', connect_card: true, skill_secret: true } }, deadline: 60_000 },
  { name: 'uploadFile', call: () => api.uploadFile('s1', file('notes.txt')), sends: { method: 'POST', path: '/api/upload', query: { session_id: 's1' }, body: { session_id: 's1', file: 'file:notes.txt' } }, deadline: null },
  { name: 'synthesizeSpeech', call: (signal) => api.synthesizeSpeech('Hello', 1.25, signal), sends: { method: 'POST', path: '/api/tts', body: { text: 'Hello', rate: '25%' } }, deadline: null, signal: true },
  { name: 'synthesizeSpeech normal rate', call: () => api.synthesizeSpeech('Hello', 1), sends: { method: 'POST', path: '/api/tts', body: { text: 'Hello' } }, deadline: null },
  { name: 'transcribeRecording', call: (signal) => api.transcribeRecording(new Blob(['audio'], { type: 'audio/webm' }), 'take.webm', signal), sends: { method: 'POST', path: '/api/transcribe', body: { file: 'file:take.webm' } }, deadline: null },
  { name: 'fetchBackgroundTasks', call: () => api.fetchBackgroundTasks('s1', 'process'), sends: { method: 'GET', path: '/api/background/tasks', query: { session_id: 's1', kind: 'process' } } },
  { name: 'fetchCommands', call: (signal) => api.fetchCommands('/mo', 's1', signal), sends: { method: 'GET', path: '/api/commands', query: { prefix: '/mo', client: 'web', session_id: 's1' } }, deadline: null, signal: true },
  { name: 'fetchCommands without chat', call: () => api.fetchCommands('/mo', null), sends: { method: 'GET', path: '/api/commands', query: { prefix: '/mo', client: 'web' } } },
  { name: 'classifyCommand', call: (signal) => api.classifyCommand('/model', 's1', signal), sends: { method: 'POST', path: '/api/commands/classify', body: { text: '/model', session_id: 's1' } }, deadline: null, signal: true },
  { name: 'execCommand', call: (signal) => api.execCommand('/usage', 's1', signal), sends: { method: 'POST', path: '/api/commands/exec', body: { command: '/usage', session_id: 's1' } }, deadline: 150_000, signal: true },
  // Workspaces and files
  { name: 'addWorkspace', call: () => api.addWorkspace('/srv/app', 'App'), sends: { method: 'POST', path: '/api/workspaces/add', body: { path: '/srv/app', name: 'App' } } },
  { name: 'listDir', call: () => api.listDir('s1', 'src'), sends: { method: 'GET', path: '/api/list', query: { session_id: 's1', path: 'src', show_hidden: '0' } } },
  { name: 'listDir hidden', call: () => api.listDir('s1', 'src', true), sends: { method: 'GET', path: '/api/list', query: { session_id: 's1', path: 'src', show_hidden: '1' } } },
  { name: 'listDir managed', call: (signal) => api.listDir('s1', '.', true, 'managed', { cursor: '1:c2', signal }), sends: { method: 'GET', path: '/api/list', query: { session_id: 's1', path: '.', source: 'managed', cursor: '1:c2' } }, deadline: null, signal: true },
  { name: 'readFile', call: () => api.readFile('s1', 'a.txt', 'managed'), sends: { method: 'GET', path: '/api/file', query: { session_id: 's1', path: 'a.txt', source: 'managed' } } },
  { name: 'readFile local', call: () => api.readFile('s1', '/home/.hermes/SOUL.md', 'local'), sends: { method: 'GET', path: '/api/file', query: { session_id: 's1', path: '/home/.hermes/SOUL.md', source: 'local' } } },
  { name: 'rawFileUrl', call: () => api.rawFileUrl('s1', 'a.pdf', true), sends: { method: 'GET', path: '/api/file/raw', query: { session_id: 's1', path: 'a.pdf', inline: '1' } } },
  { name: 'mediaFileUrl', call: () => api.mediaFileUrl('s1', '/home/.hermes/doc.pdf', true), sends: { method: 'GET', path: '/api/media', query: { path: '/home/.hermes/doc.pdf', session_id: 's1', inline: '1' } } },
  { name: 'saveFile', call: () => api.saveFile('s1', 'a.txt', 'A', { base_revision: REVISION }), sends: { method: 'POST', path: '/api/file/save', body: { session_id: 's1', path: 'a.txt', content: 'A', base_revision: REVISION } } },
  { name: 'createFile', call: () => api.createFile('s1', 'b.txt'), sends: { method: 'POST', path: '/api/file/create', body: { session_id: 's1', path: 'b.txt', content: '' } } },
  { name: 'folderDownloadUrl', call: () => api.folderDownloadUrl('s1', 'src'), sends: { method: 'GET', path: '/api/folder/download', query: { session_id: 's1', path: 'src' } } },
  // Panels
  { name: 'fetchSkills', call: () => api.fetchSkills({ q: 'git', category: 'dev' }), sends: { method: 'GET', path: '/api/skills', query: { q: 'git', category: 'dev' } } },
  { name: 'fetchSkillContent', call: () => api.fetchSkillContent('git', 'notes.md'), sends: { method: 'GET', path: '/api/skills/content', query: { name: 'git', file: 'notes.md' } } },
  { name: 'fetchSkillRevisions', call: (signal) => api.fetchSkillRevisions('git', { revision: REVISION, compare_to: OLDER }, signal), sends: { method: 'GET', path: '/api/skills/revisions', query: { name: 'git', revision: REVISION, compare_to: OLDER } }, deadline: null, signal: true },
  { name: 'reviewPendingWrites', call: () => api.reviewPendingWrites('approve', 'memory', [{ id: 'w1', revision: 'r1' }]), sends: { method: 'POST', path: '/api/pending-writes/approve', body: { kind: 'memory', writes: [{ id: 'w1', revision: 'r1' }] } } },
  { name: 'reviewPendingWrites reject', call: () => api.reviewPendingWrites('reject', 'skills', [{ id: 'w1', revision: 'r1' }]), sends: { method: 'POST', path: '/api/pending-writes/reject', body: { kind: 'skills', writes: [{ id: 'w1', revision: 'r1' }] } } },
  { name: 'previewMemoryCompaction', call: () => api.previewMemoryCompaction({ section: 'memory', revision: 'r1' }), sends: { method: 'POST', path: '/api/memory/compaction/preview', body: { section: 'memory', revision: 'r1' } }, deadline: 65_000 },
  { name: 'fetchMemory', call: () => api.fetchMemory('/srv/app'), sends: { method: 'GET', path: '/api/memory', query: { workspace: '/srv/app' } } },
  { name: 'fetchCrons', call: () => api.fetchCrons(true), sends: { method: 'GET', path: '/api/crons', query: { all_profiles: '1', tab_id: tabId } } },
  { name: 'cronAction create', call: () => api.cronAction('create', { name: 'Daily', schedule: '0 9 * * *' }), sends: { method: 'POST', path: '/api/crons/create', body: { name: 'Daily', schedule: '0 9 * * *' } } },
  ...([['update', '/api/crons/update'], ['delete', '/api/crons/delete'], ['run', '/api/crons/run'], ['stop', '/api/crons/cancel'], ['pause', '/api/crons/pause'], ['resume', '/api/crons/resume']] as const).map(([action, path]): Row => (
    { name: `cronAction ${action}`, call: () => api.cronAction(action, { job_id: 'job-1' }), sends: { method: 'POST', path, body: { job_id: 'job-1' } } }
  )),
  { name: 'fetchCronHistory', call: () => api.fetchCronHistory('job-1'), sends: { method: 'GET', path: '/api/crons/history', query: { job_id: 'job-1', limit: '50' } } },
  { name: 'fetchKanbanBoard', call: () => api.fetchKanbanBoard('ops', { include_archived: true, assignee: '', tenant: 'team' }), sends: { method: 'GET', path: '/api/kanban/board', query: { board: 'ops', include_archived: '1', tenant: 'team' } } },
  { name: 'fetchKanbanInspection', call: () => api.fetchKanbanInspection(undefined, { stale: false }), sends: { method: 'GET', path: '/api/kanban/inspection', query: { stale: '0' } } },
  ...([['patch', '/api/kanban/tasks/7/patch'], ['comments', '/api/kanban/tasks/7/comments'], ['block', '/api/kanban/tasks/7/block'], ['unblock', '/api/kanban/tasks/7/unblock']] as const).map(([action, path]): Row => (
    { name: `kanbanTaskAction ${action}`, call: () => api.kanbanTaskAction('ops', 7, action, { reason: 'waiting' }), sends: { method: 'POST', path, body: { reason: 'waiting', board: 'ops' } } }
  )),
  { name: 'kanbanTaskAction dispatch', call: () => api.kanbanTaskAction('ops', 7, 'dispatch', {}), sends: { method: 'POST', path: '/api/kanban/dispatch', body: { board: 'ops' } } },
  { name: 'createKanbanTask', call: () => api.createKanbanTask('ops', { title: 'Ship' }), sends: { method: 'POST', path: '/api/kanban/tasks', body: { title: 'Ship', board: 'ops' } } },
  { name: 'fetchKanbanTaskLog', call: () => api.fetchKanbanTaskLog('ops', 7), sends: { method: 'GET', path: '/api/kanban/tasks/7/log', query: { board: 'ops' } } },
  { name: 'fetchKanbanTask', call: () => api.fetchKanbanTask(undefined, 7), sends: { method: 'GET', path: '/api/kanban/tasks/7' } },
  { name: 'fetchKanbanStats', call: () => api.fetchKanbanStats('ops'), sends: { method: 'GET', path: '/api/kanban/stats', query: { board: 'ops' } } },
  { name: 'bulkKanbanStatus', call: () => api.bulkKanbanStatus('ops', ['7', '8'], 'done'), sends: { method: 'POST', path: '/api/kanban/tasks/bulk', body: { ids: ['7', '8'], status: 'done', board: 'ops' } } },
  { name: 'linkKanbanTasks', call: () => api.linkKanbanTasks('ops', '7', '8'), sends: { method: 'POST', path: '/api/kanban/links', body: { parent_id: '7', child_id: '8', board: 'ops' } } },
  { name: 'unlinkKanbanTasks', call: () => api.unlinkKanbanTasks(undefined, '7', '8'), sends: { method: 'POST', path: '/api/kanban/links/delete', body: { parent_id: '7', child_id: '8' } } },
  { name: 'createKanbanBoard', call: () => api.createKanbanBoard('Ops'), sends: { method: 'POST', path: '/api/kanban/boards', body: { name: 'Ops', switch: true } } },
  { name: 'fetchInsights', call: () => api.fetchInsights({ days: 30 }), sends: { method: 'GET', path: '/api/insights', query: { days: '30' } } },
  { name: 'fetchInsights custom', call: () => api.fetchInsights({ days: 0, start: '2026-11-01', end: '2026-11-30' }), sends: { method: 'GET', path: '/api/insights', query: { days: '0', start: '2026-11-01', end: '2026-11-30' } } },
  { name: 'fetchLogs', call: () => api.fetchLogs('agent', 200, 'error', 'warning'), sends: { method: 'GET', path: '/api/logs', query: { file: 'agent', tail: '200', fallback: 'agent', q: 'error', level: 'warning' } } },
  { name: 'fetchOnboarding', call: () => api.fetchOnboarding(), sends: { method: 'GET', path: '/api/onboarding/status' }, deadline: 45_000 },
  { name: 'onboardingSetup', call: () => api.onboardingSetup({ provider: 'openai' }), sends: { method: 'POST', path: '/api/onboarding/setup', body: { provider: 'openai' } }, deadline: 60_000 },
  { name: 'onboardingProbe', call: () => api.onboardingProbe({ provider: 'ollama', base_url: 'http://127.0.0.1:11434' }), sends: { method: 'POST', path: '/api/onboarding/probe', body: { provider: 'ollama', base_url: 'http://127.0.0.1:11434' } }, deadline: 60_000 },
  { name: 'onboardingComplete', call: () => api.onboardingComplete(), sends: { method: 'POST', path: '/api/onboarding/complete', body: {} } },
  { name: 'onboardingOauthStart', call: () => api.onboardingOauthStart('openai'), sends: { method: 'POST', path: '/api/onboarding/oauth/start', body: { provider: 'openai' } }, deadline: 60_000 },
  { name: 'fetchExtensionRegistry', call: () => api.fetchExtensionRegistry('theme'), sends: { method: 'GET', path: '/api/extensions/registry', query: { q: 'theme' } }, deadline: 45_000 },
  ...([['install', '/api/extensions/install'], ['uninstall', '/api/extensions/uninstall'], ['toggle', '/api/extensions/toggle'], ['sidecar-proxy-consent', '/api/extensions/sidecar-proxy-consent']] as const).map(([action, path]): Row => (
    { name: `extensionAction ${action}`, call: () => api.extensionAction(action, { id: 'alpha' }), sends: { method: 'POST', path, body: { id: 'alpha' } }, deadline: 120_000 }
  )),
  { name: 'restartAgent', call: () => api.restartAgent(), sends: { method: 'POST', path: '/api/health/restart', body: {} }, deadline: 120_000 },
  { name: 'fetchUpdatesCheck', call: () => api.fetchUpdatesCheck(), sends: { method: 'GET', path: '/api/updates/check' }, deadline: 45_000 },
  { name: 'fetchUpdatesSummary', call: () => api.fetchUpdatesSummary('agent'), sends: { method: 'POST', path: '/api/updates/summary', body: { target: 'agent' } }, deadline: 60_000 },
  { name: 'checkUpdatesNow', call: () => api.checkUpdatesNow(), sends: { method: 'POST', path: '/api/updates/check', body: { force: true } }, deadline: 120_000 },
  { name: 'checkUpdatesNow channels', call: () => api.checkUpdatesNow('stable', 'canary'), sends: { method: 'POST', path: '/api/updates/check', body: { force: true, channel: 'stable', agent_channel: 'canary' } }, deadline: 120_000 },
  ...([['apply', '/api/updates/apply'], ['force', '/api/updates/force'], ['clear_lock', '/api/updates/clear_lock']] as const).map(([action, path]): Row => (
    { name: `applyUpdates ${action}`, call: () => api.applyUpdates(action, 'stable', 'agent', { version: '1.2.3' }), sends: { method: 'POST', path, body: { target: 'agent', channel: 'stable', version: '1.2.3', tab_id: tabId } }, deadline: 300_000 }
  )),
  { name: 'fetchWhatsNew', call: () => api.fetchWhatsNew('token-1'), sends: { method: 'GET', path: '/api/whats-new', query: { ...(loadedBuild ? { loaded_build: loadedBuild } : {}), observed: 'token-1' } } },
  { name: 'fetchUpdateNotifications', call: () => api.fetchUpdateNotifications(), sends: { method: 'GET', path: '/api/update-notifications', query: { tab_id: tabId, ...(loadedBuild ? { loaded_build: loadedBuild } : {}), cron_completions: '1' } } },
  { name: 'readUpdateNotification', call: () => api.readUpdateNotification(NOTICE), sends: { method: 'POST', path: `/api/update-notifications/${NOTICE}/read`, body: { read: true, tab_id: tabId } } },
  { name: 'dismissUpdateNotification', call: () => api.dismissUpdateNotification(NOTICE), sends: { method: 'POST', path: `/api/update-notifications/${NOTICE}/dismiss`, body: { dismiss: true, tab_id: tabId } } },
  { name: 'clearUpdateNotifications', call: () => api.clearUpdateNotifications(), sends: { method: 'POST', path: '/api/update-notifications/clear', body: { clear: true, tab_id: tabId, ...(loadedBuild ? { loaded_build: loadedBuild } : {}), cron_completions: '1' } } },
  { name: 'cancelUpdateNotification', call: () => api.cancelUpdateNotification(NOTICE), sends: { method: 'POST', path: `/api/update-notifications/${NOTICE}/cancel`, body: { cancel: true } } },
  { name: 'performUpdateNotificationAction', call: () => api.performUpdateNotificationAction(NOTICE, 'restart'), sends: { method: 'POST', path: `/api/update-notifications/${NOTICE}/actions/restart`, body: { perform: true, tab_id: tabId } } },
  { name: 'updatePlugin', call: () => api.updatePlugin('alpha', true, 'consent-1'), sends: { method: 'POST', path: '/api/plugins/update', body: { key: 'alpha', accept_caution: true, consent_token: 'consent-1' } }, deadline: null },
  { name: 'updateAllPlugins', call: () => api.updateAllPlugins(), sends: { method: 'POST', path: '/api/plugins/update-all' }, deadline: null },
  { name: 'fetchPlugins', call: () => api.fetchPlugins('alpha'), sends: { method: 'GET', path: '/api/plugins', query: { q: 'alpha' } } },
  { name: 'fetchPluginCatalog', call: () => api.fetchPluginCatalog('voice', 20), sends: { method: 'GET', path: '/api/plugins/catalog', query: { query: 'voice', offset: '20', limit: '20' } } },
  { name: 'installPlugin', call: () => api.installPlugin('alpha', 'consent-1'), sends: { method: 'POST', path: '/api/plugins/install', body: { name: 'alpha', consent_token: 'consent-1' } }, deadline: null },
  { name: 'installPlugin grant_capabilities', call: () => api.installPlugin('alpha', 'consent-1', true), sends: { method: 'POST', path: '/api/plugins/install', body: { name: 'alpha', consent_token: 'consent-1', grant_capabilities: true } }, deadline: null },
  { name: 'fetchMcpTools', call: () => api.fetchMcpTools('search'), sends: { method: 'GET', path: '/api/mcp/tools', query: { q: 'search' } } },
  { name: 'fetchConnectorTools', call: () => api.fetchConnectorTools('gmail', 'send'), sends: { method: 'GET', path: '/api/connectors/gmail/tools', query: { q: 'send' } } },
  { name: 'setConnectorRule', call: () => api.setConnectorRule('gmail', 'r1', { tool: 'send', tool_enabled: false }), sends: { method: 'POST', path: '/api/connectors/gmail/policy', body: { revision: 'r1', tool: 'send', tool_enabled: false } } },
  { name: 'connectConnector', call: () => api.connectConnector('gmail', 'nous-1'), sends: { method: 'POST', path: '/api/connectors/gmail/connect', body: { nous_account_id: 'nous-1' } }, deadline: 60_000 },
  { name: 'fetchConnectorOperation', call: () => api.fetchConnectorOperation('op-1', { owner_kind: 'session', owner_id: 's1' } as never), sends: { method: 'GET', path: '/api/connectors/operations/op-1', query: { owner_kind: 'session', owner_id: 's1' } } },
  { name: 'respondConnectorOperation', call: () => api.respondConnectorOperation({ op_id: 'op-1', action: 'retry' }), sends: { method: 'POST', path: '/api/connectors/operations/op-1', body: { action: 'retry' } }, deadline: 60_000 },
  { name: 'createAgentBackup', call: () => api.createAgentBackup(), sends: { method: 'POST', path: '/api/agent-backup', body: { scope: 'agent_home' } } },
  { name: 'confirmAgentRestore', call: () => api.confirmAgentRestore('0123456789abcdef0123456789abcdef'), sends: { method: 'POST', path: '/api/agent-backup/restore', body: { id: '0123456789abcdef0123456789abcdef', confirmed: true } } },
  { name: 'uploadAgentRestore', call: () => api.uploadAgentRestore(file('backup.zip', 'application/zip')), sends: { method: 'POST', path: '/api/agent-backup/restore/upload', query: { name: 'backup.zip' }, body: 'file:backup.zip' }, deadline: null },
  { name: 'fetchContextDetail', call: (signal) => api.fetchContextDetail('s1', 'key-1', signal), sends: { method: 'GET', path: '/api/session/context-detail', query: { session_id: 's1', context_detail_key: 'key-1' } }, deadline: null, signal: true },
  { name: 'previewAgentImport', call: () => api.previewAgentImport('grok-bot', 'export'), sends: { method: 'POST', path: '/api/profile/import/preview', body: { agent: 'grok-bot', export_text: 'export' } }, deadline: 120_000 },
  { name: 'applyAgentImport', call: () => api.applyAgentImport('receipt-1'), sends: { method: 'POST', path: '/api/profile/import/apply', body: { receipt: 'receipt-1' } }, deadline: 120_000 },
  { name: 'uploadFeedbackAttachment', call: () => api.uploadFeedbackAttachment(file('shot.png', 'image/png'), 'image/png'), sends: { method: 'POST', path: '/api/feedback/attachments', body: { contentType: 'image/png', file: 'file:shot.png' } }, deadline: null },
]

let transport: ReturnType<typeof contractTransport>
/** A stand-in for the clock behind `AbortSignal.timeout`: each deadline aborts once `elapse` passes its due time. */
let deadlines: { due: number; controller: AbortController }[]
let now: number
const elapse = (ms: number) => {
  now += ms
  for (const { due, controller } of deadlines) if (due <= now && !controller.signal.aborted) controller.abort(new DOMException('deadline', 'TimeoutError'))
}

beforeEach(() => callRealEndpoints())
beforeEach(() => {
  resetAppRootForTests()
  resetClientForTests()
  transport = contractTransport()
  configureClient({ transport })
  deadlines = []
  now = 0
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController()
    deadlines.push({ due: now + ms, controller })
    return controller.signal
  })
})

afterEach(() => { vi.restoreAllMocks() })

it.each(ROWS)('$name sends its request', async ({ call, sends, deadline = 30_000, signal }) => {
  const caller = new AbortController()
  const result = call(caller.signal)
  if (typeof result === 'string') {
    expect(fromUrl(result)).toEqual(sends)
    return
  }
  // The fallback answers routes this table does not, so a wrapper settles with its 404; only a contract refusal fails.
  const outcome: unknown = await Promise.resolve(result).catch((error: unknown) => error)
  expect(String((outcome as Error | undefined)?.message)).not.toMatch(/contract/)
  expect(transport.calls.map(sent)).toEqual([sends])
  const aborted = (n: number) => Boolean(transport.calls[n]!.signal?.aborted)
  elapse((deadline ?? 3_600_000) - 1)
  expect(aborted(0)).toBe(false)
  elapse(1)
  expect(aborted(0)).toBe(deadline !== null)
  if (signal) {
    const second = new AbortController()
    await Promise.resolve(call(second.signal)).catch(() => undefined)
    expect(aborted(1)).toBe(false)
    second.abort()
    expect(aborted(1)).toBe(true)
  }
})
