import type { MemoryCompactionPreview } from '@maudecode/talaria-web-contracts'
import { TabStrip } from '../../ui/TabStrip'
import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { m } from '../../paraglide/messages.js'
import * as api from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import { HubPage } from '../../shell/AppShell'
import { Button } from '../../ui/Button'
import { EmptyState, ErrorState, LoadingState, formatDate } from '../../ui/States'
import { Row, RowList, SectionHeader } from '../../ui/List'
import { RowContextMenu } from '../../ui/Menu'
import { copyWithToast } from '../../lib/clipboard'
import { Markdown } from '../chat/render/Markdown'
import { showToast } from '../toast/toast'
import { showErrorToast } from '../toast/errorToast'
import { isApiError, isDefiniteRefusal } from '../../schemas/common'
import { useResourceEffects, useResourceMutation, withEffect } from '../sessions/useResourceMutation'
import { getStreamContext, useStreamContext } from '../../stream/connection'
import { PendingWritesPanel, TextDiffReview } from '../pending-writes/PendingWritesPanel'
import { isProfileChanged, useReloadActiveProfile } from '../../app/queries'

type Section = 'memory' | 'user' | 'soul' | 'project_context'
type Writable = Exclude<Section, 'project_context'>
/** An edit and the file revision and profile it started from, which the save sends back (TAL-784, TAL-2717). */
interface Draft { text: string; revision: string; profile: string }
type MemoryData = Awaited<ReturnType<typeof api.fetchMemory>>
const matchesSavedDraft = (data: MemoryData | null | undefined, section: Writable, draft: Draft): data is MemoryData =>
  data?.profile === draft.profile && data[section] === draft.text
const without = <T,>(record: Record<string, T>, key: string): Record<string, T> => Object.fromEntries(Object.entries(record).filter(([k]) => k !== key))
const SECTIONS: { id: Section; label: () => string; writable: boolean }[] = [
  { id: 'memory', label: () => m.memory_section_memory(), writable: true },
  { id: 'user', label: () => m.memory_section_user(), writable: true },
  { id: 'soul', label: () => m.memory_section_soul(), writable: true },
  { id: 'project_context', label: () => m.memory_section_project(), writable: false },
]

