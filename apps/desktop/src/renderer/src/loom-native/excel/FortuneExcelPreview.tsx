import { Component, lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import type { ExcelPreview } from './model'
import { excelFormat } from './format'
import { parseExcel } from './parse'

const Grid = lazy(() => import('./WorkbookSurface'))
const limits = { maxBytes: 12 * 1024 * 1024, maxCells: 200_000, timeoutMs: 12_000 }
const errors: Record<string, string> = { tooLarge: '工作簿超出预览大小限制，请下载原件。', timeout: '预览超时，请下载原件。', invalid: '无法解析这份工作簿。', encoding: '请使用 UTF-8 或带 BOM 的 UTF-16 文本。' }

export function TableFallback({ value }: { value: ExcelPreview }) {
  const visible = value.sheets.filter(s => !s.hide)
  const [index, setIndex] = useState(0)
  const sheet = visible[index] ?? visible[0]
  if (!sheet) return <p>没有可见的工作表。</p>
  const cells = new Map(sheet.celldata?.filter(c => c.r < 100 && c.c < 24).map(c => [c.r + ':' + c.c, c.v?.m ?? c.v?.v]))
  return <div className="ln-artifact-spreadsheet">
    <p role="status">简表预览，每页最多显示 100 行、24 列；超限工作簿仅列前 8 张可见表。请下载原件查看完整格式。</p>
    <label>工作表 <select value={index} onChange={e => setIndex(Number(e.target.value))}>{visible.map((s,i) => <option key={s.id} value={i}>{s.name}</option>)}</select></label>
    <div className="ln-artifact-spreadsheet-scroll"><table><tbody>{Array.from({length:Math.min(100, sheet.row ?? 1)}, (_,r) => <tr key={r}>{Array.from({length:Math.min(24, sheet.column ?? 1)}, (_,c) => <td key={c}>{String(cells.get(r + ':' + c) ?? '')}</td>)}</tr>)}</tbody></table></div>
  </div>
}

class GridBoundary extends Component<{children: ReactNode; fallback: ReactNode}, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() { return this.state.failed ? this.props.fallback : this.props.children }
}

export function FortuneExcelPreview({ bytes, fileName }: { bytes: Uint8Array; fileName: string }) {
  const [state, setState] = useState<{ bytes: Uint8Array; fileName: string; result: ExcelPreview | string } | null>(null)
  const [attempt,setAttempt] = useState(0)
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const controller = new AbortController()
    const read = async () => {
      if (bytes.byteLength > limits.maxBytes) throw new Error('tooLarge')
      const format=excelFormat(fileName)
      if (typeof Worker==='undefined') {
        if (bytes.byteLength>256*1024) throw new Error('tooLarge')
        const {sampleSpreadsheet}=await import('./simple-table')
        controller.signal.throwIfAborted()
        return sampleSpreadsheet(new Uint8Array(bytes),format,1024*1024)
      }
      return parseExcel(bytes, format, limits, controller.signal)
    }
    void read().then(result => {
      if (!controller.signal.aborted) setState({ bytes, fileName, result })
    }, e => { if (!controller.signal.aborted) setState({bytes, fileName, result: errors[e instanceof Error ? e.message : 'invalid'] ?? errors.invalid}) })
    return () => controller.abort()
  }, [bytes,fileName,attempt])
  useEffect(() => {
    if (!root.current || typeof ResizeObserver === 'undefined') return
    let raf = 0
    const observer = new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => window.dispatchEvent(new Event('resize'))) })
    observer.observe(root.current)
    return () => { cancelAnimationFrame(raf); observer.disconnect() }
  }, [state])
  if (!state || state.bytes !== bytes || state.fileName !== fileName) return <p role="status">正在读取工作簿…</p>
  if (typeof state.result === 'string') return <p role="alert">{state.result} <button type="button" onClick={() => {setState(null);setAttempt(x=>x+1)}}>重试</button></p>
  const value = state.result
  const simple = <TableFallback value={value}/>
  const canvas = typeof CanvasRenderingContext2D !== 'undefined'
  return <section data-loom-excel-preview="" aria-label={fileName}>
    {value.unsupportedFeatures.length > 0 && <p role="note">图形、图片或条件格式未呈现在预览中。</p>}
    {value.missingResults > 0 && <p role="note">{value.missingResults} 个公式没有保存的计算结果；预览不重新计算。</p>}
    <div ref={root} style={{height:'clamp(260px,56vh,760px)', position:'relative',overflow:'auto'}}>
      {!canvas || value.tableOnly ? simple : <GridBoundary fallback={simple}><Suspense fallback={<p role="status">正在打开工作表…</p>}><Grid sheets={value.sheets}/></Suspense></GridBoundary>}
    </div>
  </section>
}
