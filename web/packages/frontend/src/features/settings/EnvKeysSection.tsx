import { memo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowUpRight, Check, KeyRound, Pencil, Plus, RefreshCw, Search, Trash2, X, type LucideIcon } from 'lucide-react'
import type { EnvKeyItem, EnvKeySection, EnvKeySource, EnvKeysList } from '@maudecode/talaria-web-contracts'
import { m } from '../../paraglide/messages.js'
import * as api from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import { useDebounced } from '../../lib/useDebounced'
import { HubPage } from '../../shell/AppShell'
import { useActiveProfileName } from '../../shell/ProfileMenu'
import { StatusDot, type DotState } from '../../ui/Badge'
import { Button, IconButton } from '../../ui/Button'
import { cn } from '../../ui/cn'
import { ConfirmDialog, Dialog, DialogFooter } from '../../ui/Dialog'
import { HelpTip, TextInput } from '../../ui/Field'
import { Row, RowList } from '../../ui/List'
import { RowContextMenu, type RowAction } from '../../ui/Menu'
import { RowActionButtons } from '../../ui/RowActionsMenu'
import { EmptyState, ErrorState, LoadingState } from '../../ui/States'
import { useResourceEffects, useResourceMutation, type ResourceEffect } from '../sessions/useResourceMutation'
import { showErrorToast } from '../toast/errorToast'
import { showToast } from '../toast/toast'
import { SETTINGS_PAGE, SettingRow, SettingsGroup, SettingsStats } from './SettingsRows'

/** Non-secret optimistic overlay for one profile key; plaintext values never enter query cache or effects. */
type EnvKeyEffect =
  | { op: 'set'; profile: string; key: string }
  | { op: 'remove'; profile: string; key: string }

interface SetEnvKeyVars { key: string; value: string; profile: string }
interface RemoveEnvKeyVars { key: string; profile: string }

const SOURCE_LABEL: Record<Exclude<EnvKeySource, 'none'>, () => string> = {
  dotenv: m.env_keys_source_dotenv,
  process_env: m.env_keys_source_process_env,
  managed: m.env_keys_source_managed,
}

const SOURCE_DOT: Record<EnvKeySource, DotState> = {
  none: 'idle',
  dotenv: 'ok',
  process_env: 'ok',
  managed: 'changed',
}

function safeDocUrl(url: string | null): string | null {
  return url && /^https?:\/\//i.test(url) ? url : null
}

function envKeyResource(profile: string, key: string): string {
  return `env-key:${profile}:${key}`
}

/**
 * Overlays active optimistic writes for `data.profile` onto the server-owned listing without client-side categorization
 * or masking. Plaintext never enters this projection; confirmed/reconciled server reads replace it.
 */
function projectEnvKeys(data: EnvKeysList, effects: Record<string, ResourceEffect<EnvKeyEffect>>) {
  const active = new Map<string, EnvKeyEffect>()
  for (const effect of Object.values(effects)) {
    const val = effect.value
    if (val && val.profile === data.profile) active.set(val.key, val)
  }
  if (active.size === 0) {
    return { sections: data.sections, setCount: data.set_count, totalCount: data.total_count }
  }

  const seen = new Set<string>()
  const sections: EnvKeySection[] = []
  for (const section of data.sections) {
    const nextKeys: EnvKeyItem[] = []
    for (const item of section.keys) {
      seen.add(item.key)
      const effect = active.get(item.key)
      if (!effect) {
        nextKeys.push(item)
      } else if (effect.op === 'remove') {
        if (!item.custom) {
          nextKeys.push({
            ...item,
            is_set: false,
            source: 'none',
            masked_value: null,
            can_remove: false,
            remove_refusal: null,
          })
        }
      } else {
        nextKeys.push({
          ...item,
          is_set: true,
          source: 'dotenv',
          masked_value: null,
          can_remove: true,
          remove_refusal: null,
        })
      }
    }
    if (nextKeys.length > 0) sections.push({ ...section, keys: nextKeys })
  }

  const addedCustom: EnvKeyItem[] = []
  for (const effect of active.values()) {
    if (effect.op !== 'set' || seen.has(effect.key)) continue
    addedCustom.push({
      key: effect.key,
      label: effect.key,
      description: '',
      section: 'custom',
      url: null,
      is_secret: true,
      advanced: false,
      custom: true,
      provider: null,
      provider_label: null,
      tools: [],
      is_set: true,
      source: 'dotenv',
      masked_value: null,
      can_edit: true,
      can_remove: true,
      edit_refusal: null,
      remove_refusal: null,
    })
  }
  if (addedCustom.length > 0) {
    const customIdx = sections.findIndex((s) => s.id === 'custom')
    const existing = customIdx >= 0 ? sections[customIdx] : undefined
    if (existing) {
      sections[customIdx] = { ...existing, keys: [...existing.keys, ...addedCustom] }
    } else {
      sections.push({ id: 'custom', label: m.env_keys_section_custom(), keys: addedCustom })
    }
  }

  let setCount = 0
  let totalCount = 0
  for (const section of sections) {
    totalCount += section.keys.length
    for (const item of section.keys) if (item.is_set) setCount += 1
  }
  return { sections, setCount, totalCount }
}

