/**
 * Keeps the default profile's `.env` edits in step with the running process and
 * the Agent sidecar. `loadStartupEnv` copied that file into the process
 * environment (and the sidecar inherited it), so a key written or removed
 * through the UI must reach both — first the sidecar (which has to confirm),
 * then, once the file is written, the process. Values supplied explicitly by
 * the process environment are never touched.
 */
import { statSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { credentialEnvName, homeDotenvKeys, homeEnvKeyAllowed, parseDotenv, setHomeDotenvKeys } from '../cli/dotenv.js'
import { migrateLegacyWebEnv, truthy } from '../config.js'
import { writeProfileEnv, type WriteProfileEnvResult } from './env-file.js'
import type { SidecarLike } from '../sidecar/client.js'
import { str } from '../util.js'
import { readFileUpToAsync } from '../workspace/fs.js'
import { resolvePathLikePythonAsync } from '../workspace/paths.js'

export class RuntimeCredentialError extends Error {}

export interface RuntimeCredentialEdit { commit: () => void; rollback: () => Promise<void> }
const NO_EDIT: RuntimeCredentialEdit = { commit: () => undefined, rollback: () => Promise.resolve() }

export interface RuntimeEnvDeps { env: Record<string, string | undefined>; sidecar: () => SidecarLike | null; log: (line: string) => void }

/**
 * Prepare a root-profile credential edit: the sidecar applies it now (throws `RuntimeCredentialError` when it does not
 * confirm); `commit` records it in the process environment after the file write; `rollback` restores the sidecar's
 * previous value if the write fails, recycling the child when even that cannot be confirmed.
 */
/** A root-profile credential the process environment supplied explicitly: it keeps precedence over the file, as at startup. */
export function credentialShadowed(env: Record<string, string | undefined>, rootProfile: boolean, envVar: string): boolean {
  return rootProfile && !homeDotenvKeys(env).has(envVar) && env[envVar] !== undefined
}

export async function prepareRuntimeCredentialEdit(
  deps: RuntimeEnvDeps,
  rootProfile: boolean,
  envVar: string,
  apiKey: string | null,
  previousDotenvValue?: string,
): Promise<RuntimeCredentialEdit> {
  if (!rootProfile) return NO_EDIT
  const { env } = deps
  if (credentialShadowed(env, rootProfile, envVar)) return NO_EDIT
  const processAllowed = homeEnvKeyAllowed(envVar)
  const previous = processAllowed ? env[envVar] : previousDotenvValue
  const sidecar = deps.sidecar()
  if (sidecar) {
    try {
      await sidecar.call('runtime.env', apiKey ? { set: { [envVar]: apiKey } } : { unset: [envVar] })
    } catch (error) {
      throw new RuntimeCredentialError(`The Agent sidecar did not apply the credential change (${str((error as Error).message)}); retry in a moment`)
    }
  }
  return {
    commit: () => {
      if (!processAllowed) return
      // Merge into the ownership set as it is now: an overlapping edit of another key may have committed meanwhile.
      const current = homeDotenvKeys(env)
      if (apiKey) { env[envVar] = apiKey; current.add(envVar) } else { Reflect.deleteProperty(env, envVar); current.delete(envVar) }
      setHomeDotenvKeys(env, current)
    },
    rollback: async () => {
      if (!sidecar) return
      try {
        await sidecar.call('runtime.env', previous === undefined ? { unset: [envVar] } : { set: { [envVar]: previous } })
      } catch (error) {
        // The live child holds an unpersisted credential it can no longer be talked out of: recycle it so the
        // replacement starts from the unchanged server environment instead of serving with the divergent one.
        sidecar.recycle(`sidecar environment for ${envVar} could not be restored after a failed .env write (${str((error as Error).message)})`)
      }
    },
  }
}

// Overlapping edits must not interleave: the sidecar may reply out of apply order, and every caller rewrites the
// same `.env`. One process-wide chain keeps sidecar apply → file write → process commit a single transaction.
// ponytail: global chain; per-credential locks only if credential edits ever contend for throughput.
let credentialEdits: Promise<unknown> = Promise.resolve()

function serializeCredentialEdit<T>(edit: () => Promise<T>): Promise<T> {
  const run = credentialEdits.then(edit)
  credentialEdits = run.catch(() => undefined)
  return run
}

export async function readDotenvFile(home: string): Promise<Record<string, string>> {
  const root = await resolvePathLikePythonAsync(home)
  const info = await lstat(join(root, '.env')).catch((error: unknown) => {
    if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return null
  })
  if (!info || !info.isFile()) return {}
  return parseDotenv((await readFileUpToAsync(root, '.env', 1024 ** 2)).toString('utf8'))
}

/**
 * Apply a replaced root .env to both runtimes using the same ownership and serialization as individual edits. `only`
 * limits the keys it touches.
 */
export function reconcileRuntimeCredentials(deps: RuntimeEnvDeps, home: string, only: (key: string) => boolean = () => true): Promise<void> {
  return serializeCredentialEdit(async () => {
    const { env } = deps
    // A symlinked or other non-regular `.env` is one `readDotenvFile` refuses, not an empty one: startup loaded it, so
    // its credentials stay as they are rather than being unset.
    const info = await lstat(join(await resolvePathLikePythonAsync(home), '.env')).catch(() => null)
    if (info && !info.isFile()) return
    const values = await readDotenvFile(home)
    migrateLegacyWebEnv(values)
    const owned = homeDotenvKeys(env)
    const set: Record<string, string> = {}
    const unset: string[] = []
    for (const key of owned) if (only(key) && !Object.hasOwn(values, key)) unset.push(key)
    for (const [key, value] of Object.entries(values)) {
      if (!only(key) || (!owned.has(key) && !homeEnvKeyAllowed(key)) || credentialShadowed(env, true, key)) continue
      if (value.includes('\0')) throw new RuntimeCredentialError('The restored .env contains an invalid value.')
      if (env[key] !== value) set[key] = value
    }
    if (!unset.length && !Object.keys(set).length) return
    const sidecar = deps.sidecar()
    try {
      if (!(await sidecar?.call('runtime.env', { set, unset }))?.ok) throw new Error('unconfirmed')
    } catch {
      throw new RuntimeCredentialError('The Agent sidecar has not applied the restored credentials.')
    }
    for (const key of unset) { Reflect.deleteProperty(env, key); owned.delete(key) }
    for (const [key, value] of Object.entries(set)) { env[key] = value; owned.add(key) }
    setHomeDotenvKeys(env, owned)
  })
}

/**
 * TAL-3045: credentials the root `.env` gained, changed or lost outside Web (`hermes config unset`, an editor) reach the
 * process and the sidecar before the next credential read. The file's identity gates the reconcile, which the credential
 * chain serializes; one that failed, or found no sidecar to apply it, runs again on the next call. `TALARIA_WEB_NO_DOTENV`
 * never loaded the file, so there is nothing to follow.
 */
export function rootDotenvSync(deps: RuntimeEnvDeps, home: string): () => Promise<void> {
  let synced: string | undefined
  return async () => {
    if (truthy(deps.env.TALARIA_WEB_NO_DOTENV) || !deps.sidecar()) return
    let seen = 'missing'
    try { const st = statSync(join(home, '.env'), { bigint: true }); seen = `${String(st.mtimeNs)}:${String(st.ctimeNs)}:${String(st.size)}:${String(st.ino)}` } catch { /* missing */ }
    if (seen === synced) return
    try {
      await reconcileRuntimeCredentials(deps, home, credentialEnvName)
      synced = seen
    } catch (error) {
      deps.log(`[webui] could not apply the changed ${join(home, '.env')}: ${str((error as Error).message)}`)
    }
  }
}

/**
 * Write one credential to `<profileHome>/.env`; a root-profile edit keeps the sidecar and process in step. `precondition`
 * runs inside the serialized edit, before anything changes, and may throw to refuse it.
 */
export function writeRuntimeCredential(
  deps: RuntimeEnvDeps,
  rootProfile: boolean,
  profileHome: string,
  envVar: string,
  apiKey: string | null,
  precondition?: () => void,
  opts: { lifecycle?: boolean } = {},
): Promise<WriteProfileEnvResult> {
  return serializeCredentialEdit(async () => {
    precondition?.()
    let previousDotenvValue: string | undefined
    if (rootProfile && !homeEnvKeyAllowed(envVar) && !credentialShadowed(deps.env, rootProfile, envVar)) {
      const values = await readDotenvFile(profileHome)
      previousDotenvValue = Object.hasOwn(values, envVar) ? values[envVar] : undefined
    }
    const edit = await prepareRuntimeCredentialEdit(deps, rootProfile, envVar, apiKey, previousDotenvValue)
    try {
      const result = await writeProfileEnv(deps.sidecar(), profileHome, { [envVar]: apiKey }, { lifecycle: opts.lifecycle ?? true })
      edit.commit()
      return result
    } catch (error) {
      await edit.rollback()
      throw error
    }
  })
}
