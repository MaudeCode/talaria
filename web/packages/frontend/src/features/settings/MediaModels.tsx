import { useRef, useState } from 'react'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Image, Search, Video } from 'lucide-react'
import type { MediaKind, MediaModel, MediaModelFilter, MediaModels, MediaModelSet } from '@maudecode/talaria-web-contracts'
import { m } from '../../paraglide/messages.js'
import { fetchMediaModels, setMediaModel } from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import { useDebounced } from '../../lib/useDebounced'
import { FilterChips, FilterMenu, FilterRadioItem } from '../../shell/FilterMenu'
import { Dialog } from '../../ui/Dialog'
import { TextInput } from '../../ui/Field'
import { MenuGroupLabel, MenuRadioGroup, RowContextMenu } from '../../ui/Menu'
import { EmptyState, ErrorState, LoadingState } from '../../ui/States'
import { showErrorToast } from '../toast/errorToast'
import { useResourceEffects, useResourceMutation, withEffect } from '../sessions/useResourceMutation'
import { PickerOption } from './PickerOption'
import { SettingAction, SettingLink, SettingsGroup } from './SettingsGroup'

type Group = NonNullable<MediaModels[MediaKind]>
const KINDS = [
  { kind: 'image', icon: Image, label: m.settings_label_image_model, choose: m.media_models_choose_image },
  { kind: 'video', icon: Video, label: m.settings_label_video_model, choose: m.media_models_choose_video },
] as const
const TAKES: Record<MediaModelFilter, () => string> = { end_frame: m.media_models_end_frame, camera: m.media_models_camera_moves, references: m.media_models_references }
const resource = (kind: MediaKind) => `media-model:${kind}`
/** A choice with the label the picker showed, for the row until the server's view arrives. */
type Choice = MediaModelSet & { label: string }

/** One line of what the server says a model costs and takes, in the server's order; parts it does not state are left out. */
function detail(model: MediaModel): string {
  const { durations: span, references: refs } = model
  return [
    model.price,
    span && (span.default === null ? m.media_models_seconds(span) : m.media_models_seconds_default({ min: span.min, max: span.max, default: span.default })),
    model.end_frame && m.media_models_end_frame(),
    model.camera_motions.length > 0 && m.media_models_camera_count({ count: model.camera_motions.length }),
    refs && refs.images > 0 && m.media_models_reference_images({ count: refs.images }),
    refs && refs.videos > 0 && m.media_models_reference_videos({ count: refs.videos }),
    refs && refs.audios > 0 && m.media_models_reference_audios({ count: refs.audios }),
  ].filter(Boolean).join(' · ')
}

