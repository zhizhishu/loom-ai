import { createContext, useContext } from 'react'
import type { FilePreviewContextValue } from './file-preview-controller'

export const FilePreviewContext = createContext<FilePreviewContextValue | null>(null)
export function useOptionalFilePreview(): FilePreviewContextValue | null { return useContext(FilePreviewContext) }
