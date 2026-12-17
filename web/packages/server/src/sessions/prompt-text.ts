/**
 * The decorations the server adds to a user prompt before the Agent sees it: the workspace prefix and the attached-files
 * line. A leaf module, so the state.db reader and its worker can normalise prompts without loading the session model.
 */
import { str } from '../util.js'

export function escapeWorkspacePrefixPath(path: string): string {
  return path.replace(/\\/g, '\\\\').replace(/]/g, '\\]')
}

// Paths are escaped like the workspace prefix (`\\` and `\]`), so a `]` in a path stays inside the line.
const ATTACHED_FILES_RE = /\n\n\[Attached files: ((?:\\.|[^\]\\])+)\]$/
export function stripAttachedFilesMarker(text: string): string {
  return text.replace(ATTACHED_FILES_RE, '').trim()
}

// The Agent's image notes (`split_image_notes` in its `agent/image_routing.py`): text-mode descriptions before the typed
// text, one per photo, each naming its file as `image_url: <path>]`; or the native form's trailing hints, one
// `[Image attached at: <absolute path>]` line per photo, here followed by the `[screenshot]` lines its store saves.
const IMAGE_NOTE_HEADS = ['[The user sent an image', '[The user attached an image']
const IMAGE_URL_KEY = 'image_url: '
const IMAGE_HINT_RE = /^\[Image attached(?: at)?: ((?:\/|[A-Za-z]:[\\/])[^\n]*)\]$/
const DEFAULT_IMAGE_CAPTIONS = new Set(['What do you see in this image?', "What's in this attachment?"])

/**
 * TAL-2682: a stored user prompt without the image notes the Agent saved for its photos, and the paths they name. A
 * native caption that is only the Agent's default is no text. Text without notes comes back unchanged with no paths.
 * Notes are lifted before any footer is cut, as the Agent saves its footer ahead of the native hints.
 */
export function splitImageNotes(text: string): { text: string; paths: string[] } {
  const paths: string[] = []
  let at = 0
  for (let note = imageNoteAt(text, at); note; note = imageNoteAt(text, at)) {
    paths.push(note.path)
    at = note.end
  }
  if (paths.length) return { text: text.slice(at), paths }
  const gap = text.lastIndexOf('\n\n')
  if (gap < 0) return { text, paths }
  const lines = text.slice(gap + 2).trim().split('\n')
  const hints = lines.findIndex((line) => !IMAGE_HINT_RE.test(line))
  const count = hints < 0 ? lines.length : hints
  if (!count || lines.slice(count).some((line) => line !== '[screenshot]')) return { text, paths }
  const caption = text.slice(0, gap)
  return { text: DEFAULT_IMAGE_CAPTIONS.has(caption.trim()) ? '' : caption, paths: lines.slice(0, count).map((line) => IMAGE_HINT_RE.exec(line)![1]!) }
}

/**
 * The text-mode note starting at `start`: its path and where the text after it begins. The note ends on the first line
 * holding `image_url: <path>]` (or `<path> ~]`) that is followed by a blank line or the end. A scan, not a regex: a lazy
 * pattern backtracks over every `image_url: ` on a line that never closes, which a crafted prompt makes quadratic.
 */
function imageNoteAt(text: string, start: number): { path: string; end: number } | null {
  const head = IMAGE_NOTE_HEADS.find((h) => text.startsWith(h, start))
  if (!head) return null
  for (let from = start + head.length; ;) {
    const key = text.indexOf(IMAGE_URL_KEY, from)
    if (key < 0) return null
    const newline = text.indexOf('\n', key)
    const lineEnd = newline < 0 ? text.length : newline
    const body = text.slice(key + IMAGE_URL_KEY.length, lineEnd - 1)
    if (body && text[lineEnd - 1] === ']' && (newline < 0 || text.startsWith('\n\n', newline))) {
      const path = body.length > 2 && body.endsWith(' ~') ? body.slice(0, -2) : body
      return { path: path.trim(), end: newline < 0 ? lineEnd : newline + 2 }
    }
    if (newline < 0) return null
    from = newline + 1
  }
}

/** A user prompt's typed text for titles and measures: without the Agent's image notes and the attached-files line. */
export const typedPromptText = (text: string): string => stripAttachedFilesMarker(splitImageNotes(text).text)

/** The escaped, comma-joined paths an attached-files line names, or null when the text carries none. */
export function attachedFilesNamed(text: string): string | null {
  return ATTACHED_FILES_RE.exec(text)?.[1] ?? null
}

export const WORKSPACE_PREFIX_RE = /^\s*\[Workspace::v1:\s*(?:\\.|[^\]\\])+\]\s*/
const LEGACY_WORKSPACE_PREFIX_RE = /^\s*\[Workspace:[^\]]+\]\s*/

export function stripWorkspacePrefix(text: string, includeLegacy = false): string {
  const value = str(text)
  let stripped = value.replace(WORKSPACE_PREFIX_RE, '')
  if (includeLegacy && stripped === value) stripped = value.replace(LEGACY_WORKSPACE_PREFIX_RE, '')
  return stripped.trim()
}

/** A user prompt as the user typed it: without the workspace prefix and the attached-files line the server adds. */
export const userPromptText = (text: string): string => stripWorkspacePrefix(stripAttachedFilesMarker(text), true)