/**
 * TAL-3127: Settings › Environment keys. Renders TAL-2660's profile-scoped environment key catalog and CRUD over plain
 * Settings rows with optimistic updates, definite-refusal rollback, uncertain-outcome reconciliation, and clean profile
 * isolation (re-keyed per active profile so open editors and secret inputs clear on switch).
 */
export function EnvKeysSection() {
  const activeProfile = useActiveProfileName()
  return <EnvKeysProfileView key={activeProfile ?? ''} activeProfile={activeProfile} />
}

function EnvKeysProfileView({ activeProfile }: { activeProfile: string | undefined }) {
  const qc = useQueryClient()
  const [filter, setFilter] = useState('')
  const q = useDebounced(filter.trim(), 250)
  const [editingKey, setEditingKey] = useState<string | null>(null)
  const [addingCustom, setAddingCustom] = useState(false)
  const [removing, setRemoving] = useState<EnvKeyItem | null>(null)

  const query = useQuery({
    queryKey: keys.envKeys.list(activeProfile, q),
    queryFn: ({ signal }) => api.fetchEnvKeys({ ...(q ? { q } : {}) }, signal),
    staleTime: 30_000,
    // Keep rows visible while filtering within the same profile; drop immediately on profile switch.
    placeholderData: (previous) => (previous && previous.profile === activeProfile ? previous : undefined),
  })

  const effects = useResourceEffects<EnvKeyEffect>()
  const invalidateRelated = () => {
    void qc.invalidateQueries({ queryKey: keys.providers })
    void qc.invalidateQueries({ queryKey: keys.models })
  }

  const saveKey = useResourceMutation({
    resource: ({ profile, key }: SetEnvKeyVars) => envKeyResource(profile, key),
    exclusive: true,
    queryKey: keys.envKeys.all,
    effect: ({ profile, key }) => ({ value: { op: 'set', profile, key } }),
    mutationFn: ({ key, value, profile }) => api.setEnvKey({ key, value, profile }),
    onSuccess: (res) => {
      showToast(res.action === 'updated' ? m.env_keys_updated_toast({ key: res.key }) : m.env_keys_saved_toast({ key: res.key }))
      invalidateRelated()
    },
    onError: (error) => showErrorToast(error),
  })

  const removeKey = useResourceMutation({
    resource: ({ profile, key }: RemoveEnvKeyVars) => envKeyResource(profile, key),
    exclusive: true,
    queryKey: keys.envKeys.all,
    effect: ({ profile, key }) => ({ value: { op: 'remove', profile, key } }),
    mutationFn: ({ key, profile }) => api.deleteEnvKey({ key, profile }),
    onSuccess: (res) => {
      showToast(m.env_keys_removed_toast({ key: res.key }))
      invalidateRelated()
    },
    onError: (error) => showErrorToast(error),
  })

  const data = query.data
  const projected = data ? projectEnvKeys(data, effects) : null
  const headerActions = (
    <>
      <IconButton variant="ghost" tooltipSide="bottom" label={m.refresh()} onClick={() => { void query.refetch() }}>
        <RefreshCw aria-hidden="true" />
      </IconButton>
      {data?.can_add_custom && (
        <IconButton variant="primary" tooltipSide="bottom" label={m.env_keys_add_custom()} onClick={() => setAddingCustom(true)}>
          <Plus aria-hidden="true" />
        </IconButton>
      )}
    </>
  )

  return (
    <HubPage title={m.settings_section_keys_title()} help={m.env_keys_help()} actions={headerActions}>
      <div className={SETTINGS_PAGE} data-section="keys" data-env-profile={data?.profile ?? activeProfile ?? ''}>
        {query.isPending && <LoadingState compact />}
        {query.isError && !data && <ErrorState error={query.error} onRetry={() => { void query.refetch() }} />}
        {data && projected && (
          <>
            {query.isError && <p role="alert" className="text-xs text-warning">{query.error instanceof Error ? query.error.message : m.error_generic()}</p>}
            {data.refusal && <p role="status" className="text-xs text-muted" data-env-keys-refusal="">{data.refusal}</p>}
            <SettingsStats label={m.settings_section_keys_title()} stats={[
              { id: 'configured', label: m.env_keys_stat_configured(), value: String(projected.setCount), mode: m.env_keys_stat_of_total({ total: projected.totalCount }) },
              { id: 'profile', label: m.env_keys_stat_profile(), value: data.profile, title: data.profile },
            ]} />
            <div className="relative">
              <Search size={14} aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted" />
              <TextInput
                type="search"
                className="pl-8"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder={m.env_keys_filter()}
                aria-label={m.env_keys_filter()}
                autoComplete="off"
              />
            </div>
            {projected.sections.length === 0 ? (
              <EmptyState compact>{q ? m.env_keys_filter_empty() : m.env_keys_empty()}</EmptyState>
            ) : (
              <div className={cn(SETTINGS_PAGE, query.isPlaceholderData && 'opacity-60')}>
                {projected.sections.map((section) => (
                  <SettingsGroup key={section.id} id={`env-keys-${section.id}`} section={`env-keys-${section.id}`} title={section.label} detail={section.keys.length}>
                    <RowList aria-label={section.label}>
                      {section.keys.map((item) => (
                        <EnvKeyRow
                          key={item.key}
                          item={item}
                          profileRefusal={data.refusal}
                          editing={editingKey === item.key}
                          onEdit={setEditingKey}
                          onSave={(value) => {
                            setEditingKey(null)
                            saveKey.mutate({ key: item.key, value, profile: data.profile })
                          }}
                          onRemove={setRemoving}
                        />
                      ))}
                    </RowList>
                  </SettingsGroup>
                ))}
              </div>
            )}
          </>
        )}
      </div>
      {addingCustom && data && (
        <AddCustomEnvKeyDialog
          onClose={() => setAddingCustom(false)}
          onSubmit={({ key, value }) => {
            setAddingCustom(false)
            saveKey.mutate({ key, value, profile: data.profile })
          }}
        />
      )}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => { if (!open) setRemoving(null) }}
        title={m.env_keys_remove_confirm_title({ key: removing?.key ?? '' })}
        description={m.env_keys_remove_confirm_body({ key: removing?.key ?? '', profile: data?.profile ?? activeProfile ?? '' })}
        confirmLabel={m.env_keys_remove()}
        cancelLabel={m.cancel()}
        danger
        onConfirm={() => {
          if (!removing || !data) return
          if (editingKey === removing.key) setEditingKey(null)
          removeKey.mutate({ key: removing.key, profile: data.profile })
        }}
      />
    </HubPage>
  )
}

