/** Skills panel: list/view through the Agent (sidecar `skills.*`), file writes and config.yaml toggles here (Python `api/routes.py` skills section). */
import { decodeText, makeAnchoredDir, openAnchoredCreateFd, openAnchoredFd, openAnchoredWriteFd, rmtreeAnchored } from '../workspace/fs.js'
import { resolvePathLikePython } from '../workspace/paths.js'
import { closeSync, fstatSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import type { SidecarLike } from '../sidecar/client.js'
import { SidecarError } from '../sidecar/client.js'
import type { SidecarResult } from '@maudecode/talaria-web-contracts'
import { dict, type AgentConfig, type Dict } from '../config/agent-config.js'
import { HttpFailure } from '../sessions/service.js'
import { mkdirUnderHome } from '../profiles/home.js'
import { isDict, str } from '../util.js'
import { requestPromptRefresh } from './memory.js'

const EXCLUDED_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', '.hg', '.svn', 'dist', 'build'])

/** Filter displayed rows while retaining the full install's group and count metadata. */
export function skillListing<T extends { name: string; description: string; category: string | null }>(rows: T[], q = '', category = '') {
  const needle = q.trim().toLowerCase()
  const collator = new Intl.Collator('en', { sensitivity: 'accent' })
  const groups = new Map<string | null, T[]>()
  for (const row of rows) {
    const key = row.category?.trim() || null
    const group = groups.get(key)
    if (group) group.push(row)
    else groups.set(key, [row])
  }
  const ordered = [...groups].sort(([a], [b]) => a === null ? 1 : b === null ? -1 : collator.compare(a, b))
  const skills: T[] = []
  const category_groups = ordered.map(([key, group]) => {
    group.sort((a, b) => collator.compare(a.name.trim(), b.name.trim()))
    for (const row of group) {
      if (category && key !== category && row.category !== category) continue
      if (!needle || [row.name, row.description, row.category ?? ''].some((value) => value.toLowerCase().includes(needle))) skills.push(row)
    }
    return { category: key, names: group.map((row) => row.name) }
  })
  // Preserve the filter option strings consumed by older Web clients.
  const categories = [...new Set(rows.flatMap((row) => row.category ? [row.category] : []))].sort()
  return { skills, total: rows.length, categories, category_groups }
}

export class SkillsService {
  constructor(private readonly deps: { sidecar: () => SidecarLike | null; config: AgentConfig; log: (line: string) => void }) {}

  private sidecar(): SidecarLike {
    const s = this.deps.sidecar()
    if (!s) throw new HttpFailure(503, 'Hermes Agent sidecar is not running; skills are unavailable')
    return s
  }

  /** TAL-1578: profile skill counts are cached in the sidecar; a file write here ends that count at once (toggles go through `config.set`). */
  private async forgetSkillStats(profileHome: string): Promise<void> {
    try { await this.sidecar().call('profiles.skills_stats_invalidate', { profile_home: profileHome }) } catch (error) {
      this.deps.log(`skill count refresh failed; counts catch up within 30 s: ${String(error)}`)
    }
  }

  private async refreshPrompts(profileHome: string): Promise<void> {
    await requestPromptRefresh(this.deps.sidecar(), profileHome, this.deps.log)
  }

  static skillsDir(profileHome: string): string {
    return join(profileHome, 'skills')
  }

  async list(profileHome: string) {
    const result = await this.sidecar().call('skills.list', { profile_home: profileHome })
    return result.skills
  }

  async revisions(profileHome: string, input: { name: string; revision?: string | undefined; compare_to?: string | undefined }): Promise<SidecarResult<'skills.revisions'>> {
    const unavailable: SidecarResult<'skills.revisions'> = { state: 'unavailable', reason: 'backend_unavailable', backend_revision: null, revisions: [], selected: null, comparison: null, replay_available: false }
    const sidecar = this.deps.sidecar()
    if (sidecar?.status !== 'ready') return unavailable
    try { return await sidecar.call('skills.revisions', { profile_home: profileHome, name: input.name, ...(input.revision ? { revision: input.revision } : {}), ...(input.compare_to ? { compare_to: input.compare_to } : {}) }) }
    catch (error) {
      if (error instanceof SidecarError && error.code === -32601) return unavailable
      if (error instanceof SidecarError && error.code === -32602) throw new HttpFailure(400, error.message)
      throw error
    }
  }

  /** Python `/api/skills/usage`: `.usage.json` counters merged with the skill inventory. */
  async usage(profileHome: string): Promise<Dict> {
    const usage: Record<string, Dict> = {}
    try {
      const raw = JSON.parse(readFileSync(join(SkillsService.skillsDir(profileHome), '.usage.json'), 'utf8')) as unknown
      if (isDict(raw)) {
        for (const [k, v] of Object.entries(raw)) {
          if (!isDict(v)) { usage[k] = { use_count: 0, view_count: 0, patch_count: 0 }; continue }
          const n = (x: unknown): number => (x === null || x === undefined ? 0 : Math.trunc(Number(x)) || 0)
          usage[k] = { use_count: n(v.use_count), view_count: n(v.view_count), patch_count: n(v.patch_count) }
          for (const [mk, mv] of Object.entries(v)) if (!(mk in usage[k])) usage[k][mk] = mv
        }
      }
    } catch { /* missing or corrupt → empty */ }
    const names = [...new Set((await this.list(profileHome)).map((s) => s.name))].sort()
    const count = (e: Dict, k: string): number => (typeof e[k] === 'number' ? e[k] : 0)
    const total = Object.values(usage).reduce((acc, e) => acc + count(e, 'use_count') + count(e, 'view_count') + count(e, 'patch_count'), 0)
    const unique = Object.values(usage).filter((e) => count(e, 'use_count') > 0 || count(e, 'view_count') > 0 || count(e, 'patch_count') > 0).length
    return { usage, skill_names: names, total_invocations: total, unique_skills_used: unique }
  }

  async view(profileHome: string, name: string): Promise<Dict> {
    const data = (await this.sidecar().call('skills.view', { profile_home: profileHome, name })) as Dict
    if (data.success === true && !isDict(data.linked_files)) data.linked_files = {}
    return data
  }

  /** `?file=` mode: one linked file inside the skill directory; a binary file carries only its size. */
  async linkedFile(profileHome: string, name: string, file: string): Promise<{ content: string; path: string } | { path: string; size: number; binary: true }> {
    if (/[*?[\]]/.test(name)) throw new HttpFailure(400, 'Invalid skill name')
    // TAL-3253: like the Agent's `skill_view`, a managed `gateway:` guide answers before a local skill of that name,
    // and its refusal stands; only a name the gateway does not manage falls through to the local lookup.
    if (isGatewayGuide(name)) {
      const managed = await this.sidecar().call('skills.view', { profile_home: profileHome, name, file_path: file })
      if (managed.success) return { content: managed.content, path: file }
      if (managed.managed) throw new HttpFailure(404, managed.error)
    }
    const found = await this.find(profileHome, name)
    if (!found.found || !found.skill_dir) throw new HttpFailure(404, 'Skill not found')
    const skillDir = resolvePathLikePython(found.skill_dir)
    const target = resolve(skillDir, file)
    if (target !== skillDir && !target.startsWith(skillDir + sep)) throw new HttpFailure(400, 'Invalid file path')
    // Anchored, symlink-free read: a linked file inside the skill directory never exposes its target.
    let fd: number
    try { fd = openAnchoredFd(skillDir, target, { wantDir: false }) } catch { throw new HttpFailure(404, 'File not found') }
    try {
      if (!fstatSync(fd).isFile()) throw new HttpFailure(404, 'File not found')
      const raw = readFileSync(fd)
      const content = decodeText(raw)
      return content === null ? { path: file, size: raw.length, binary: true } : { content, path: file }
    } finally { closeSync(fd) }
  }

  /** TAL-3323: a skill the Agent revoked can only be deleted, so every other use is refused here. */
  private async find(profileHome: string, name: string, use?: 'delete'): Promise<SidecarResult<'skills.find'>> {
    const found = await this.sidecar().call('skills.find', { profile_home: profileHome, name })
    if (found.revoked && use !== 'delete') throw revokedFailure(name)
    return found
  }

  private async localSkillFile(profileHome: string, name: string, use?: 'delete'): Promise<string | null> {
    const found = await this.find(profileHome, name, use)
    if (!found.found) return null
    if (!found.skill_md || !found.skill_dir) throw new HttpFailure(400, 'This skill is read-only')
    const file = resolve(found.skill_md)
    const local = SkillsService.skillsDir(profileHome)
    const resolvedRoot = resolvePathLikePython(local)
    const root = [resolve(local), resolvedRoot].find((candidate) => file.startsWith(candidate + sep))
    if (!root) throw new HttpFailure(403, 'Only local skills can be edited')
    if (file !== join(resolve(found.skill_dir), 'SKILL.md')) throw new HttpFailure(400, 'This skill is read-only')
    // Normalize the home alias only; keep nested symlinks for the anchored operation to reject.
    return join(resolvedRoot, relative(root, file))
  }

  async save(profileHome: string, nameRaw: string, content: string, categoryRaw: string): Promise<{ ok: true; name: string; path: string }> {
    const name = localSkillName(nameRaw)
    const category = categoryRaw.trim()
    if (category && (category.includes('/') || category.includes('..'))) throw new HttpFailure(400, 'Invalid category')
    const selected = await this.localSkillFile(profileHome, nameRaw.trim())
    mkdirUnderHome(profileHome, SkillsService.skillsDir(profileHome))
    const skillsDir = resolvePathLikePython(SkillsService.skillsDir(profileHome))
    const skillDir = selected ? join(selected, '..') : resolve(category ? join(skillsDir, category, name) : join(skillsDir, name))
    if (!skillDir.startsWith(skillsDir + sep)) throw new HttpFailure(400, 'Invalid skill path')
    const file = join(skillDir, 'SKILL.md')
    // Anchored creation: a symlinked skill or category directory (or SKILL.md) is refused instead of written through.
    let fd: number
    try {
      makeAnchoredDir(skillsDir, skillDir)
      let exists = false
      try { exists = lstatSync(file).isFile() } catch { exists = false }
      fd = exists ? openAnchoredWriteFd(skillsDir, file) : openAnchoredCreateFd(skillsDir, file)
    } catch (error) {
      if (error instanceof HttpFailure) throw error
      throw new HttpFailure(400, 'Cannot save to a symlinked skill file')
    }
    try { writeFileSync(fd, content, 'utf8') } finally { closeSync(fd) }
    await this.forgetSkillStats(profileHome)
    await this.refreshPrompts(profileHome)
    return { ok: true, name, path: file }
  }

  async delete(profileHome: string, nameRaw: string): Promise<{ ok: true; name: string }> {
    localSkillName(nameRaw)
    const skillsDir = resolvePathLikePython(SkillsService.skillsDir(profileHome))
    const match = await this.localSkillFile(profileHome, nameRaw.trim(), 'delete')
    if (!match) throw new HttpFailure(404, 'Skill not found')
    // Delete through the anchored walk from the skills root so a symlinked root or category cannot redirect the removal.
    try { rmtreeAnchored(skillsDir, join(match, '..')) } catch { throw new HttpFailure(404, 'Skill not found') }
    await this.forgetSkillStats(profileHome)
    await this.refreshPrompts(profileHome)
    return { ok: true, name: nameRaw }
  }

  async toggle(profileHome: string, name: string, enabled: boolean): Promise<{ ok: true; name: string; enabled: boolean }> {
    if (isGatewayGuide(name)) throw new HttpFailure(400, `'${name}' is a guide from your connected apps; it cannot be turned off here`)
    const found = await this.find(profileHome, name)
    if (!found.found) throw new HttpFailure(404, `Skill '${name}' not found`)
    name = found.load_name ?? name
    const toggle = (raw: unknown): string[] => {
      let names = normalizeNames(raw)
      // Expand an older group-wide disable before enabling only the selected copy.
      if (enabled && found.declared_name !== name && found.declared_name && names.includes(found.declared_name)) {
        if (!found.sibling_load_names) throw new HttpFailure(409, 'Skill catalog changed; reload skills before enabling this copy')
        names = [...new Set([...names.filter((n) => n !== found.declared_name), ...found.sibling_load_names])]
      }
      return toggleName(names, name, enabled)
    }
    // Python `_active_profile_config_path`: skill toggles follow the profile's own config.yaml, never HERMES_CONFIG_PATH —
    // the sidecar reads the disabled set from the same file.
    await this.deps.config.update(profileHome, (c) => {
      const skills = dict(c.skills)
      skills.disabled = toggle(skills.disabled)
      const platform = skills.platform_disabled
      if (isDict(platform) && 'webui' in platform) platform.webui = toggle(platform.webui)
      c.skills = skills
    }, { profileFile: true })
    await this.refreshPrompts(profileHome)
    return { ok: true, name, enabled }
  }

  /** The Agent keeps the lock in `.usage.json` and enforces it on its own writes; this service's writes stay allowed. */
  async setLocked(profileHome: string, name: string, locked: boolean): Promise<{ ok: true; name: string; locked: boolean }> {
    let status: SidecarResult<'skills.set_locked'>['status']
    try { ({ status } = await this.sidecar().call('skills.set_locked', { profile_home: profileHome, name, locked })) }
    catch (error) {
      if (error instanceof SidecarError && error.code === -32602) throw new HttpFailure(400, error.message)
      throw error
    }
    switch (status) {
      case 'ok': return { ok: true, name, locked }
      case 'not_found': throw new HttpFailure(404, `Skill '${name}' not found`)
      case 'revoked': throw revokedFailure(name)
      case 'unreadable': throw new HttpFailure(409, 'skills/.usage.json could not be read; repair it before changing a lock')
      case 'failed': throw new HttpFailure(409, 'skills/.usage.json could not be written')
    }
  }
}

/** The connector gateway's managed guides (`gateway:<slug>`, `source: 'gateway'` on a skills row). */
function isGatewayGuide(name: string): boolean {
  return name.startsWith('gateway:')
}

function revokedFailure(name: string): HttpFailure {
  return new HttpFailure(409, `Skill '${name}' is revoked; it can only be deleted`)
}

function localSkillName(raw: string): string {
  const name = raw.includes('/') ? raw.trim() : raw.trim().toLowerCase().replaceAll(' ', '-')
  if (name.includes('..') || name.includes('\\') || name.split('/').some((part) => !part || part === '.')) throw new HttpFailure(400, 'Invalid skill name')
  return name
}

function normalizeNames(raw: unknown): string[] {
  const list: unknown[] = raw === null || raw === undefined ? [] : typeof raw === 'string' ? raw.split(/[,\n]/) : Array.isArray(raw) ? raw : []
  return [...new Set(list.map((v) => str(v).trim()).filter(Boolean))]
}

export function toggleName(raw: unknown, name: string, enabled: boolean): string[] {
  const names = normalizeNames(raw)
  if (enabled) return names.filter((n) => n !== name)
  if (!names.includes(name)) names.push(name)
  return names
}

/** Every `SKILL.md` under the skills root, skipping vendored trees (Python `_iter_skill_md_pruned`). */
export async function walkSkillFiles(root: string, observer: { beforeRead?: (dir: string) => Promise<void>; onReadError?: () => void } = {}): Promise<string[]> {
  const out: string[] = []
  const walk = async (dir: string): Promise<void> => {
    await observer.beforeRead?.(dir)
    let entries: import('node:fs').Dirent[]
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { observer.onReadError?.(); return }
    if (entries.some((e) => e.isFile() && e.name === 'SKILL.md')) out.push(join(dir, 'SKILL.md'))
    for (const e of entries) if (e.isDirectory() && !EXCLUDED_DIRS.has(e.name)) await walk(join(dir, e.name))
  }
  await walk(root)
  return out
}
