import { randomBytes } from 'node:crypto'
import { InvalidDocument, RevisionConflict, type DocumentBackend, type StoredDocument } from './backend.js'

const documentOperations = new WeakMap<object, Map<string, Promise<void>>>()

/** Run one operation at a time per document (or other keyed item of `backend`), so a read-then-write sequence never overlaps another in this process. */
export function withDocumentQueue<T>(backend: object, namespace: string, key: string, operation: () => Promise<T>): Promise<T> {
  let operations = documentOperations.get(backend)
  if (!operations) { operations = new Map(); documentOperations.set(backend, operations) }
  const id = JSON.stringify([namespace, key])
  const result = (operations.get(id) ?? Promise.resolve()).then(operation)
  const settled = result.then(() => { /* release for the next edit */ }, () => { /* a failed edit does not poison the queue */ })
  operations.set(id, settled)
  void settled.then(() => { if (operations.get(id) === settled) operations.delete(id) })
  return result
}

/** Shared read/modify/write transaction; retry the edit once against the winning revision. */
export function updateDocument<T>(backend: DocumentBackend, namespace: string, key: string, edit: (value: unknown) => { value: unknown; result: T; skip?: boolean } | Promise<{ value: unknown; result: T; skip?: boolean }>, opts: { replaceInvalid?: boolean } = {}): Promise<T> {
  return withDocumentQueue(backend, namespace, key, async () => {
    for (let attempt = 0; ; attempt += 1) {
      const current = await readDocument(backend, namespace, key, opts)
      const before = current && JSON.stringify(current.value)
      const next = await edit(current?.value)
      if (next.skip || (current && before === JSON.stringify(next.value))) return next.result
      try {
        await backend.put(namespace, key, next.value, current?.revision ?? null)
        return next.result
      } catch (error) { if (!(error instanceof RevisionConflict) || attempt >= 1) throw error }
    }
  })
}

export async function readDocument(backend: DocumentBackend, namespace: string, key: string, opts: { replaceInvalid?: boolean; maxBytes?: number } = {}): Promise<StoredDocument | null> {
  try { return await (opts.maxBytes === undefined ? backend.get(namespace, key) : backend.get(namespace, key, { maxBytes: opts.maxBytes })) } catch (error) {
    if (opts.replaceInvalid && error instanceof InvalidDocument && error.reason === 'invalid') return { value: null, revision: error.revision }
    throw error
  }
}

/** The per-session documents of one namespace (decision reviews, proposals, show blocks). */
export interface SessionDocumentStore<T extends { session_id: string }> {
  /** Every stored key, valid or not. */
  keys(): Promise<string[]>
  /** The document, or null when `id` is malformed, missing or unreadable. */
  load(id: string): Promise<T | null>
  /** Stores the document `make` builds under a fresh, unused id. */
  create(make: (id: string) => T): Promise<T>
  /** `edit` changes a copy of the document under its queue and throws to write nothing; `missing` is thrown when it is gone. */
  update<R>(id: string, edit: (doc: T) => R, missing: () => Error): Promise<{ doc: T; result: R }>
  /** Deletes every document of session `sid`; answers their ids. */
  deleteForSession(sid: string): Promise<string[]>
}

/** `namespace` in `backend`, with ids of `prefix` and `bytes` random bytes in hex that `validId` accepts. */
export function sessionDocumentStore<T extends { session_id: string }>(backend: DocumentBackend, { namespace, prefix, bytes, validId }: { namespace: string; prefix: string; bytes: number; validId: (id: string) => boolean }): SessionDocumentStore<T> {
  const load = async (id: string): Promise<T | null> => {
    if (!validId(id)) return null
    try { return ((await backend.get(namespace, id))?.value as T | undefined) ?? null } catch { return null }
  }
  return {
    keys: async () => (await backend.list(namespace)).map(({ key }) => key),
    load,
    async create(make) {
      const newId = (): string => `${prefix}${randomBytes(bytes).toString('hex')}`
      let id = newId()
      while (await backend.get(namespace, id)) id = newId()
      const doc = make(id)
      await backend.put(namespace, id, doc, null)
      return doc
    },
    update: (id, edit, missing) => updateDocument(backend, namespace, id, (raw) => {
      const doc = structuredClone(raw) as T | null
      if (!doc) throw missing()
      const result = edit(doc)
      return { value: doc, result: { doc, result } }
    }),
    async deleteForSession(sid) {
      const deleted: string[] = []
      for (const { key } of await backend.list(namespace)) {
        if ((await load(key))?.session_id !== sid) continue
        await backend.delete(namespace, key)
        deleted.push(key)
      }
      return deleted
    },
  }
}