interface EnvKeyRowProps {
  item: EnvKeyItem
  profileRefusal: string | null
  editing: boolean
  onEdit: (key: string | null) => void
  onSave: (value: string) => void
  onRemove: (item: EnvKeyItem) => void
}

const EnvKeyRow = memo(function EnvKeyRow({ item, profileRefusal, editing, onEdit, onSave, onRemove }: EnvKeyRowProps) {
  const docUrl = safeDocUrl(item.url)
  const actions: (RowAction & { icon: LucideIcon })[] = []
  if (item.can_edit) {
    actions.push({
      label: item.is_set ? m.env_keys_replace() : m.env_keys_set(),
      run: () => onEdit(editing ? null : item.key),
      expanded: editing,
      icon: item.is_set ? Pencil : KeyRound,
    })
  }
  if (item.can_remove) {
    actions.push({
      label: m.env_keys_remove(),
      run: () => onRemove(item),
      danger: true,
      icon: Trash2,
    })
  }

  const sourceWord = item.source === 'none' ? null : SOURCE_LABEL[item.source]()
  const statusParts = item.is_set ? [item.masked_value, sourceWord].filter(Boolean).join(' · ') : m.env_keys_not_set()

  // Show per-key restriction help only when it differs from a profile-wide refusal already shown at the top.
  const editRestriction = !item.can_edit && item.edit_refusal && item.edit_refusal !== profileRefusal ? item.edit_refusal : null
  const removeRestriction = item.is_set && !item.can_remove && item.remove_refusal && item.remove_refusal !== profileRefusal && item.remove_refusal !== editRestriction ? item.remove_refusal : null

  return (
    <RowContextMenu
      label={m.env_keys_row_menu({ key: item.key })}
      actions={actions}
      trigger={
        <Row className="gap-2 py-3" data-env-key={item.key} data-env-source={item.source} data-env-set={item.is_set ? 'true' : 'false'}>
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center">
                <span className="min-w-0 truncate text-sm font-medium text-text" title={item.label}>{item.label}</span>
                {(item.description || docUrl) && (
                  <HelpTip label={m.field_help_about({ label: item.label })} className="shrink-0">
                    <div className="flex flex-col gap-1.5">
                      {item.description && <span>{item.description}</span>}
                      {docUrl && (
                        <a href={docUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-accent-text hover:underline">
                          {m.env_keys_open_docs()}<ArrowUpRight size={12} aria-hidden="true" />
                        </a>
                      )}
                    </div>
                  </HelpTip>
                )}
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted">
                <StatusDot state={SOURCE_DOT[item.source]} title={statusParts}>
                  {item.is_set && item.masked_value ? <><span className="font-mono">{item.masked_value}</span>{sourceWord ? ` · ${sourceWord}` : ''}</> : statusParts}
                </StatusDot>
                <span className="min-w-0 max-w-full truncate font-mono" title={item.key}>{item.key}</span>
                {item.advanced && <span>{m.env_keys_advanced()}</span>}
                {item.tools.length > 0 && <span className="truncate">{item.tools.join(', ')}</span>}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {editRestriction && <HelpTip label={m.env_keys_edit_unavailable({ key: item.key })} className="shrink-0">{editRestriction}</HelpTip>}
              {removeRestriction && <HelpTip label={m.env_keys_remove_unavailable({ key: item.key })} className="shrink-0">{removeRestriction}</HelpTip>}
              <RowActionButtons actions={actions} />
            </div>
          </div>
          {editing && (
            <EnvKeyInlineForm
              item={item}
              onSubmit={onSave}
              onCancel={() => onEdit(null)}
            />
          )}
        </Row>
      }
    />
  )
})

function EnvKeyInlineForm({ item, onSubmit, onCancel }: { item: EnvKeyItem; onSubmit: (value: string) => void; onCancel: () => void }) {
  const [value, setValue] = useState('')
  const cancel = () => {
    setValue('')
    onCancel()
  }
  return (
    <form
      className="flex items-center gap-2 pt-1"
      onSubmit={(e) => {
        e.preventDefault()
        const trimmed = value.trim()
        if (!trimmed) return
        setValue('')
        onSubmit(trimmed)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          cancel()
        }
      }}
    >
      <TextInput
        className="min-w-0 flex-1"
        type={item.is_secret ? 'password' : 'text'}
        autoComplete="new-password"
        spellCheck={false}
        autoCapitalize="none"
        autoFocus
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={item.is_set ? m.env_keys_value_placeholder_replace() : m.env_keys_value_placeholder_new()}
        aria-label={m.env_keys_value_label({ key: item.key })}
      />
      <IconButton type="submit" variant="default" label={m.save()} disabled={!value.trim()}>
        <Check aria-hidden="true" />
      </IconButton>
      <IconButton variant="ghost" label={m.cancel()} onClick={cancel}>
        <X aria-hidden="true" />
      </IconButton>
    </form>
  )
}

