/**
 * TAL-2854: the profile's speaking voice for Settings › Speech. The sidecar reads the Agent's engine list, key resolution
 * and ElevenLabs voice search; this module shapes the view, writes `tts.*` to the Agent config and the key to the profile
 * `.env`, and remembers the names voice search showed.
 */
import type { SidecarResult, SpeechVoice, SpeechVoiceSet, SpeechVoices, SpeechVoicesQuery } from '@maudecode/talaria-web-contracts'
import { HttpError } from '../api/router.js'
import { activeProfileName } from '../auth/gate.js'
import type { RequestContext } from '../http/context.js'
import { writeApiKey } from '../api/settings-router.js'
import { SidecarError } from '../sidecar/client.js'
import { dict, type Dict } from '../config/agent-config.js'
import { str } from '../util.js'

const ELEVENLABS = 'elevenlabs'
/**
 * Talk mode's pick first: v4 Turbo answers fastest of the models that perform audio tags (TAL-2903); Multilingual v2 is
 * the Agent's default. A profile set to another model (Flash v2.5) still sees it, after these.
 */
const ELEVENLABS_MODELS = [
  { id: 'eleven_v4_turbo', label: 'v4 Turbo', fastest: true },
  { id: 'eleven_v4', label: 'v4', fastest: false },
  { id: 'eleven_multilingual_v2', label: 'Multilingual v2', fastest: false },
]
/** The ElevenLabs model a profile switched to ElevenLabs without one gets. */
const ELEVENLABS_DEFAULT_MODEL = 'eleven_v4_turbo'
/** ElevenLabs models that perform audio tags (`[whispers]`) instead of reading them aloud. */
const AUDIO_TAG_MODELS = new Set(['eleven_v4', 'eleven_v4_turbo', 'eleven_v3'])

/** ElevenLabs models the Text to Dialogue websocket takes: ids starting `eleven_v3` or `eleven_v4`. */
const DIALOGUE_MODEL = /^eleven_v[34](?:_|$)/

/** The profile's ElevenLabs model when it speaks with ElevenLabs through `engine` (default: its `tts.provider`), else null. */
function elevenlabsModel(config: Dict, engine?: string): string | null {
  const tts = dict(config.tts)
  if ((engine ?? str(tts.provider)).trim().toLowerCase() !== ELEVENLABS) return null
  return str(dict(tts.elevenlabs).model_id).trim()
}

/**
 * TAL-2903: whether the profile's speech, with `engine` (default: its configured `tts.provider`), performs ElevenLabs
 * audio tags: ElevenLabs with a v4, v4 Turbo or v3 model.
 */
export function speechSupportsAudioTags(config: Dict, engine?: string): boolean {
  return AUDIO_TAG_MODELS.has(elevenlabsModel(config, engine) ?? '')
}

/** TAL-2907: whether a spoken reply streams over ElevenLabs' Text to Dialogue websocket: ElevenLabs with a v3 or v4 model. */
export function speechStreamsDialogue(config: Dict, engine?: string): boolean {
  return DIALOGUE_MODEL.test(elevenlabsModel(config, engine) ?? '')
}
const ELEVENLABS_FILTERS: SpeechVoice['voice_filters'] = {
  gender: ['female', 'male', 'neutral'],
  age: ['young', 'middle_aged', 'old'],
  language: ['en', 'es', 'fr', 'de', 'it', 'pt', 'pl', 'hi', 'ja', 'zh', 'ko', 'ar'],
}
const SEARCH_REFUSALS: Record<string, number> = { voice_search_unconfigured: 409, voice_search_unavailable: 409, voice_search_failed: 502 }

const home = (ctx: RequestContext): string => ctx.deps.profileHome(activeProfileName(ctx))

function sidecarOf(ctx: RequestContext) {
  const sidecar = ctx.deps.sidecar()
  if (!sidecar) throw new HttpError(503, 'Speech settings need the Hermes Agent sidecar, which is not running', { condition: 'sidecar_unavailable' })
  return sidecar
}

async function agentVoice(ctx: RequestContext): Promise<SidecarResult<'tts.voice'>> {
  return sidecarOf(ctx).call('tts.voice', { profile_home: home(ctx) })
}

function modelOptions(modelId: string | null): SpeechVoice['model_options'] {
  return modelId && !ELEVENLABS_MODELS.some((m) => m.id === modelId) ? [...ELEVENLABS_MODELS, { id: modelId, label: modelId, fastest: false }] : ELEVENLABS_MODELS
}

