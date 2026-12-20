import { z } from 'zod'

/**
 * What keeps an MCP server's tool calls serial even when opted in: `stdio` (only Streamable HTTP can share a session),
 * `sse` (`transport: sse`), `sampling` and `elicitation` (on unless their `enabled` is false; both hold single-slot
 * per-call state in the Agent).
 */
export const McpParallelSerialReasonSchema = z.enum(['stdio', 'sse', 'sampling', 'elicitation'])

/**
 * TAL-2731: one MCP server's opt-in to parallel tool calls (`mcp_servers.<name>.supports_parallel_tool_calls`).
 * - `enabled`: the configured opt-in.
 * - `state`: `off` (not opted in), `parallel` (opted in and nothing in config keeps calls serial) or `serial` (opted in,
 *   held back by `serial_reasons`). A runtime fallback to legacy SSE still serializes a `parallel` server.
 * - `serial_reasons`: the config that keeps or would keep calls serial, whether or not the server opted in.
 * - `can_edit`: PUT `{parallel_calls}` may change the opt-in (an HTTP config.yaml server, or an opted-in one to turn off).
 * - `show_panel`: the row offers the parallel-calls disclosure (an HTTP server, or one already opted in).
 * - `endpoint_revision`: an opaque digest of the endpoint this view describes. PUT `{parallel_calls: true}` echoes it and
 *   is refused (409) once the server points elsewhere, so an opt-in never lands on an endpoint the owner did not see.
 */
export const McpParallelCallsSchema = z.object({
  enabled: z.boolean(),
  state: z.enum(['off', 'parallel', 'serial']),
  serial_reasons: z.array(McpParallelSerialReasonSchema),
  can_edit: z.boolean(),
  show_panel: z.boolean(),
  endpoint_revision: z.string(),
})
