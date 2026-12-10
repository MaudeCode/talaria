import { createContext } from 'react'
import type { OpenFileRequest } from '../../workspace/openFileRequest'

/** Active chat sessions route server-projected `/api/file` links into the right sidebar; shared transcripts leave this null. */
export const OpenFileContext = createContext<((request: OpenFileRequest) => void) | null>(null)
