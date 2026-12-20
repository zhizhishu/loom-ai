import { createContext, lazy, Suspense, useContext, useId, useState } from 'react'
import * as TabsPrimitive from '@radix-ui/react-tabs'
import { useUiText } from '../interface-language'
import { AgentMarkdown } from './AgentMarkdown'
import { AgentOpenUiButton } from './AgentOpenUiButton'
import { CitationChip } from './AgentCitations'
import type { ChartSeries, DonutSlice, SliceStatus } from './AgentChart'
import { inlineMarkdown, isComponent, openUIText, parseOpenUI, splitOpenUI, str, arr, obj, type Component, type Value } from './openui-lang'
import './agent-openui.css'

/**
 * Counterpart of Mikka's native drawing of OpenUI cards (`apps/mobile/components/OpenUI.tsx`, over
 * `lib/openui-lang.ts`). The web app draws the same text with `@openuidev/react-lang`; LOOM has neither that
 * package nor `@/components/motion/*`, so this renders the parse with the shell's own elements.
 *
 * What it draws:
 * - The reply's own parts, as before: Stack/BeResponse/TextContent/InlineText, the three chips, BeCard,
 *   BeCardGrid and BeButton (`AgentOpenUiButton`).
 * - The report surface, each block a port of Mikka's renderer (MIT, HEAD a7d2d4c8932a09993ccf1daa88065df73b000746):
 *   charts `agent-chart.tsx`, table `agent-report.tsx:17-38` + the sort machine of
 *   `motion/table/use-column-sort.ts:38-58`, tabs `agent-ui-library.tsx:74-82` on LOOM's segment track,
 *   callout `agent-ui-library.tsx:70` (+ `motion/alert.tsx:43-48,81`), metric `agent-ui-library.tsx:47-58`,
 *   badge tone map `agent-ui-library.tsx:95-96`.
 * - Retired saved-reply names of that surface draw as their replacement, exactly as upstream's
 *   `legacyRenderers` do (`agent-ui-library.tsx:97-126`).
 * - Everything else — BeQuestions, BeApproval, BeImageCard, BeImage, BeFileTree, BeFileDiff, EditableTable,
 *   unknown cards — keeps upstream's text fallback (`openUIText`) and never shows a button the host cannot
 *   honour. BeFollowUps draws nothing at all (R-12).
 * Names marked 别名 in `openui-lang.ts` are LOOM-declared aliases for the same renderer; they are not
 * upstream-owned names and nothing here claims their argument order.
 */
export function AgentOpenUi({ text }: { text: string }) {
  const ui = useUiText()
  const root = parseOpenUI(text)
  // A reply that does not parse keeps its source: the caller shows the code block instead.
  if (root === null) return null
  // Words the bot wrote before its cards stay above them, as upstream keeps the prose.
  const prose = splitOpenUI(text)?.prose
  return <UiTextContext.Provider value={ui}>
    <div className="ln-openui">
      {prose ? <div className="ln-openui-prose"><AgentMarkdown text={prose}/></div> : null}
      <Node value={root}/>
    </div>
  </UiTextContext.Provider>
}

/** UI-owned words inside a card, in the interface language (docs/ui/README.md 双语规则). */
const UiTextContext = createContext<(zh: string, ...values: Array<string | number>) => string>(zh => zh)
const useCardText = () => useContext(UiTextContext)

/** A number a reply carries, or null when it is not one; keeps a malformed card from drawing NaN. */
export function numberOf(value: Value | undefined): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

const SLICE_STATUS: SliceStatus[] = ['success', 'destructive', 'warning', 'neutral']
const sliceStatus = (value: Value | undefined): SliceStatus | undefined => SLICE_STATUS.find(status => status === str(value))
const ALERT_VARIANTS = ['default', 'info', 'success', 'warning', 'destructive'] as const
type AlertVariant = typeof ALERT_VARIANTS[number]
const alertVariant = (value: Value | undefined): AlertVariant => ALERT_VARIANTS.find(variant => variant === str(value)) ?? 'default'

