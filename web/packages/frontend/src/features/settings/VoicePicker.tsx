import { Fragment, useEffect, useRef, useState } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { Check, Play, Search, Square, X } from 'lucide-react'
import type { SpeechVoice, SpeechVoices, SpeechVoicesQuery } from '@maudecode/talaria-web-contracts'
import { m } from '../../paraglide/messages.js'
import { searchSpeechVoices } from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import { useLocale } from '../../i18n/useLocale'
import { useDebounced } from '../../lib/useDebounced'
import { FilterMenu, FilterRadioItem } from '../../shell/FilterMenu'
import { IconButton } from '../../ui/Button'
import { Dialog } from '../../ui/Dialog'
import { TextInput } from '../../ui/Field'
import { MenuGroupLabel, MenuRadioGroup, MenuSeparator, RowContextMenu } from '../../ui/Menu'
import { cn } from '../../ui/cn'
import { EmptyState, ErrorState, LoadingState } from '../../ui/States'
import { stopSpeaking } from '../voice/tts'

type Voice = SpeechVoices['voices'][number]
type VoiceFilters = SpeechVoice['voice_filters']
type Filters = Pick<SpeechVoicesQuery, keyof VoiceFilters | 'source'>
type FilterKey = 'query' | keyof Filters

const GENDER_LABELS = new Map([['female', m.settings_speech_voices_female], ['male', m.settings_speech_voices_male], ['neutral', m.settings_speech_voices_neutral]])
const AGE_LABELS = new Map([['young', m.settings_speech_voices_young], ['middle_aged', m.settings_speech_voices_middle_aged], ['old', m.settings_speech_voices_old]])
const FILTER_KEYS = ['gender', 'age', 'language'] as const satisfies readonly (keyof VoiceFilters)[]
const SOURCES = { account: m.settings_speech_voices_account, library: m.settings_speech_voices_library }
const DEFAULT_FILTERS: Filters = { source: 'account' }

/** One voice preview at a time; closing the picker or leaving the page stops it. */
function usePreview() {
  const audio = useRef<HTMLAudioElement | null>(null)
  const [playing, setPlaying] = useState<string | null>(null)
  const stop = () => { audio.current?.pause(); audio.current = null; setPlaying(null) }
  useEffect(() => () => { audio.current?.pause() }, [])
  const toggle = (voice: Voice) => {
    const same = playing === voice.voice_id
    stop()
    if (same || !voice.preview_url) return
    stopSpeaking()
    const clip = new Audio(voice.preview_url)
    audio.current = clip
    setPlaying(voice.voice_id)
    clip.onended = clip.onerror = () => { if (audio.current === clip) stop() }
    clip.play().catch(() => { if (audio.current === clip) stop() })
  }
  return { playing, toggle, stop }
}

/**
 * TAL-2854: ElevenLabs voices from the account or the public library, searched and filtered through the one filter
 * button, each with its preview. Choosing one closes the picker.
 */
