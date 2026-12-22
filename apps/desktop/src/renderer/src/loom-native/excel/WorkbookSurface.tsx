// Adapted from DeepSeek Harness excel.tsx (MIT); see THIRD_PARTY_NOTICES.md.
import { Workbook } from '@fortune-sheet/react'
import type { Sheet } from '@fortune-sheet/core'
import css from '@fortune-sheet/react/dist/index.css?inline'

export default function WorkbookSurface({ sheets }: { sheets: Sheet[] }) {
  return <><style>{`@scope ([data-loom-excel-preview]) { ${css} }`}</style><Workbook data={sheets} lang="zh"
    allowEdit={false} showToolbar={false} showFormulaBar showSheetTabs forceCalculation={false}
    cellContextMenu={['copy']} headerContextMenu={[]} sheetTabContextMenu={[]} filterContextMenu={[]}/></>
}