function Node({ value }: { value: Value | undefined }) {
  if (Array.isArray(value)) return <>{value.map((item, index) => <Node key={index} value={item}/>)}</>
  if (typeof value === 'string') return value.trim() ? <div className="ln-openui-text"><AgentMarkdown text={value}/></div> : null
  if (!isComponent(value)) return null
  switch (value.name) {
    case 'Stack': case 'BeResponse':
      return <div className="ln-openui-stack"><Node value={value.props.children}/></div>
    case 'TextContent':
      return str(value.props.text).trim() ? <div className="ln-openui-text"><AgentMarkdown text={str(value.props.text)}/></div> : null
    case 'InlineText':
      return <p className="ln-openui-inline"><Inline value={value.props.parts}/></p>
    case 'TaskChip': case 'RunChip':
      return <CitationChip id={str(value.props.id).toLowerCase()} kind={value.name === 'TaskChip' ? 'issue' : 'run'}/>
    case 'SourceChip': {
      const url = str(value.props.url)
      if (!url) return null
      return <a className="ln-openui-chip" href={url} target="_blank" rel="noreferrer noopener">{str(value.props.label) || url}</a>
    }
    case 'BeCard': case 'ShadcnCard': case 'ReuiFrame':
      return <section className="ln-openui-card" role="group" aria-label={str(value.props.title)}>
        {str(value.props.title) && <h3>{str(value.props.title)}</h3>}
        {str(value.props.description) && <p className="ln-openui-card-description">{str(value.props.description)}</p>}
        <Items value={value.props.children}/>
      </section>
    case 'BeCardGrid':
      return <div className="ln-openui-grid"><Node value={value.props.children}/></div>
    case 'BeButton':
      return <AgentOpenUiButton props={{ label: str(value.props.label), action: value.props.action, variant: str(value.props.variant) }}/>
    case 'BarChart': case 'LineChart': case 'AreaChart': case 'DonutChart': case 'PieChart':
    case 'RadialChart': case 'RadialBarChart': case 'ShadcnProgress':
      return <ChartNode value={value}/>
    // UI policy draws no horizontal rules: a section break is space, still announced as a separator.
    case 'Separator':
      return <div className="ln-openui-separator" role="separator"/>
    case 'BeTable': case 'DataTable': case 'Table': case 'ShadcnTable':
      return <DataTable columns={arr(value.props.columns).map(str).filter(Boolean)} rows={tableRows(value.props.rows)}/>
    case 'BeTabs': case 'Tabs': case 'ShadcnTabs':
      return <CardTabs items={tabItems(value.props.items)}/>
    case 'BeAlert': case 'Callout': case 'ShadcnAlert': case 'ReuiAlert':
      return <Callout title={str(value.props.title)} description={str(value.props.description)} variant={alertVariant(value.props.variant)}/>
    case 'BeStat': case 'MetricCard': case 'StatCard': case 'KpiCard':
      return <Metric label={str(value.props.label)} value={numberOf(value.props.value) ?? 0} unit={str(value.props.unit)} precision={numberOf(value.props.precision) ?? 0}/>
    case 'Badge': case 'Tag': case 'BeBadge': case 'ShadcnBadge': case 'ReuiBadge':
      return <CardBadge text={str(value.props.text)} tone={str(value.props.tone) || str(value.props.status) || str(value.props.variant)}/>
    // The web's chat draws saved follow-ups as nothing (R-12); the phone draws them, LOOM follows the chat it lives in.
    case 'BeFollowUps':
      return null
    default: {
      const words = openUIText(value)
      return words.trim() ? <section className="ln-openui-card ln-openui-plain"><AgentMarkdown text={words}/></section> : null
    }
  }
}

// Loading a chart must not suspend the surrounding report, table, or message.
let sharedChart = makeChart()
function ChartNode({ value }: { value: Component }) {
  const ui = useCardText()
  const [Chart, setChart] = useState(() => sharedChart)
  return <Suspense fallback={<span role="status">{ui('正在加载…')}</span>}>
    <Chart value={value} retry={() => { sharedChart = makeChart(); setChart(() => sharedChart) }}/>
  </Suspense>
}

type ChartProps = { value: Component; retry(): void }
function makeChart() {
  return lazy(async () => {
    try {
      const charts = await import('./AgentChart')
      return { default: ({ value }: ChartProps) => drawChart(charts, value) }
    } catch {
      return { default: ChartLoadFailure }
    }
  })
}
function ChartLoadFailure({ value, retry }: ChartProps) {
  const ui = useCardText()
  return <div role="alert">{ui('加载失败')} <button type="button" onClick={retry}>{ui('重试')}</button>
    <pre>{openUIText(value)}</pre>
  </div>
}

