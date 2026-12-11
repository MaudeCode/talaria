/**
 * TAL-3105: profile homes the Agent retired. Deleting or renaming a profile records `<base>/profiles/.deleted/<name>`;
 * recreating the missing home leaves the profile half deleted, so `hermes profile create <name>` refuses it afterwards.
 * Mirrors the Agent TUI's `ui-tui/src/lib/profileHome.ts` (Hermes Agent v1.0.1). Older Agents write no record, so the
 * check is a negative stat there.
 */
import { lstatSync, mkdirSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

export class ProfileError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

const lexists = (path: string): boolean => {
  try { lstatSync(path); return true } catch { return false }
}

/** The name of a missing named home `<base>/profiles/<name>` whose delete or rename left `profiles/.deleted/<name>`, else null. */
export function retiredProfileName(home: string): string | null {
  const path = resolve(home)
  const parent = dirname(path)
  const name = basename(path)
  if (basename(parent) !== 'profiles' || !name || name.startsWith('.') || lexists(path)) return null
  return lexists(join(parent, '.deleted', name)) ? name : null
}

/** `mkdirSync(dir, { recursive: true })` for a directory in `home`, refused (404) while `home` is retired. */
export function mkdirUnderHome(home: string, dir: string): void {
  const name = retiredProfileName(home)
  if (name !== null) throw new ProfileError(`Profile '${name}' was deleted or renamed.`, 404)
  mkdirSync(dir, { recursive: true })
}