export function VoicePicker({ open, onOpenChange, current, voiceFilters, onChoose }: { open: boolean; onOpenChange: (open: boolean) => void; current: string | null; voiceFilters: VoiceFilters; onChoose: (voice: Voice) => void }) {
  const locale = useLocale()
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS)
  const [query, setQuery] = useState('')
  const searchInput = useRef<HTMLInputElement>(null)
  const debounced = useDebounced(query.trim(), 300)
  const request: SpeechVoicesQuery = { ...filters, ...(debounced ? { query: debounced } : {}) }
  const pages = useInfiniteQuery({
    queryKey: keys.speechVoices(request),
    initialPageParam: '',
    queryFn: ({ pageParam }) => searchSpeechVoices({ ...request, ...(pageParam ? { page: pageParam } : {}) }),
    getNextPageParam: (last) => last.next_page ?? undefined,
    enabled: open,
  })
  const preview = usePreview()
  const close = (next: boolean) => { if (!next) preview.stop(); onOpenChange(next) }
  const choose = (voice: Voice) => { preview.stop(); onChoose(voice) }
  const options = {
    gender: { title: m.settings_speech_voices_gender, label: (value: string) => GENDER_LABELS.get(value)?.() ?? value },
    age: { title: m.settings_speech_voices_age, label: (value: string) => AGE_LABELS.get(value)?.() ?? value },
    language: { title: m.settings_speech_voices_language, label: (code: string) => {
      try { return new Intl.DisplayNames([locale], { type: 'language', fallback: 'none' }).of(code) ?? code } catch { return code }
    } },
  }
  const voices = pages.data?.pages.flatMap((page) => page.voices) ?? []
  const set = (patch: Partial<Filters>) => setFilters((cur) => ({ ...cur, ...patch }))
  const active: { key: FilterKey; label: string }[] = [
    ...(query.trim() ? [{ key: 'query' as const, label: query.trim() }] : []),
    ...(filters.source !== DEFAULT_FILTERS.source ? [{ key: 'source' as const, label: SOURCES[filters.source]() }] : []),
    ...FILTER_KEYS.flatMap((key) => {
      const value = filters[key]
      return value ? [{ key, label: options[key].label(value) }] : []
    }),
  ]
  const clear = (key: FilterKey) => { if (key === 'query') setQuery(''); else if (key === 'source') set({ source: DEFAULT_FILTERS.source }); else set({ [key]: undefined }) }
  const filterMenu = (
    <FilterMenu label={m.settings_speech_voices_filters()} filtered={active.length > 0} search={searchInput} header={<div className="relative w-56 max-w-full px-1 pt-1 pb-2">
      <Search size={14} aria-hidden="true" className="pointer-events-none absolute start-4 top-4 text-muted" />
      <TextInput ref={searchInput} type="search" value={query} placeholder={m.settings_speech_voices_search()} aria-label={m.settings_speech_voices_search()} autoComplete="off" className="ps-8" onChange={(e) => setQuery(e.target.value)} />
    </div>}>
      <MenuRadioGroup value={filters.source} onValueChange={(value: string) => { set({ source: value === 'library' ? 'library' : 'account' }) }}>
        <MenuGroupLabel>{m.settings_speech_voices_source()}</MenuGroupLabel>
        {Object.entries(SOURCES).map(([value, label]) => <FilterRadioItem key={value} value={value}>{label()}</FilterRadioItem>)}
      </MenuRadioGroup>
      {FILTER_KEYS.map((key) => {
        const { title, label } = options[key]
        return <Fragment key={key}>
          <MenuSeparator />
          <MenuRadioGroup value={filters[key] ?? ''} onValueChange={(value: string) => set({ [key]: value || undefined })}>
            <MenuGroupLabel>{title()}</MenuGroupLabel>
            <FilterRadioItem value="">{m.settings_speech_voices_any()}</FilterRadioItem>
            {voiceFilters?.[key]?.map((value) => <FilterRadioItem key={value} value={value}>{label(value)}</FilterRadioItem>)}
          </MenuRadioGroup>
        </Fragment>
      })}
    </FilterMenu>
  )
  return (
    <Dialog open={open} onOpenChange={close} title={m.settings_speech_voice_choose()} action={filterMenu} maxWidth={560}>
      <div className="flex flex-col gap-3" data-voice-picker="">
        {active.length > 0 && <ul aria-label={m.settings_speech_voices_filters()} className="flex flex-wrap gap-2">
          {active.map(({ key, label }) => {
            const remove = { label: m.logs_clear_filter({ value: label }), run: () => clear(key), icon: X }
            return <RowContextMenu key={key} label={label} actions={[remove]} trigger={<li className="flex min-w-0 max-w-full items-center rounded-md border border-border ps-2.5 text-xs text-text">
              <span className="max-w-48 truncate" title={label}>{label}</span>
              <IconButton variant="ghost" label={remove.label} className="size-6 [&_svg]:size-3" onClick={remove.run}><X aria-hidden="true" /></IconButton>
            </li>} />
          })}
        </ul>}
        {pages.isPending && <LoadingState compact />}
        {pages.isError && <ErrorState error={pages.error} onRetry={() => { void pages.refetch() }} />}
        {pages.isSuccess && voices.length === 0 && <EmptyState compact>{m.settings_speech_voices_empty()}</EmptyState>}
        {voices.length > 0 && <ul className="flex flex-col divide-y divide-border-subtle" aria-label={m.settings_speech_voices()}>
          {voices.map((voice) => {
            const chosen = voice.voice_id === current
            const playing = preview.playing === voice.voice_id
            const previewLabel = playing ? m.settings_speech_voices_preview_stop({ name: voice.name }) : m.settings_speech_voices_preview({ name: voice.name })
            const actions = [
              { label: m.settings_speech_voices_use({ name: voice.name }), run: () => choose(voice), icon: Check },
              ...(voice.preview_url ? [{ label: previewLabel, run: () => preview.toggle(voice), icon: playing ? Square : Play }] : []),
            ]
            return <RowContextMenu key={voice.voice_id} label={voice.name} actions={actions} trigger={<li className="flex items-center gap-2 py-1.5" data-voice-row={voice.voice_id}>
              <button type="button" aria-pressed={chosen} className={cn('flex min-w-0 flex-1 flex-col items-start rounded-md px-2 py-1 text-start hover:bg-hover', chosen && 'text-accent-text')} onClick={() => choose(voice)}>
                <span className="flex max-w-full items-center gap-1.5 text-sm font-medium"><span className="truncate">{voice.name}</span>{chosen && <Check size={14} aria-hidden="true" />}</span>
                {voice.detail && <span className="line-clamp-2 text-xs text-muted">{voice.detail}</span>}
              </button>
              {voice.preview_url && <IconButton variant="ghost" label={previewLabel} active={playing} onClick={() => preview.toggle(voice)}>{playing ? <Square aria-hidden="true" /> : <Play aria-hidden="true" />}</IconButton>}
            </li>} />
          })}
        </ul>}
        {pages.hasNextPage && <button type="button" className="self-start py-2 text-xs text-muted hover:text-text" disabled={pages.isFetchingNextPage} onClick={() => { void pages.fetchNextPage() }}>{m.settings_speech_voices_more()}</button>}
      </div>
    </Dialog>
  )
}