async function view(ctx: RequestContext, agent: SidecarResult<'tts.voice'>): Promise<SpeechVoice> {
  const eleven = agent.provider === ELEVENLABS
  // `/api/tts` speaks only a named engine (`tts_unconfigured` otherwise), so the view shows the Agent's default as unset.
  const named = !!str(dict((await ctx.deps.agentConfig.read(home(ctx))).tts).provider).trim()
  return {
    provider: named ? agent.provider : null,
    providers: agent.providers,
    key_supported: agent.key_env !== null,
    key_set: agent.key_set,
    voice_supported: eleven,
    voice_id: eleven ? agent.voice_id : null,
    voice_name: eleven && agent.voice_id ? await ctx.deps.settings.voiceName(agent.voice_id) : null,
    model_id: eleven ? agent.model_id : null,
    model_options: eleven ? modelOptions(agent.model_id) : [],
    voice_search_available: agent.voice_search_available,
    voice_filters: agent.voice_search_available ? ELEVENLABS_FILTERS : { gender: [], age: [], language: [] },
  }
}

export async function speechVoice(ctx: RequestContext): Promise<SpeechVoice> {
  return view(ctx, await agentVoice(ctx))
}

/** Engine, voice and model go to the Agent config's `tts` section in one write; anything else there is kept. */
export async function setSpeechVoice(ctx: RequestContext, input: SpeechVoiceSet): Promise<SpeechVoice> {
  const before = await agentVoice(ctx)
  const provider = input.provider?.trim().toLowerCase() ?? before.provider
  if (!before.providers.some((p) => p.id === provider)) throw new HttpError(400, `This profile cannot speak with '${provider}'`)
  if ((input.voice_id !== undefined || input.model_id !== undefined) && provider !== ELEVENLABS) {
    throw new HttpError(409, 'A voice and model are chosen here only for ElevenLabs', { condition: 'voice_unsupported' })
  }
  if (input.model_id !== undefined && !modelOptions(before.model_id).some((m) => m.id === input.model_id)) throw new HttpError(400, `Unknown ElevenLabs model '${input.model_id}'`)
  await ctx.deps.agentConfig.update(home(ctx), (config) => {
    const tts = config.tts && typeof config.tts === 'object' && !Array.isArray(config.tts) ? config.tts as Dict : {}
    if (input.provider !== undefined) tts.provider = provider
    const eleven = tts.elevenlabs && typeof tts.elevenlabs === 'object' && !Array.isArray(tts.elevenlabs) ? tts.elevenlabs as Dict : {}
    // A switch to ElevenLabs on a profile without a model takes v4 Turbo; a configured model is kept.
    const defaultModel = input.provider !== undefined && provider === ELEVENLABS && input.model_id === undefined && !str(eleven.model_id).trim()
    if (input.voice_id !== undefined || input.model_id !== undefined || defaultModel) {
      if (input.voice_id !== undefined) eleven.voice_id = input.voice_id
      if (input.model_id !== undefined) eleven.model_id = input.model_id
      if (defaultModel) eleven.model_id = ELEVENLABS_DEFAULT_MODEL
      tts.elevenlabs = eleven
    }
    config.tts = tts
  })
  // A typed ID has no name of its own; one picked from search keeps the name it was shown with.
  if (input.voice_id !== undefined) await ctx.deps.settings.rememberVoiceName(input.voice_id, input.voice_name ?? null)
  return speechVoice(ctx)
}

/** The current engine's key, through the same credential writer as Settings › Providers; it is never read back. */
export async function setSpeechKey(ctx: RequestContext, apiKey: string | null): Promise<SpeechVoice> {
  const { key_env: envVar } = await agentVoice(ctx)
  if (!envVar) throw new HttpError(409, 'This speech engine takes no API key', { condition: 'key_unsupported' })
  await writeApiKey(ctx, envVar, apiKey?.trim() || null)
  return speechVoice(ctx)
}

export async function searchSpeechVoices(ctx: RequestContext, query: SpeechVoicesQuery): Promise<SpeechVoices> {
  try {
    return await sidecarOf(ctx).call('tts.voices', { profile_home: home(ctx), ...query })
  } catch (error) {
    const status = error instanceof SidecarError ? SEARCH_REFUSALS[error.condition] : undefined
    if (status && error instanceof SidecarError) throw new HttpError(status, error.message, { condition: error.condition })
    throw error
  }
}