function drawChart({ AgentAreaChart, AgentBarChart, AgentDonutChart, AgentLineChart, AgentRadialChart }: typeof import('./AgentChart'), value: Component) {
  switch (value.name) {
    case 'BarChart': {
      const chart = { labels: labelsOf(value.props.labels), series: seriesOf(value.props.series), unit: str(value.props.unit) }
      return <AgentBarChart {...chart} horizontal={value.props.horizontal === true}/>
    }
    case 'LineChart':
      return <AgentLineChart labels={labelsOf(value.props.labels)} series={seriesOf(value.props.series)} unit={str(value.props.unit)}/>
    case 'AreaChart':
      return <AgentAreaChart labels={labelsOf(value.props.labels)} series={seriesOf(value.props.series)} unit={str(value.props.unit)}/>
    case 'DonutChart': case 'PieChart': {
      const slices: DonutSlice[] = arr(value.props.slices).map(item => {
        const slice = obj(item)
        return { name: str(slice.name), value: numberOf(slice.value) ?? 0, status: sliceStatus(slice.status) }
      }).filter(slice => slice.name)
      // `PieChart` is the plain pie; `DonutChart` keeps the ring and its centre total.
      const donut = value.name === 'DonutChart' ? true : value.props.donut !== false
      return slices.length ? <AgentDonutChart slices={slices} unit={str(value.props.unit)} total={str(value.props.total)} donut={donut}/> : null
    }
    case 'RadialChart': case 'RadialBarChart':
      return <AgentRadialChart label={str(value.props.label)} used={numberOf(value.props.used) ?? 0} limit={numberOf(value.props.limit) ?? 1} unit={str(value.props.unit)}/>
    case 'ShadcnProgress':
      return <AgentRadialChart label={str(value.props.label)} used={numberOf(value.props.value) ?? 0} limit={100} unit="%"/>
    default: return null
  }
}

const labelsOf = (value: Value | undefined): string[] => arr(value).map(str)
const seriesOf = (value: Value | undefined): ChartSeries[] => arr(value).map(item => {
  const series = obj(item)
  return { name: str(series.name), values: arr(series.values).map(entry => numberOf(entry)) }
})

/** A card's children, whether the language wrote one node or a list of them. */
function Items({ value }: { value: Value | undefined }) {
  return Array.isArray(value) ? <>{value.map((child, index) => <Node key={index} value={child}/>)}</> : <Node value={value}/>
}

/** Inline parts: words stay in the line, chips become the chip the shell can draw. */
function Inline({ value }: { value: Value | undefined }) {
  if (typeof value === 'string') return <>{value}</>
  if (Array.isArray(value)) return <>{value.map((item, index) => <Inline key={index} value={item}/>)}</>
  if (!isComponent(value)) return null
  if (value.name === 'InlineText') return <Inline value={value.props.parts}/>
  if (value.name === 'TaskChip') return <CitationChip id={str(value.props.id).toLowerCase()} kind="issue"/>
  if (value.name === 'RunChip') return <CitationChip id={str(value.props.id).toLowerCase()} kind="run"/>
  if (value.name === 'SourceChip') {
    const url = str(value.props.url)
    return url ? <a className="ln-openui-chip" href={url} target="_blank" rel="noreferrer noopener">{str(value.props.label) || url}</a> : null
  }
  const words = inlineMarkdown(value)
  return words ? <>{words}</> : null
}

/* ── data table ─────────────────────────────────────────────────────────────────────────────────────────── */

export type SortDirection = 'asc' | 'desc'
export type SortState = { column: number; direction: SortDirection }
export type TableRecord = Record<string, string | number>

/** agent-report.tsx:27: `columns` become `c0…cN`, a missing cell is empty rather than undefined. */
export function tableRows(rows: Value | undefined): TableRecord[] {
  return arr(rows).map(row => Object.fromEntries(arr(row).map((cell, index) => [`c${index}`, typeof cell === 'number' ? cell : str(cell)])))
}

/** use-column-sort.ts:38-52, the same cycle: a new column starts ascending, asc→desc, desc→none. */
export function toggleSort(sort: SortState | null, column: number): SortState | null {
  if (!sort || sort.column !== column) return { column, direction: 'asc' }
  if (sort.direction === 'asc') return { column, direction: 'desc' }
  return null
}

/** use-column-sort.ts:54-78: numbers subtract, everything else compares as text. */
export function sortTableRows(rows: TableRecord[], sort: SortState | null): TableRecord[] {
  if (!sort) return rows
  const key = `c${sort.column}`
  const copy = [...rows]
  copy.sort((a, b) => {
    const left = a[key]
    const right = b[key]
    const difference = typeof left === 'number' && typeof right === 'number' ? left - right : String(left).localeCompare(String(right))
    return sort.direction === 'asc' ? difference : -difference
  })
  return copy
}

