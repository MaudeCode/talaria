import { z } from 'zod'
import {
  REDACTION_METHODS, TOOLSETS_METHODS, AUX_METHODS, COMMANDS_METHODS, CONNECTORS_METHODS, CRON_METHODS, GATEWAY_METHODS, GROUP_METHODS, BOT_DELIVERY_METHODS, GOALS_METHODS, KANBAN_METHODS, MCP_METHODS, PROCESS_METHODS, PROFILES_METHODS,
  PROVIDERS_METHODS, SKILLS_METHODS, STATE_DB_METHODS, STT_METHODS, TTS_METHODS, OAUTH_METHODS, TEXT_METHODS, MEMORY_METHODS, USAGE_METHODS, WORKTREE_METHODS, CHECKPOINTS_METHODS, CHAT_METHODS, CONFIG_METHODS, WRITE_APPROVAL_METHODS,
} from './namespaces.js'
import {
  OkResultSchema, RpcCancelParamsSchema, RpcCancelResultSchema, RpcMethodsResultSchema, RuntimeDescribeSchema,
  RuntimeEnsureCurrentResultSchema, RuntimeEnvParamsSchema, RuntimeHandshakeParamsSchema, RuntimeSyncDependenciesParamsSchema, RuntimeSyncDependenciesResultSchema,
  RuntimeAgentMutationParamsSchema, RuntimeAgentMutationResultSchema, RuntimeAgentMutationStreamSchema,
  RuntimeAgentRecoveryParamsSchema, RuntimeAgentRecoveryResultSchema,
  RuntimeAgentUpdateChannelParamsSchema, RuntimeAgentUpdateChannelResultSchema,
} from './runtime.js'
import { MESHY_METHODS } from '../meshy-sidecar.js'
import { AGENT_BACKUP_METHODS } from '../agent-backup.js'
import { DISPLAY_METHODS } from '../screen-sidecar.js'
import { REPORT_EXPORT_SIDECAR_METHODS } from '../report-export.js'

const Empty = z.object({})

/**
 * Every sidecar method: params, result, and (for streamed calls) the event
 * union of its stream frames. The server client, the fake sidecar, the JSON
 * Schema export for the Python tests, and the fixture tests all read this map.
 */
export const SIDECAR_METHODS = {
  'rpc.cancel': { params: RpcCancelParamsSchema, result: RpcCancelResultSchema },
  'rpc.methods': { params: Empty, result: RpcMethodsResultSchema },
  'runtime.handshake': { params: RuntimeHandshakeParamsSchema, result: RuntimeDescribeSchema },
  'runtime.status': { params: Empty, result: RuntimeDescribeSchema },
  'runtime.ensure_current': { params: Empty, result: RuntimeEnsureCurrentResultSchema },
  'runtime.env': { params: RuntimeEnvParamsSchema, result: OkResultSchema },
  'runtime.sync_dependencies': { params: RuntimeSyncDependenciesParamsSchema, result: RuntimeSyncDependenciesResultSchema },
  'runtime.agent_mutation': { params: RuntimeAgentMutationParamsSchema, result: RuntimeAgentMutationResultSchema, stream: RuntimeAgentMutationStreamSchema },
  'runtime.agent_recovery': { params: RuntimeAgentRecoveryParamsSchema, result: RuntimeAgentRecoveryResultSchema },
  'runtime.agent_update_channel': { params: RuntimeAgentUpdateChannelParamsSchema, result: RuntimeAgentUpdateChannelResultSchema },
  ...REDACTION_METHODS,
  ...GOALS_METHODS,
  ...COMMANDS_METHODS,
  ...MESHY_METHODS,
  ...DISPLAY_METHODS,
  ...KANBAN_METHODS,
  ...STATE_DB_METHODS,
  ...PROFILES_METHODS,
  ...SKILLS_METHODS,
  ...TOOLSETS_METHODS,
  ...MCP_METHODS,
  ...CONNECTORS_METHODS,
  ...STT_METHODS,
  ...TTS_METHODS,
  ...CRON_METHODS,
  ...PROVIDERS_METHODS,
  ...OAUTH_METHODS,
  ...AUX_METHODS,
  ...TEXT_METHODS,
  ...REPORT_EXPORT_SIDECAR_METHODS,
  ...PROCESS_METHODS,
  ...USAGE_METHODS,
  ...GATEWAY_METHODS,
  ...AGENT_BACKUP_METHODS,
  ...GROUP_METHODS,
  ...BOT_DELIVERY_METHODS,
  ...WORKTREE_METHODS,
  ...MEMORY_METHODS,
  ...WRITE_APPROVAL_METHODS,
  ...CHECKPOINTS_METHODS,
  ...CONFIG_METHODS,
  ...CHAT_METHODS,
} as const

export type SidecarMethods = typeof SIDECAR_METHODS
export type SidecarMethodName = keyof SidecarMethods
export type SidecarParams<M extends SidecarMethodName> = z.input<SidecarMethods[M]['params']>
export type SidecarResult<M extends SidecarMethodName> = z.output<SidecarMethods[M]['result']>
/** A result before its schema applies defaults (what a fake sidecar may answer; the call parses it). */
export type SidecarResultInput<M extends SidecarMethodName> = z.input<SidecarMethods[M]['result']>
export type SidecarStreamEvent<M extends SidecarMethodName> = SidecarMethods[M] extends { stream: infer S extends z.ZodType } ? z.output<S> : never