/** The provider's models, narrowed by the server to a search and, where some model takes one, an end frame, camera moves or references. */
function MediaModelPicker({ open, onOpenChange, kind, title, group, onChoose }: { open: boolean; onOpenChange: (open: boolean) => void; kind: MediaKind; title: string; group: Group; onChoose: (model: MediaModel) => void }) {
  const [query, setQuery] = useState('')
  const [takes, setTakes] = useState<MediaModelFilter | null>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const q = useDebounced(query.trim(), 250)
  const request = { ...(q ? { q } : {}), ...(takes ? { takes } : {}) }
  const found = useQuery({ queryKey: keys.mediaModelsFound(request), queryFn: () => fetchMediaModels(request), enabled: open, placeholderData: keepPreviousData })
  const shown = found.data?.[kind]?.models ?? []
  const chips = [
    ...(query.trim() ? [{ key: 'query', label: query.trim(), clear: () => setQuery('') }] : []),
    ...(takes ? [{ key: 'takes', label: TAKES[takes](), clear: () => setTakes(null) }] : []),
  ]
  const filterMenu = (
    <FilterMenu label={m.media_models_filters()} filtered={chips.length > 0} search={searchInput} header={<div className="relative w-56 max-w-full px-1 pt-1 pb-2">
      <Search size={14} aria-hidden="true" className="pointer-events-none absolute start-4 top-4 text-muted" />
      <TextInput ref={searchInput} type="search" value={query} placeholder={m.media_models_search()} aria-label={m.media_models_search()} autoComplete="off" className="ps-8" onChange={(e) => setQuery(e.target.value)} />
    </div>}>
      {group.filters.length > 0 && <MenuRadioGroup value={takes ?? ''} onValueChange={(value: string) => setTakes(group.filters.find((key) => key === value) ?? null)}>
        <MenuGroupLabel>{m.media_models_takes()}</MenuGroupLabel>
        <FilterRadioItem value="">{m.media_models_any()}</FilterRadioItem>
        {group.filters.map((key) => <FilterRadioItem key={key} value={key}>{TAKES[key]()}</FilterRadioItem>)}
      </MenuRadioGroup>}
    </FilterMenu>
  )
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={title} action={filterMenu} maxWidth={560}>
      <div className="flex flex-col gap-3" data-media-model-picker="">
        <FilterChips label={m.media_models_filters()} chips={chips} />
        {found.isPending && <LoadingState compact />}
        {found.isError && !found.data && <ErrorState error={found.error} onRetry={() => { void found.refetch() }} />}
        {found.isSuccess && shown.length === 0 && <EmptyState compact>{m.media_models_empty()}</EmptyState>}
        {shown.length > 0 && <ul className="flex flex-col divide-y divide-border-subtle" aria-label={title}>
          {shown.map((model) => <RowContextMenu key={model.id} label={model.label} actions={[{ label: m.settings_speech_voices_use({ name: model.label }), run: () => onChoose(model), icon: Check }]} trigger={<li className="flex items-center gap-2 py-1.5" data-media-model={model.id}>
            <PickerOption name={model.label} detail={detail(model)} chosen={model.id === group.selected} onChoose={() => onChoose(model)} />
          </li>} />)}
        </ul>}
      </div>
    </Dialog>
  )
}

/**
 * TAL-3243: the image and video model the profile's active providers generate with. A choice shows at once (the shared
 * optimistic-write owner): a refusal restores the server's view with its error, and an unknown outcome keeps the shown
 * model until a fresh read decides it.
 */
export function MediaModelsGroup() {
  const qc = useQueryClient()
  const query = useQuery({ queryKey: keys.mediaModels, queryFn: () => fetchMediaModels() })
  const effects = useResourceEffects()
  const [picking, setPicking] = useState<MediaKind | null>(null)
  const mutation = useResourceMutation({
    resource: (input: Choice) => resource(input.kind),
    effect: (input: Choice) => ({ fields: { selected: input.model, selected_label: input.label } }),
    queryKey: keys.mediaModels,
    mutationFn: ({ kind, model }: Choice) => setMediaModel({ kind, model }),
    onSuccess: (view) => { qc.setQueryData(keys.mediaModels, view) },
    onError: showErrorToast,
  })
  const view = query.data
  return (
    <SettingsGroup id="media-models" title={m.settings_group_media_models()}>
      {query.isPending && <LoadingState compact />}
      {query.isError && !view && <ErrorState error={query.error} onRetry={() => { void query.refetch() }} />}
      {view && !view.image && !view.video && <EmptyState compact>{m.media_models_none()}</EmptyState>}
      {view && (view.image ?? view.video) && KINDS.map(({ kind, icon, label, choose }) => {
        const group = view[kind] && withEffect(view[kind], effects[resource(kind)])
        if (!group) return <SettingAction key={kind} label={label()} icon={icon} detail={m.media_models_no_provider()} />
        return <div key={kind} data-media-kind={kind}>
          <SettingLink label={label()} icon={icon} detail={group.selected_label ? `${group.selected_label} · ${group.provider}` : group.provider} onClick={() => setPicking(kind)} />
          <MediaModelPicker open={picking === kind} onOpenChange={(open) => setPicking(open ? kind : null)} kind={kind} title={choose()} group={group} onChoose={(model) => { setPicking(null); if (model.id !== group.selected) mutation.mutate({ kind, model: model.id, label: model.label }) }} />
        </div>
      })}
    </SettingsGroup>
  )
}