export function MemoryPage() {
  const qc = useQueryClient()
  const reloadProfile = useReloadActiveProfile()
  // TAL-2717: a save refused because another tab switched profile. The reload onto that profile remounts this page, so it
  // waits until Reload or Cancel discards the text.
  const [profileMoved, setProfileMoved] = useState(false)
  const memory = useQuery({ queryKey: keys.memory, queryFn: () => api.fetchMemory(), staleTime: 15_000 })
  const [section, setSection] = useState<Section>('memory')
  // An open editor per tab; a tab without one shows the file rendered (device-local, kept across tab switches).
  const [draft, setDraft] = useState<Record<string, Draft>>({})
  // The draft shown in the read view before the server confirms it, with its base for any editor reopened meanwhile.
  const [saving, setSaving] = useState<Record<string, Draft>>({})
  // The server's message for a save it refused because the file changed since the edit started.
  const [conflict, setConflict] = useState<Record<string, string>>({})
  const context = useStreamContext()
  const [review, setReview] = useState<{ context: object; preview: MemoryCompactionPreview } | null>(null)
  const preview = review?.context === context ? review.preview : null
  const [failure, setFailure] = useState<{ context: object; message: string } | null>(null)
  const compactionError = failure?.context === context ? failure.message : ''
  const setCompactionError = (message: string) => setFailure({ context: getStreamContext(), message })
  const reviewRef = useRef<HTMLElement>(null)
  const effects = useResourceEffects()
  const generate = useMutation({
    mutationFn: async ({ context: owner, ...body }: { section: 'memory' | 'user'; revision: string; context: object }) => ({ context: owner, preview: await api.previewMemoryCompaction(body) }),
    onSuccess: (result) => { if (result.context === getStreamContext()) { setReview(result); setCompactionError('') } },
    onError: (error, vars) => { if (vars.context === getStreamContext()) setCompactionError(error instanceof Error ? error.message : m.error_generic()) },
  })
  const reviewHidden = !!effects['memory-compaction']?.remove
  useEffect(() => { if (preview && !reviewHidden) reviewRef.current?.scrollIntoView?.({ block: 'start' }) }, [preview, reviewHidden])
  const apply = useResourceMutation({
    resource: () => 'memory-compaction', queryKey: keys.memory, exclusive: true,
    // The server's entries describe the text it replaces; the proposed text shows as written until the server's read arrives.
    effect: (p: MemoryCompactionPreview) => ({ fields: { [p.section]: p.proposed, [`${p.section}_entries`]: undefined }, remove: true }),
    mutationFn: async (p) => {
      try { return await api.applyMemoryCompaction(p.receipt) } catch (error) {
        if (!isDefiniteRefusal(error)) {
          // Read the authoritative outcome; never replay a write after a missing acknowledgment.
          const current = await api.fetchMemory()
          if (current[`${p.section}_revision`] === p.proposed_revision) return { ok: true as const, section: p.section, revision: p.proposed_revision }
        }
        throw error
      }
    },
    onSuccess: () => { setReview(null); setCompactionError(''); showToast(m.memory_saved()) },
    onError: (error) => { setCompactionError(error instanceof Error ? error.message : m.error_generic()) },
  })
  const write = useMutation({
    // Save closes the editor and shows the saved text at once; a refetch then brings the revision the next edit starts from.
    mutationFn: async ({ target, draft: d }: { target: Writable; draft: Draft }) => {
      try { await api.writeMemory({ section: target, content: d.text, revision: d.revision, profile: d.profile }) } catch (error) {
        if (isDefiniteRefusal(error)) throw error
        // Read the authoritative outcome; never replay a write after a missing acknowledgment.
        const current = await api.fetchMemory().catch(() => null)
        if (!matchesSavedDraft(current, target, d)) throw error
      }
      return qc.refetchQueries({ queryKey: keys.memory }, { throwOnError: true }).then(() => true, () => false)
    },
    onSuccess: (refetched, { target, draft: saved }) => {
      showToast(m.memory_saved())
      const revisionKey = `${target}_revision` as const
      if (refetched) {
        const confirmed = qc.getQueryData<MemoryData>(keys.memory)
        // A concurrent write or profile switch can give the refresh a revision for a different base.
        if (matchesSavedDraft(confirmed, target, saved)) {
          const revision = confirmed[revisionKey]
          setDraft((d) => {
            const now = d[target]
            return now?.profile === saved.profile && now.revision === saved.revision ? { ...d, [target]: { ...now, revision } } : d
          })
        }
      } else {
        // Keep the optimistic text with its old base unless the cache has already moved on.
        qc.setQueryData<MemoryData>(keys.memory, (old) => old?.profile === saved.profile && old[revisionKey] === saved.revision
          ? { ...old, [target]: saved.text, [`${target}_entries`]: undefined }
          : old)
      }
    },
    // A refused save rolls the read view back and reopens the editor with the user's text. Another tab's profile switch
    // reads like a conflict.
    onError: (e, vars) => {
      setDraft((d) => d[vars.target] ? d : { ...d, [vars.target]: vars.draft })
      if (isApiError(e) && (e.code === 'memory_conflict' || isProfileChanged(e))) setConflict((c) => ({ ...c, [vars.target]: e.message }))
      else showErrorToast(e)
      if (isProfileChanged(e)) setProfileMoved(true)
    },
    onSettled: (_result, _error, vars) => setSaving((s) => without(s, vars.target)),
  })
  const save = (target: Writable) => {
    const d = draft[target]
    if (!d) return
    setSaving((s) => ({ ...s, [target]: d }))
    setDraft((all) => without(all, target))
    write.mutate({ target, draft: d })
  }
  const reload = (target: Section) => { setDraft((d) => without(d, target)); setConflict((c) => without(c, target)); if (profileMoved) reloadProfile(); else void memory.refetch() }
  const data = memory.data ? withEffect(memory.data, { fields: effects['memory-compaction']?.fields ?? {} }) : undefined
  const current = SECTIONS.find((s) => s.id === section) ?? SECTIONS[0]
  const serverText = data ? (section === 'project_context' ? data.project_context ?? '' : data[section]) : ''
  const shown = saving[section]?.text ?? serverText
  const editing = draft[section] !== undefined
  const text = draft[section]?.text ?? shown
  const path = data ? (section === 'memory' ? data.memory_path : section === 'user' ? data.user_path : section === 'soul' ? data.soul_path : data.project_context_path) : ''
  // A disabled store's name is `''`; the section label stands in.
  const name = data?.[`${section}_name`] || current?.label()
  // TAL-2126: MEMORY.md and USER.md read as the server's entries. A save or compaction shown before the server's read, the
  // other files, and a file past the server's entry cap read as written.
  const entries = (section === 'memory' || section === 'user') && saving[section] === undefined ? data?.[`${section}_entries`] : undefined
  const disabled = (section === 'memory' && !data?.memory_enabled) || (section === 'user' && !data?.user_enabled)
  const mtime = data ? (section === 'memory' ? data.memory_mtime : section === 'user' ? data.user_mtime : section === 'soul' ? data.soul_mtime : data.project_context_mtime) : null
  return (
    <HubPage
      title={m.tab_memory()}
      toolbar={
        <TabStrip label={m.tab_memory()} tabs={SECTIONS} value={section} onChange={setSection} />
      }
    >
      <PendingWritesPanel kind="memory" />
      {compactionError && <div role="alert" className="mb-3 text-xs text-error">{compactionError}</div>}
      {preview && !effects['memory-compaction']?.remove && (
        <section ref={reviewRef} aria-label={m.memory_compaction_preview()} className="mb-6 flex scroll-mt-40 flex-col gap-3">
          <TextDiffReview summary={m.memory_compaction_preview()} target={preview.model} diff={preview.diff} open actions={<>
            <Button variant="primary" disabled={draft[preview.section] !== undefined || write.isPending} onClick={() => { setCompactionError(''); apply.mutate(preview) }}>{m.memory_compaction_apply()}</Button>
            <Button variant="ghost" onClick={() => { setReview(null); setCompactionError('') }}>{m.cancel()}</Button>
          </>}>
            <div className="grid gap-3 md:grid-cols-2">
              <label className="min-w-0 text-xs text-muted">{m.memory_compaction_source()}<textarea readOnly value={preview.source} rows={7} className="mt-1 w-full rounded-md border border-border-subtle bg-code-bg p-3 font-mono text-xs text-pre-text" /></label>
              <label className="min-w-0 text-xs text-muted">{m.memory_compaction_proposed()}<textarea readOnly value={preview.proposed} rows={7} className="mt-1 w-full rounded-md border border-border-subtle bg-code-bg p-3 font-mono text-xs text-pre-text" /></label>
            </div>
          </TextDiffReview>
        </section>
      )}
      {memory.isPending && <LoadingState />}
      {memory.isError && <ErrorState error={memory.error} onRetry={() => { void memory.refetch() }} />}
      {data && (
        <div className="flex flex-col gap-3" id="memoryPanel">
          <RowContextMenu label={name ?? ''} actions={path ? [{ label: m.copy_file_path(), run: () => copyWithToast(path) }] : []} trigger={
            <div data-memory-header="">
              <SectionHeader
                detail={mtime ? `${m.logs_updated()} ${formatDate(mtime)}` : undefined}
                action={current?.writable && !disabled && !editing ? <Button variant="ghost" disabled={!!effects['memory-compaction']} onClick={() => setDraft((d) => ({ ...d, [section]: saving[section] ?? { text: shown, revision: section === 'project_context' ? '' : data[`${section}_revision`], profile: data.profile } }))}>{m.edit()}</Button> : undefined}
              ><span title={path || undefined}>{name}</span></SectionHeader>
            </div>
          } />
          {disabled && <EmptyState>{m.memory_disabled_hint()}</EmptyState>}
          {editing ? (
            <textarea
              value={text}
              readOnly={disabled || !!effects['memory-compaction']}
              onChange={(e) => { const value = e.target.value; setDraft((d) => ({ ...d, [section]: { text: value, revision: d[section]?.revision ?? (section === 'project_context' ? '' : data[`${section}_revision`]), profile: d[section]?.profile ?? data.profile } })) }}
              rows={22}
              spellCheck={false}
              aria-label={current?.label()}
              className="w-full rounded-md border border-border bg-code-bg p-3 font-mono text-[12.5px] text-pre-text"
            />
          ) : shown.trim() ? (
            <div data-memory-view={section}>
              {entries?.length ? (
                <RowList>{entries.map((entry, i) => <Row key={i} data-memory-entry="" className="border-border-subtle"><Markdown text={entry} /></Row>)}</RowList>
              ) : <Markdown text={shown} />}
            </div>
          ) : !disabled && <EmptyState>{m.context_file_empty()}</EmptyState>}
          {conflict[section] && (
            <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-error">
              <span>{conflict[section]}</span>
              <Button variant="link" className="text-xs" onClick={() => reload(section)}>{m.reload()}</Button>
            </div>
          )}
          {current?.writable && (editing || section === 'memory' || section === 'user') && (
            <div className="flex flex-wrap gap-2">
              {(section === 'memory' || section === 'user') && <Button disabled={generate.isPending || draft[section] !== undefined || !!effects['memory-compaction'] || disabled} onClick={() => { setCompactionError(''); generate.mutate({ context, section, revision: data[`${section}_revision`] }) }}>{generate.isPending ? m.memory_compaction_generating() : m.memory_compaction_action()}</Button>}
              {editing && section !== 'project_context' && <>
                <Button variant="primary" disabled={disabled || conflict[section] !== undefined || write.isPending} onClick={() => save(section)}>{m.save()}</Button>
                <Button variant="ghost" onClick={() => { setDraft((d) => without(d, section)); setConflict((c) => without(c, section)); if (profileMoved) reloadProfile() }}>{m.cancel()}</Button>
              </>}
            </div>
          )}
        </div>
      )}
    </HubPage>
  )
}
