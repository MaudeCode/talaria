import { OpenAPIGenerator } from '@orpc/openapi'
import { ZodToJsonSchemaConverter } from '@orpc/zod/zod4'
import { routeContract } from './router.js'
import { z } from 'zod'
import { ErrorBodySchema } from './routes/core.js'
import { FeedbackErrorSchema } from './routes/settings.js'
import { ModelConfirmationRequiredSchema } from './routes/sessions.js'
import { RAW_ROUTES } from './routes/raw.js'
import { SettingsSectionGroupSchema, SettingsSectionSchema } from './settings-sections.js'

export const OPENAPI_INFO = {
  title: 'Talaria Web API',
  version: '1',
  description: 'HTTP and SSE contract of the Talaria Web server. Generated from @maudecode/talaria-web-contracts; do not edit by hand.',
} as const

/** Generate the OpenAPI 3.1 document for the route contract. */
export async function generateOpenApiDocument(): Promise<Record<string, unknown>> {
  const generator = new OpenAPIGenerator({ schemaConverters: [new ZodToJsonSchemaConverter()] })
  const document = await generator.generate(routeContract, { info: OPENAPI_INFO })
  const paths = (document.paths ?? {}) as Record<string, Record<string, unknown>>
  for (const route of RAW_ROUTES) {
    const operation: Record<string, unknown> = {
      summary: route.summary,
      tags: route.tags,
      parameters: Object.entries(route.query ?? {}).map(([name, q]) => ({ name, in: 'query', required: q.required ?? false, description: q.description, schema: { type: 'string', ...(q.enum ? { enum: [...q.enum] } : {}) } })),
      responses: Object.fromEntries(Object.entries(route.responses).map(([status, r]) => [status, {
        description: r.description,
        ...(r.contentType ? { content: Object.fromEntries([r.contentType].flat().map((type) => [type, {}])) } : {}),
        ...(r.headers ? { headers: Object.fromEntries(Object.entries(r.headers).map(([name, description]) => [name, { description, schema: { type: 'string' } }])) } : {}),
      }])),
    }
    if (route.requestBody) operation.requestBody = { required: true, description: route.requestBody.description, content: { [route.requestBody.contentType]: {} } }
    paths[route.path] = { ...(paths[route.path] ?? {}), [route.method.toLowerCase()]: operation }
  }
  const update = paths['/api/session/update']?.post as { responses: Record<string, unknown> }
  update.responses['409'] = { description: 'Model selection requires confirmation. No session state changed.', content: { 'application/json': { schema: z.toJSONSchema(ModelConfirmationRequiredSchema) } } }
  const feedback = paths['/api/feedback/submit']?.post as { responses: Record<string, unknown> }
  for (const status of ['400', '429', '502', '503']) feedback.responses[status] = { description: 'Feedback could not be confirmed sent. Only relay_unreachable permits an automatic retry with the same requestId.', content: { 'application/json': { schema: z.toJSONSchema(FeedbackErrorSchema) } } }
  const share = paths['/api/share/{token}']?.get as { responses: Record<string, unknown> }
  share.responses['500'] = {
    description: 'Unexpected share read failure. The retryable field allows the client to offer a manual retry.',
    content: { 'application/json': { schema: z.toJSONSchema(ErrorBodySchema.pick({ error: true }).extend({ retryable: z.literal(true) })) } },
  }
  document.paths = paths
  // TAL-1691, TAL-2100: no route carries the Settings section ids or their groups, so the App reads them as named components.
  const components = (document.components ?? {}) as { schemas?: Record<string, unknown> }
  document.components = { ...components, schemas: { ...components.schemas, SettingsSection: z.toJSONSchema(SettingsSectionSchema), SettingsSectionGroup: z.toJSONSchema(SettingsSectionGroupSchema) } } as NonNullable<typeof document.components>
  return document
}
