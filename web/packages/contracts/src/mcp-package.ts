import { z } from 'zod'

/** TAL-2932: an MCP `tools` filter as the Agent's `normalize_mcp_tools_filter` writes it; `include` wins over `exclude`. */
export const McpToolsFilterSchema = z.object({ include: z.array(z.string()).optional(), exclude: z.array(z.string()).optional() })

/**
 * Sidecar `mcp.package_servers` row: one plugin-owned (portable package) server in the profile, with the enabled state
 * and tool filter the Agent merges from `plugins.mcp_tools.<name>` over the package. `managed`: a managed install or an
 * administrator-pinned `plugins.mcp_tools.<name>`, which the Agent's writers refuse.
 */
export const McpPackageServerSchema = z.object({ name: z.string(), plugin: z.string(), enabled: z.boolean(), tools: McpToolsFilterSchema.nullable(), managed: z.boolean() })

/**
 * TAL-2932: a plugin-owned server's effective tool filter. `mode` `all` registers every tool, `include` only `tools`
 * (none when empty), `exclude` all but `tools`. `can_edit`: PUT `{tools}` may change it through the Agent's writer.
 */
export const McpToolFilterSchema = z.object({ mode: z.enum(['all', 'include', 'exclude']), tools: z.array(z.string()), can_edit: z.boolean() })
