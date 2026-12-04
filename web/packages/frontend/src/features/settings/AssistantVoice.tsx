import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Cpu, Gauge, KeyRound, MicVocal, Pencil, Search, Trash2 } from 'lucide-react'
import type { SpeechVoice, SpeechVoiceSet } from '@maudecode/talaria-web-contracts'
import { m } from '../../paraglide/messages.js'
import { fetchSpeechVoice, setSpeechKey, setSpeechVoice } from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import { useBootstrap } from '../../app/bootstrap'
import { IconButton } from '../../ui/Button'
import { ConfirmDialog } from '../../ui/Dialog'
import { TextInput } from '../../ui/Field'
import { RowContextMenu, type RowAction } from '../../ui/Menu'
import { Select } from '../../ui/Select'
import { ErrorState, LoadingState } from '../../ui/States'
import { showErrorToast } from '../toast/errorToast'
import { ProviderKeyForm } from './ProvidersSection'
import { SettingAction, SettingRow, SettingsGroup } from './SettingsGroup'
import { VoicePicker } from './VoicePicker'

type VoiceWrite = { patch: SpeechVoiceSet } | { key: string | null }

/** What the drawing shows for this tab's own write until the server's view arrives. */
function optimistic(view: SpeechVoice, write: VoiceWrite): SpeechVoice {
  if ('key' in write) return { ...view, key_set: write.key !== null }
  const { provider, voice_id: voiceId, voice_name: voiceName, model_id: modelId } = write.patch
  return { ...view, ...(provider ? { provider } : {}), ...(voiceId ? { voice_id: voiceId, voice_name: voiceName ?? null } : {}), ...(modelId ? { model_id: modelId } : {}) }
}

/** TAL-2854: each write shows at once; a refusal restores the last confirmed view, and the server's view is read again. */
function useVoiceWrite() {
  const qc = useQueryClient()
  const mutation = useMutation({
    mutationFn: (write: VoiceWrite) => ('key' in write ? setSpeechKey(write.key) : setSpeechVoice(write.patch)),
    onMutate: async (write) => {
      await qc.cancelQueries({ queryKey: keys.speechVoice })
      const previous = qc.getQueryData<SpeechVoice>(keys.speechVoice)
      if (previous) qc.setQueryData(keys.speechVoice, optimistic(previous, write))
      return { previous }
    },
    onError: (error, _write, context) => {
      if (context?.previous) qc.setQueryData(keys.speechVoice, context.previous)
      showErrorToast(error)
      // An unknown outcome (a dropped connection, a timeout) settles on what the server holds.
      void qc.invalidateQueries({ queryKey: keys.speechVoice })
    },
    onSuccess: (view) => { qc.setQueryData(keys.speechVoice, view) },
  })
  return (write: VoiceWrite) => { mutation.mutate(write) }
}

function KeyRow({ view, write }: { view: SpeechVoice; write: (w: VoiceWrite) => void }) {
  const [editing, setEditing] = useState(false)
  const [removing, setRemoving] = useState(false)
  // TAL-2201: a key is the server owner's; anyone else reads whether it is set.
  const canManage = useBootstrap().auth.can_manage_server
  const provider = view.providers.find((p) => p.id === view.provider)?.label ?? view.provider
  const edit = view.key_set ? m.providers_key_replace() : m.providers_key_set()
  const actions = !canManage ? [] : [
    { label: edit, run: () => setEditing((v) => !v), icon: Pencil },
    ...(view.key_set ? [{ label: m.providers_key_remove(), run: () => setRemoving(true), danger: true, icon: Trash2 }] : []),
  ] satisfies RowAction[]
  return (
    <>
      <RowContextMenu label={m.providers_row_menu()} actions={actions} trigger={<div data-speech-key={view.key_set ? 'set' : 'unset'}>
        <SettingAction label={m.providers_api_key()} icon={KeyRound} detail={view.key_set ? m.settings_speech_key_set() : m.settings_speech_key_unset()}>
          {canManage && <IconButton variant="default" label={edit} aria-expanded={editing} onClick={() => setEditing((v) => !v)}><Pencil aria-hidden="true" /></IconButton>}
          {canManage && view.key_set && <IconButton variant="danger" label={m.providers_key_remove()} onClick={() => setRemoving(true)}><Trash2 aria-hidden="true" /></IconButton>}
        </SettingAction>
      </div>} />
      {editing && <div className="py-2"><ProviderKeyForm label={m.providers_key_label({ provider })} hasKey={view.key_set} saving={false} onSubmit={(key) => { setEditing(false); write({ key }) }} /></div>}
      <ConfirmDialog open={removing} onOpenChange={setRemoving} title={m.providers_key_remove_confirm_title({ provider })} description={m.providers_key_remove_confirm_body()} confirmLabel={m.providers_key_remove()} cancelLabel={m.cancel()} danger onConfirm={() => { write({ key: null }) }} />
    </>
  )
}