/** agent-report.tsx:17-38: every column sorts, an all-numeric column is right-aligned, rows are 44px. */
function DataTable({ columns, rows }: { columns: string[]; rows: TableRecord[] }) {
  const ui = useCardText()
  const [sort, setSort] = useState<SortState | null>(null)
  const sorted = sortTableRows(rows, sort)
  if (!columns.length) return null
  const numeric = columns.map((_, index) => rows.length > 0 && rows.every(row => typeof row[`c${index}`] === 'number'))
  return <div className="ln-openui-table" tabIndex={0} role="region" aria-label={ui('数据表格')}>
    <table>
      <thead><tr>{columns.map((header, index) => <th key={index} scope="col" data-align={numeric[index] ? 'right' : 'left'}
        aria-sort={sort?.column === index ? (sort.direction === 'asc' ? 'ascending' : 'descending') : 'none'}>
        <button type="button" className="ln-openui-th" onClick={() => setSort(current => toggleSort(current, index))}
          title={ui('按{0}排序', header)}>{header}<span aria-hidden="true" className="ln-openui-th-mark">{sort?.column === index ? (sort.direction === 'asc' ? '↑' : '↓') : ''}</span></button>
      </th>)}</tr></thead>
      <tbody>
        {sorted.map((row, index) => <tr key={index}>{columns.map((_, column) => <td key={column} data-align={numeric[column] ? 'right' : 'left'}>{row[`c${column}`] ?? ''}</td>)}</tr>)}
        {sorted.length === 0 && <tr><td className="ln-openui-table-empty" colSpan={columns.length}>{ui('没有数据')}</td></tr>}
      </tbody>
    </table>
  </div>
}

/* ── tabs, callout, metric, badge ───────────────────────────────────────────────────────────────────────── */

type TabItemData = { title: string; children: Value | undefined }

/** Items may be written `{title, children}` or as `TabItem(title, children)` (LOOM-declared alias). */
export function tabItems(items: Value | undefined): TabItemData[] {
  return arr(items).map(item => {
    if (isComponent(item) && item.name === 'TabItem') return { title: str(item.props.title), children: item.props.children }
    const data = obj(item)
    return { title: str(data.title), children: data.children }
  }).filter(item => item.title)
}

/** agent-ui-library.tsx:74-82: the app's one tab list, here on Radix Tabs over `.ln-segment-tabs`. */
function CardTabs({ items }: { items: TabItemData[] }) {
  const ui = useCardText()
  const id = useId()
  if (!items.length) return null
  return <TabsPrimitive.Root defaultValue="0" className="ln-openui-tabs">
    <TabsPrimitive.List className="ln-segment-tabs" aria-label={ui('标签页')}>
      {items.map((item, index) => <TabsPrimitive.Trigger key={index} value={String(index)} className="ln-openui-tab" id={`${id}-tab-${index}`}>{item.title}</TabsPrimitive.Trigger>)}
    </TabsPrimitive.List>
    {items.map((item, index) => <TabsPrimitive.Content key={index} value={String(index)} className="ln-openui-tab-panel" aria-labelledby={`${id}-tab-${index}`}>
      <Items value={item.children}/>
    </TabsPrimitive.Content>)}
  </TabsPrimitive.Root>
}

/** agent-ui-library.tsx:70 + motion/alert.tsx:43-48,81: warning and destructive announce as alerts. */
function Callout({ title, description, variant }: { title: string; description: string; variant: AlertVariant }) {
  return <div className="ln-openui-callout" data-variant={variant} role={variant === 'warning' || variant === 'destructive' ? 'alert' : 'status'}>
    {title && <p className="ln-openui-callout-title">{title}</p>}
    {description && <div className="ln-openui-callout-body"><AgentMarkdown text={description}/></div>}
  </div>
}

/** agent-ui-library.tsx:47-58: label muted, value semibold tabular, unit muted; the exact figure is announced. */
function Metric({ label, value, unit, precision }: { label: string; value: number; unit: string; precision: number }) {
  // Intl.NumberFormat throws a RangeError outside 0…20 digits, so a malformed precision is clamped to upstream's 0…4.
  const digits = Number.isFinite(precision) ? Math.min(Math.max(Math.trunc(precision), 0), 4) : 0
  const formatter = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits })
  const exact = `${formatter.format(value)}${unit}`
  // `ln-openui-plain` stays on the card: a saved BeStat still draws as its own words (AgentOpenUi.test.tsx).
  return <section className="ln-openui-card ln-openui-plain ln-openui-metric">
    <p className="ln-openui-metric-label">{label}</p>
    <p className="ln-openui-metric-value">
      <span aria-hidden="true">{formatter.format(value)}{unit && <span className="ln-openui-metric-unit">{unit}</span>}</span>
      <span className="ln-openui-sr">{exact}</span>
    </p>
  </section>
}

/** agent-ui-library.tsx:95-96 TONES: a retired variant name keeps its status tone. */
const TONES: Record<string, string> = {
  destructive: 'destructive', 'destructive-light': 'destructive', danger: 'destructive',
  'success-light': 'success', success: 'success', 'warning-light': 'warning', warning: 'warning',
  'info-light': 'info', info: 'info', 'primary-light': 'info',
}
const TONE_NAMES = ['neutral', 'info', 'success', 'warning', 'destructive']

function CardBadge({ text, tone }: { text: string; tone: string }) {
  if (!text.trim()) return null
  const resolved = TONES[tone] ?? (TONE_NAMES.includes(tone) ? tone : 'neutral')
  return <span className="ln-openui-badge" data-tone={resolved}>{text}</span>
}