function AddCustomEnvKeyDialog({ onClose, onSubmit }: { onClose: () => void; onSubmit: (entry: { key: string; value: string }) => void }) {
  const [keyName, setKeyName] = useState('')
  const [keyValue, setKeyValue] = useState('')
  const close = () => {
    setKeyName('')
    setKeyValue('')
    onClose()
  }
  const canSubmit = keyName.trim().length > 0 && keyValue.trim().length > 0
  return (
    <Dialog open onOpenChange={(open) => { if (!open) close() }} title={m.env_keys_add_custom()}>
      <form
        className="flex flex-col gap-1"
        onSubmit={(e) => {
          e.preventDefault()
          const trimmedKey = keyName.trim()
          const trimmedValue = keyValue.trim()
          if (!trimmedKey || !trimmedValue) return
          setKeyName('')
          setKeyValue('')
          onSubmit({ key: trimmedKey, value: trimmedValue })
        }}
      >
        <SettingRow label={m.env_keys_name_label()} hint={m.env_keys_name_hint()} htmlFor="envKeyCustomName" stacked>
          <TextInput
            id="envKeyCustomName"
            autoFocus
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="characters"
            value={keyName}
            onChange={(e) => setKeyName(e.target.value)}
            placeholder={m.env_keys_name_placeholder()}
          />
        </SettingRow>
        <SettingRow label={m.env_keys_value_field_label()} htmlFor="envKeyCustomValue" stacked>
          <TextInput
            id="envKeyCustomValue"
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            autoCapitalize="none"
            value={keyValue}
            onChange={(e) => setKeyValue(e.target.value)}
            placeholder={m.env_keys_value_placeholder_new()}
          />
        </SettingRow>
        <DialogFooter className="mt-3">
          <Button onClick={close}>{m.cancel()}</Button>
          <Button type="submit" variant="primary" disabled={!canSubmit}>{m.save()}</Button>
        </DialogFooter>
      </form>
    </Dialog>
  )
}