/** Picked from ElevenLabs search when the Agent offers it; otherwise typed as a voice ID. */
function VoiceRow({ view, write }: { view: SpeechVoice; write: (w: VoiceWrite) => void }) {
  const [picking, setPicking] = useState(false)
  const [draft, setDraft] = useState<string | null>(null)
  const shown = view.voice_name ?? view.voice_id ?? m.settings_speech_voice_default()
  if (!view.voice_search_available) {
    const value = draft ?? view.voice_id ?? ''
    const save = () => { const id = value.trim(); setDraft(null); if (id && id !== view.voice_id) write({ patch: { voice_id: id } }) }
    return (
      <SettingRow label={m.settings_speech_voice()} htmlFor="settingsSpeechVoiceId" hint={m.settings_speech_voice_id_hint()} icon={MicVocal}>
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); save() }}>
          <TextInput id="settingsSpeechVoiceId" className="max-w-56" autoComplete="off" spellCheck={false} value={value} onChange={(e) => setDraft(e.target.value)} />
          <IconButton type="submit" variant="default" label={m.save()} disabled={draft === null}><Check aria-hidden="true" /></IconButton>
        </form>
      </SettingRow>
    )
  }
  return (
    <>
      <RowContextMenu label={m.settings_speech_voice()} actions={[{ label: m.settings_speech_voice_choose(), run: () => setPicking(true), icon: Search }]} trigger={<div data-speech-voice={view.voice_id ?? ''}>
        <SettingAction label={m.settings_speech_voice()} icon={MicVocal} detail={shown}>
          <IconButton variant="default" label={m.settings_speech_voice_choose()} onClick={() => setPicking(true)}><Search aria-hidden="true" /></IconButton>
        </SettingAction>
      </div>} />
      <VoicePicker open={picking} onOpenChange={setPicking} current={view.voice_id} onChoose={(voice) => { setPicking(false); write({ patch: { voice_id: voice.voice_id, voice_name: voice.name } }) }} />
    </>
  )
}

/**
 * TAL-2854: the profile's speaking voice, the Agent's: its engine, the engine's key, and for ElevenLabs the voice and model.
 * `sample` is the group's Play a sample button, which speaks in this voice.
 */
export function AssistantVoiceGroup({ sample }: { sample: React.ReactNode }) {
  const voice = useQuery({ queryKey: keys.speechVoice, queryFn: fetchSpeechVoice })
  const write = useVoiceWrite()
  const view = voice.data
  return (
    <SettingsGroup id="assistant-voice" title={m.settings_group_assistant_voice()} action={view ? sample : undefined}>
      {voice.isPending && <LoadingState compact />}
      {voice.isError && <ErrorState error={voice.error} onRetry={() => { void voice.refetch() }} />}
      {view && <>
        <SettingRow label={m.settings_label_tts_engine()} htmlFor="settingsSpeechProvider" icon={Cpu}>
          <Select id="settingsSpeechProvider" className="max-w-56" value={view.provider} onValueChange={(provider) => { if (provider !== view.provider) write({ patch: { provider } }) }}>
            {view.providers.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
          </Select>
        </SettingRow>
        {view.key_supported && <KeyRow view={view} write={write} />}
        {view.voice_supported && <VoiceRow view={view} write={write} />}
        {view.voice_supported && view.model_options.length > 0 && (
          <SettingRow label={m.settings_speech_model()} htmlFor="settingsSpeechModel" icon={Gauge}>
            <Select id="settingsSpeechModel" className="max-w-56" value={view.model_id ?? ''} onValueChange={(model) => { if (model !== view.model_id) write({ patch: { model_id: model } }) }}>
              {view.model_options.map((o) => <option key={o.id} value={o.id}>{o.fastest ? m.settings_speech_model_fastest({ model: o.label }) : o.label}</option>)}
            </Select>
          </SettingRow>
        )}
      </>}
    </SettingsGroup>
  )
}
