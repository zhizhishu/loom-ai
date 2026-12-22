import { lazy, Suspense } from 'react'
const FortuneExcelPreview = lazy(() => import('./excel/FortuneExcelPreview').then(m => ({ default: m.FortuneExcelPreview })))

export function ArtifactXlsxPreview(props: { bytes: Uint8Array; fileName: string }) {
  return <Suspense fallback={<p role="status">正在加载表格预览…</p>}><FortuneExcelPreview {...props}/></Suspense>
}
