/**
 * TAL-3243: the image and video generation model for Settings › Tools. The sidecar reads the active providers'
 * catalogs; this module picks the model each generates with and writes `image_gen.model` / `video_gen.model`.
 */
import type { MediaKind, MediaModel, MediaModelFilter, MediaModelRow, MediaModels, MediaModelSet, MediaModelsQuery, SidecarResult } from '@maudecode/talaria-web-contracts'
import { home, HttpError } from '../api/router.js'
import { activeProfileName } from '../auth/gate.js'
import type { RequestContext } from '../http/context.js'
import { dict } from '../config/agent-config.js'

type Listing = SidecarResult<'plugins.media_models'>

async function listing(ctx: RequestContext): Promise<Listing> {
  const sidecar = ctx.deps.sidecar()
  if (!sidecar) throw new HttpError(503, 'Generation models need the Hermes Agent sidecar, which is not running', { condition: 'sidecar_unavailable' })
  return sidecar.call('plugins.media_models', { profile_home: home(ctx) })
}

/** What each `takes` filter keeps, in display order. */
const TAKES: Record<MediaModelFilter, (model: MediaModel) => boolean> = {
  end_frame: (model) => model.end_frame === true,
  camera: (model) => model.camera_motions.length > 0,
  references: (model) => !!model.references && model.references.images + model.references.videos + model.references.audios > 0,
}

const row = ({ camera_motions: moves, ...model }: MediaModel): MediaModelRow => ({ ...model, camera_moves: moves.length })

/** A configured id the provider does not list stays selected and shown as itself; the Agent reports it when it generates. */
function group(found: Listing[MediaKind], query: MediaModelsQuery): MediaModels[MediaKind] {
  if (!found) return null
  const selected = found.configured ?? found.default
  const known = found.models.find((m) => m.id === selected)
  const unknown: MediaModel[] = selected !== null && !known ? [{ id: selected, label: selected, price: null, durations: null, end_frame: null, camera_motions: [], references: null }] : []
  const all = [...found.models, ...unknown]
  const needle = query.q?.trim().toLowerCase() ?? ''
  const keep = (m: MediaModel) => (!needle || m.label.toLowerCase().includes(needle) || m.id.toLowerCase().includes(needle)) && (!query.takes || TAKES[query.takes](m))
  return {
    provider: found.provider.label,
    selected,
    selected_label: known?.label ?? selected,
    filters: (Object.keys(TAKES) as MediaModelFilter[]).filter((take) => found.models.some(TAKES[take])),
    models: all.filter(keep).map(row),
  }
}

export async function mediaModels(ctx: RequestContext, query: MediaModelsQuery = {}): Promise<MediaModels> {
  const found = await listing(ctx)
  return { profile: activeProfileName(ctx), image: group(found.image, query), video: group(found.video, query) }
}

export async function setMediaModel(ctx: RequestContext, input: MediaModelSet): Promise<MediaModels> {
  const found = (await listing(ctx))[input.kind]
  if (!found) throw new HttpError(409, `No ${input.kind} generation provider is active for this profile`, { condition: 'media_provider_unavailable' })
  if (!found.models.some((m) => m.id === input.model)) throw new HttpError(400, `${found.provider.label} offers no ${input.kind} model '${input.model}'`)
  await ctx.deps.agentConfig.update(home(ctx), (config) => {
    const key = `${input.kind}_gen`
    config[key] = { ...dict(config[key]), model: input.model }
  })
  return mediaModels(ctx)
}
