import { z } from 'zod'

/**
 * TAL-3243: image and video generation models of the profile's active provider, for Settings › Tools. One row per
 * model of the provider's `list_models()`. The capability fields are the Agent's from v1.0.5; an Agent that does not
 * state one sends `null` (or no camera motions), and the row is shown without it.
 */
export const MediaKindSchema = z.enum(['image', 'video'])
export const MediaModelSchema = z.object({
  id: z.string(),
  label: z.string().describe("The Agent's display name, else the id."),
  price: z.string().nullable().describe("The Agent's price or tier wording, as it wrote it."),
  durations: z.object({ min: z.number().int(), max: z.number().int(), default: z.number().int().nullable() }).nullable()
    .describe('Clip length window in seconds; null when the model takes no length (fixed-length clips, images).'),
  end_frame: z.boolean().nullable().describe('Takes a last frame (`end_image_url`); null when the Agent does not say.'),
  camera_motions: z.array(z.string()).describe('Camera moves the model takes (`camera_motion`), in the Agent\'s order; empty when none or unstated.'),
  references: z.object({ images: z.number().int(), videos: z.number().int(), audios: z.number().int() }).nullable()
    .describe('Most reference images, videos and audio clips the model takes (0: none); null when the Agent does not say.'),
})
/** A model as clients show it: the sidecar row with its camera moves counted. */
export const MediaModelRowSchema = MediaModelSchema.omit({ camera_motions: true }).extend({
  camera_moves: z.number().int().describe('How many camera moves the model takes; 0 when none or unstated.'),
})
/** The sidecar's reading of one kind: the active provider, its catalog, and the configured and default model ids. */
export const MediaProviderModelsSchema = z.object({
  provider: z.object({ id: z.string(), label: z.string() }),
  configured: z.string().nullable().describe('`<kind>_gen.model` from the profile config, retired ids mapped as the Agent maps them.'),
  default: z.string().nullable().describe("The provider's own default model."),
  models: z.array(MediaModelSchema),
})
/** What a model takes beyond a prompt, for narrowing the list: an end frame, camera moves, or reference inputs. */
export const MediaModelFilterSchema = z.enum(['end_frame', 'camera', 'references'])
export const MediaModelGroupSchema = z.object({
  provider: z.string().describe("The active provider's label."),
  selected: z.string().nullable().describe('The model the profile generates with: the configured one, else the provider default.'),
  selected_label: z.string().nullable().describe("`selected`'s label; a configured id the provider does not list is its own label."),
  filters: z.array(MediaModelFilterSchema).describe('The `takes` filters some model of the whole catalog meets, in display order.'),
  models: z.array(MediaModelRowSchema).describe('The catalog in the Agent\'s order, narrowed by `q` and `takes`. Unfiltered, it lists `selected` too.'),
})
export const MediaModelsSchema = z.object({
  profile: z.string().describe('The active profile this view was read from; a write names it back (TAL-2717).'),
  image: MediaModelGroupSchema.nullable().describe('Null when the profile has no active image generation provider.'),
  video: MediaModelGroupSchema.nullable().describe('Null when the profile has no active video generation provider.'),
})
/** Narrows each kind's `models`: `q` matches a label or id, case-insensitively; `takes` keeps models that take it. */
export const MediaModelsQuerySchema = z.object({ q: z.string().max(200).optional(), takes: MediaModelFilterSchema.optional() })
export const MediaModelSetSchema = z.object({
  kind: MediaKindSchema,
  model: z.string().trim().min(1).max(200),
  profile: z.string().optional().describe("The view's `profile`; a write naming one that is no longer active is refused unwritten (TAL-2717)."),
})
export type MediaKind = z.infer<typeof MediaKindSchema>
export type MediaModel = z.infer<typeof MediaModelSchema>
export type MediaModelRow = z.infer<typeof MediaModelRowSchema>
export type MediaModelFilter = z.infer<typeof MediaModelFilterSchema>
export type MediaModelsQuery = z.infer<typeof MediaModelsQuerySchema>
export type MediaModels = z.infer<typeof MediaModelsSchema>
export type MediaModelSet = z.infer<typeof MediaModelSetSchema>
