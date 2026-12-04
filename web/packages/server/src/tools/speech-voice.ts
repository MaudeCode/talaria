/**
 * TAL-2854: the profile's speaking voice for Settings › Speech. The sidecar reads the Agent's engine list, key resolution
 * and ElevenLabs voice search; this module shapes the view, writes `tts.*` to the Agent config and the key to the profile
 * `.env`, and remembers the names voice search showed.
 */
import type { SidecarResult, SpeechVoice, SpeechVoiceSet, SpeechVoices, SpeechVoicesQuery } from '@maudecode/talaria-web-contracts'
import { HttpError } from '../api/router.js'
import { activeProfileName } from '../auth/gate.js'
import type { RequestContext } from '../http/context.js'
import { EnvWriteError } from '../providers/env-file.js'
import { RuntimeCredentialError, writeRuntimeCredential } from '../providers/runtime-env.js'
import { SidecarError } from '../sidecar/client.js'
import type { Dict } from '../config/agent-config.js'

const ELEVENLABS = 'elevenlabs'
/** Talk mode's pick first: Flash answers fastest; Multilingual v2 is the Agent's default. */
const ELEVENLABS_MODELS = [
  { id: 'eleven_flash_v2_5', label: 'Flash v2.5', fastest: true },
  { id: 'eleven_multilingual_v2', label: 'Multilingual v2', fastest: false },
]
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
  return {
    provider: agent.provider,
    providers: agent.providers,
    key_supported: agent.key_env !== null,
    key_set: agent.key_set,
    voice_supported: eleven,
    voice_id: eleven ? agent.voice_id : null,
    voice_name: eleven && agent.voice_id ? await ctx.deps.settings.voiceName(agent.voice_id) : null,
    model_id: eleven ? agent.model_id : null,
    model_options: eleven ? modelOptions(agent.model_id) : [],
    voice_search_available: agent.voice_search_available,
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
    if (input.voice_id !== undefined || input.model_id !== undefined) {
      const eleven = tts.elevenlabs && typeof tts.elevenlabs === 'object' && !Array.isArray(tts.elevenlabs) ? tts.elevenlabs as Dict : {}
      if (input.voice_id !== undefined) eleven.voice_id = input.voice_id
      if (input.model_id !== undefined) eleven.model_id = input.model_id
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
  const key = apiKey?.trim() || null
  if (key && /[\r\n]/.test(key)) throw new HttpError(400, 'API key must not contain newline characters.')
  if (key && key.length < 8) throw new HttpError(400, 'API key appears too short.')
  const { key_env: envVar } = await agentVoice(ctx)
  if (!envVar) throw new HttpError(409, 'This speech engine takes no API key', { condition: 'key_unsupported' })
  try {
    await writeRuntimeCredential({ env: ctx.deps.config.env, sidecar: ctx.deps.sidecar, log: ctx.deps.log }, ctx.deps.isRootProfile(activeProfileName(ctx)), home(ctx), envVar, key)
  } catch (error) {
    if (error instanceof RuntimeCredentialError) throw new HttpError(503, error.message)
    if (error instanceof EnvWriteError) throw new HttpError(error.status, `Failed to save API key: ${error.message}`, { condition: error.condition })
    throw error
  }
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
