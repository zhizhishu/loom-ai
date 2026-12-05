/*
 * LOOM chat charts — Mikka `components/workspace/agent-chart.tsx` + `components/ui/chart.tsx`,
 * MIT, HEAD a7d2d4c8932a09993ccf1daa88065df73b000746. Verbatim port with two substitutions:
 * - Mikka imports `cn`/Tailwind and `motion/react`; LOOM has neither, so utility classes are the
 *   `.ln-chart*` rules in agent-chart.css and reduced motion is a local matchMedia hook.
 * - Mikka takes colours from `--chart-1…5` (light/dark swatches per theme). LOOM keeps the same
 *   values scoped to `.ln-chart` (agent-chart.css) and the injected `--color-*` vars resolve per theme.
 * Everything else (chartData, tooltip/legend markup, gradients, centre labels, clamping) is upstream's.
 */
import { createContext, useContext, useEffect, useId, useState, type ReactNode } from 'react'
import * as Recharts from 'recharts'
import type { TooltipValueType } from 'recharts'
import './agent-chart.css'

type TooltipNameType = number | string

type ChartConfig = Record<string, { label?: ReactNode; color?: string }>
export type ChartSeries = { name: string; values: Array<number | null> }
export type Chart = { labels?: string[]; series?: ChartSeries[]; unit?: string }

const ChartContext = createContext<ChartConfig>({})
const useChartConfig = () => useContext(ChartContext)

/** Mikka `useReducedMotion` (motion/react) replaced: same question, no motion dependency. */
function useReducedMotion(): boolean {
  const [reduce, setReduce] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const update = () => setReduce(query.matches)
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])
  return reduce
}

const token = (index: number) => `var(--ln-chart-${index % 5 + 1})`
const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 })
const INITIAL_DIMENSION = { width: 320, height: 200 }

/** chart.tsx:41-114: the container owns the config, the theme vars and the sized plot. */
function ChartContainer({ config, className, children, ...props }: {
  config: ChartConfig
  className?: string
  children: React.ReactElement<{ width?: number; height?: number }>
} & Omit<React.ComponentProps<'div'>, 'children'>) {
  const chartId = `ln-chart-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  return <ChartContext.Provider value={config}>
    <div data-slot="chart" data-chart={chartId} className={`ln-chart ${className ?? ''}`.trim()} {...props}>
      <ChartStyle id={chartId} config={config} />
      <Recharts.ResponsiveContainer initialDimension={INITIAL_DIMENSION}>{children}</Recharts.ResponsiveContainer>
    </div>
  </ChartContext.Provider>
}

/** chart.tsx:83-114: `--color-<key>` per series, so `fill="var(--color-s0)"` follows the theme. */
const ChartStyle = ({ id, config }: { id: string; config: ChartConfig }) => {
  const colors = Object.entries(config).filter(([, item]) => item.color)
  if (!colors.length) return null
  // React 19 ids can hold characters a CSS selector needs quoted, so the attribute value is quoted here.
  return <style dangerouslySetInnerHTML={{ __html: `
[data-chart="${id}"] {
${colors.map(([key, item]) => `  --color-${key}: ${item.color};`).join('\n')}
}` }} />
}

const ChartTooltip = Recharts.Tooltip

/** chart.tsx:118-270, same props and payload lookups; classes instead of Tailwind. */
function ChartTooltipContent({
  active, payload, className, indicator = 'dot', hideLabel = false, hideIndicator = false,
  label, labelFormatter, labelClassName, color, nameKey, labelKey,
}: React.ComponentProps<typeof Recharts.Tooltip> & React.ComponentProps<'div'> & {
  hideLabel?: boolean
  hideIndicator?: boolean
  indicator?: 'line' | 'dot' | 'dashed'
  nameKey?: string
  labelKey?: string
} & Omit<Recharts.DefaultTooltipContentProps<TooltipValueType, TooltipNameType>, 'accessibilityLayer'>) {
  const config = useChartConfig()
  const tooltipLabel = (() => {
    if (hideLabel || !payload?.length) return null
    const [item] = payload
    const key = `${labelKey ?? item?.dataKey ?? item?.name ?? 'value'}`
    const itemConfig = getPayloadConfigFromPayload(config, item, key)
    const value = !labelKey && typeof label === 'string' ? config[label]?.label ?? label : itemConfig?.label
    if (labelFormatter) return <div className={`ln-chart-tooltip-label ${labelClassName ?? ''}`.trim()}>{labelFormatter(value, payload)}</div>
    if (!value) return null
    return <div className={`ln-chart-tooltip-label ${labelClassName ?? ''}`.trim()}>{value}</div>
  })()
  if (!active || !payload?.length) return null
  const nestLabel = payload.length === 1 && indicator !== 'dot'
  return <div className={`ln-chart-tooltip ${className ?? ''}`.trim()}>
    {!nestLabel ? tooltipLabel : null}
    <div className="ln-chart-tooltip-rows">
      {payload.filter(item => item.type !== 'none').map((item, index) => {
        const key = `${nameKey ?? (item.name as string | number | undefined) ?? item.dataKey ?? 'value'}`
        const itemConfig = getPayloadConfigFromPayload(config, item, key)
        const indicatorColor = color ?? item.payload?.fill ?? item.color
        return <div key={index} className="ln-chart-tooltip-row">
          {!hideIndicator && <div
            className={`ln-chart-tooltip-dot ${indicator === 'line' ? 'is-line' : indicator === 'dashed' ? 'is-dashed' : ''}`.trim()}
            style={indicator === 'dashed' ? { borderColor: indicatorColor } : { backgroundColor: indicatorColor } as React.CSSProperties} />}
          <div className="ln-chart-tooltip-name">
            <span>{itemConfig?.label ?? item.name}</span>
            {item.value != null && <span className="ln-chart-tooltip-value">{typeof item.value === 'number' ? item.value.toLocaleString() : String(item.value)}</span>}
          </div>
        </div>
      })}
    </div>
  </div>
}

const ChartLegend = Recharts.Legend

/** chart.tsx:274-327, same payload lookups; classes instead of Tailwind. */
function ChartLegendContent({ className, hideIcon = false, payload, nameKey }: React.ComponentProps<'div'> & {
  hideIcon?: boolean
  nameKey?: string
} & Recharts.DefaultLegendContentProps) {
  const config = useChartConfig()
  if (!payload?.length) return null
  return <div className={`ln-chart-legend ${className ?? ''}`.trim()}>
    {payload.filter(item => item.type !== 'none').map((item, index) => {
      const key = `${nameKey ?? item.dataKey ?? 'value'}`
      const itemConfig = getPayloadConfigFromPayload(config, item, key)
      return <div key={index} className="ln-chart-legend-item">
        {!hideIcon && <div className="ln-chart-legend-swatch" style={{ backgroundColor: item.color }} />}
        {itemConfig?.label}
      </div>
    })}
  </div>
}

/** chart.tsx:329-363 verbatim. */
function getPayloadConfigFromPayload(config: ChartConfig, payload: unknown, key: string) {
  if (typeof payload !== 'object' || payload === null) return undefined
  const payloadPayload = 'payload' in payload && typeof payload.payload === 'object' && payload.payload !== null ? payload.payload : undefined
  let configLabelKey: string = key
  if (key in payload && typeof payload[key as keyof typeof payload] === 'string') configLabelKey = payload[key as keyof typeof payload] as string
  else if (payloadPayload && key in payloadPayload && typeof payloadPayload[key as keyof typeof payloadPayload] === 'string') configLabelKey = payloadPayload[key as keyof typeof payloadPayload] as string
  return configLabelKey in config ? config[configLabelKey] : config[key]
}

/** agent-chart.tsx:15-23: labels become rows, series become s0…sN; a short series stays null, never throws. */
function chartData({ labels = [], series = [], unit }: Chart) {
  const config = Object.fromEntries(series.map((item, index) => [`s${index}`, { label: item.name, color: token(index) }])) satisfies ChartConfig
  const data = labels.map((label, row) => ({ label, ...Object.fromEntries(series.map((item, index) => [`s${index}`, item.values?.[row] ?? null])) }))
  const tick = (value: number) => compact.format(value)
  const label = series.map(item => item.name).join(', ')
  return { config, data, keys: Object.keys(config), tick, label: unit ? `${label} (${unit})` : label }
}

/** agent-chart.tsx:26-32: the unit once above the chart, not after every tick. */
function AxisUnit({ unit, children }: { unit?: string; children: ReactNode }) {
  if (!unit) return children
  return <div className="ln-chart-axis-unit"><p>{unit}</p>{children}</div>
}

/** agent-chart.tsx:34-56: vertical by default; `horizontal` is one row per label, for rankings. */
export function AgentBarChart({ horizontal, ...chart }: Chart & { horizontal?: boolean }) {
  const reduce = useReducedMotion()
  const { config, data, keys, tick, label } = chartData(chart)
  const rows = data.length * (keys.length + 1)
  const height = !horizontal ? 'ln-chart-h60' : rows <= 6 ? 'ln-chart-h48' : rows <= 10 ? 'ln-chart-h64' : rows <= 14 ? 'ln-chart-h80' : rows <= 18 ? 'ln-chart-h96' : rows <= 26 ? 'ln-chart-h128' : 'ln-chart-h160'
  return <AxisUnit unit={chart.unit}><ChartContainer config={config} role="img" aria-label={label} className={height}>
    <Recharts.BarChart data={data} layout={horizontal ? 'vertical' : 'horizontal'} margin={{ left: 0, right: 8, top: 8, bottom: 0 }} accessibilityLayer>
      <Recharts.CartesianGrid vertical={!!horizontal} horizontal={!horizontal} />
      {horizontal ? <>
        <Recharts.XAxis type="number" tickLine={false} axisLine={false} tickFormatter={tick} />
        <Recharts.YAxis type="category" dataKey="label" tickLine={false} axisLine={false} width={88} interval={0} />
      </> : <>
        <Recharts.XAxis dataKey="label" tickLine={false} axisLine={false} tickMargin={8} interval="preserveStartEnd" minTickGap={8} />
        <Recharts.YAxis tickLine={false} axisLine={false} width={44} tickFormatter={tick} />
      </>}
      <ChartTooltip cursor={false} content={<ChartTooltipContent />} />
      {keys.length > 1 && <ChartLegend content={<ChartLegendContent />} />}
      {keys.map(key => <Recharts.Bar key={key} dataKey={key} fill={`var(--color-${key})`} radius={4} isAnimationActive={!reduce} />)}
    </Recharts.BarChart>
  </ChartContainer></AxisUnit>
}

/** agent-chart.tsx:58-72. */
export function AgentLineChart(chart: Chart) {
  const reduce = useReducedMotion()
  const { config, data, keys, tick, label } = chartData(chart)
  return <AxisUnit unit={chart.unit}><ChartContainer config={config} role="img" aria-label={label} className="ln-chart-h60">
    <Recharts.LineChart data={data} margin={{ left: 0, right: 8, top: 8, bottom: 0 }} accessibilityLayer>
      <Recharts.CartesianGrid vertical={false} />
      <Recharts.XAxis dataKey="label" tickLine={false} axisLine={false} tickMargin={8} interval="preserveStartEnd" minTickGap={8} />
      <Recharts.YAxis tickLine={false} axisLine={false} width={44} tickFormatter={tick} />
      <ChartTooltip cursor={false} content={<ChartTooltipContent indicator="line" />} />
      {keys.length > 1 && <ChartLegend content={<ChartLegendContent />} />}
      {keys.map(key => <Recharts.Line key={key} dataKey={key} type="monotone" stroke={`var(--color-${key})`} strokeWidth={2} dot={false} isAnimationActive={!reduce} />)}
    </Recharts.LineChart>
  </ChartContainer></AxisUnit>
}

/** agent-chart.tsx:74-94: stacked, first series solid on top, the rest dashed (ReUI c-chart-14). */
export function AgentAreaChart(chart: Chart) {
  const reduce = useReducedMotion()
  const id = useId().replace(/:/g, '')
  const { config, data, keys, tick, label } = chartData(chart)
  return <AxisUnit unit={chart.unit}><ChartContainer config={config} role="img" aria-label={label} className="ln-chart-h60">
    <Recharts.AreaChart data={data} margin={{ top: 20, right: 0, bottom: 0, left: 0 }} accessibilityLayer>
      <defs>
        {keys.map(key => <linearGradient key={key} id={`${id}-${key}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="5%" stopColor={`var(--color-${key})`} stopOpacity={0.5} />
          <stop offset="95%" stopColor={`var(--color-${key})`} stopOpacity={0.1} />
        </linearGradient>)}
      </defs>
      <Recharts.CartesianGrid vertical={false} strokeDasharray="3 3" />
      <Recharts.XAxis dataKey="label" tickLine={false} axisLine={false} tickMargin={8} interval="preserveStartEnd" minTickGap={8} />
      <Recharts.YAxis tickLine={false} axisLine={false} width={44} tickFormatter={tick} />
      <ChartTooltip content={<ChartTooltipContent indicator="dot" className="is-wide" />} />
      {keys.length > 1 && <ChartLegend content={<ChartLegendContent />} />}
      {[...keys].reverse().map(key => <Recharts.Area key={key} dataKey={key} type="natural" stackId="1" fill={`url(#${id}-${key})`} fillOpacity={0.4} stroke={`var(--color-${key})`} strokeWidth={key === keys[0] ? 2 : 0.8} strokeDasharray={key === keys[0] ? undefined : '3 3'} isAnimationActive={!reduce} />)}
    </Recharts.AreaChart>
  </ChartContainer></AxisUnit>
}

export type SliceStatus = 'success' | 'destructive' | 'warning' | 'neutral'
export type DonutSlice = { name: string; value: number; status?: SliceStatus }
type Donut = { slices?: DonutSlice[]; unit?: string; total?: string; donut?: boolean }

/** agent-chart.tsx:100: an outcome slice takes its status colour instead of a chart colour. */
const statusColor: Record<SliceStatus, string> = { success: 'var(--ln-chart-success)', destructive: 'var(--ln-chart-destructive)', warning: 'var(--ln-chart-warning)', neutral: 'var(--ln-chart-neutral)' }

/** agent-chart.tsx:103-121: donut with the total in the centre (ReUI c-chart-19).
 * `donut: false` draws the same Pie with no inner radius and no centre figure, for a plain pie (`PieChart`). */
export function AgentDonutChart({ slices = [], unit, total, donut = true }: Donut) {
  const reduce = useReducedMotion()
  const config = Object.fromEntries(slices.map((slice, index) => [`s${index}`, { label: slice.name, color: slice.status ? statusColor[slice.status] : token(index) }])) satisfies ChartConfig
  const data = slices.map((slice, index) => ({ key: `s${index}`, value: slice.value }))
  const sum = slices.reduce((all, slice) => all + slice.value, 0)
  return <ChartContainer config={config} role="img" aria-label={slices.map(slice => slice.name).join(', ')} className="ln-chart-square">
    <Recharts.PieChart accessibilityLayer>
      <ChartTooltip content={<ChartTooltipContent nameKey="key" className="is-wide" />} />
      <Recharts.Pie data={data} dataKey="value" nameKey="key" innerRadius={donut ? 65 : 0} outerRadius={95} cornerRadius={8} paddingAngle={4} stroke="var(--ln-bg,#fff)" strokeWidth={4} isAnimationActive={!reduce}>
        {data.map(({ key }) => <Recharts.Cell key={key} fill={`var(--color-${key})`} />)}
        {donut && <Recharts.Label content={({ viewBox }) => viewBox && 'cx' in viewBox && 'cy' in viewBox ? <text x={viewBox.cx} y={viewBox.cy} textAnchor="middle" dominantBaseline="middle">
          <tspan x={viewBox.cx} y={viewBox.cy} className="ln-chart-label-value">{compact.format(sum)}{unit ?? ''}</tspan>
          {total && <tspan x={viewBox.cx} y={(viewBox.cy || 0) + 22} className="ln-chart-label-meta">{total}</tspan>}
        </text> : null} />}
      </Recharts.Pie>
      <ChartLegend content={<ChartLegendContent nameKey="key" />} />
    </Recharts.PieChart>
  </ChartContainer>
}

/** LOOM alias of the same renderer for a plain pie: `PieChart(slices, donut, unit, total)` from the reply. */
export function AgentPieChart(props: Donut) {
  return <AgentDonutChart {...props} donut={props.donut ?? false}/>
}

type Usage = { label?: string; used?: number; limit?: number; unit?: string }

/** agent-chart.tsx:126-143: one arc for used-of-limit, both figures in the centre. */
export function AgentRadialChart({ label = '', used = 0, limit = 1, unit }: Usage) {
  const reduce = useReducedMotion()
  const config = { used: { label, color: token(0) } } satisfies ChartConfig
  const amount = (value: number) => `${compact.format(value)}${unit ?? ''}`
  // A zero or negative limit has no ring to fill; upstream's schema forbids it, a saved reply may still carry it.
  const ceiling = Number.isFinite(limit) && limit > 0 ? limit : 1
  const value = Math.min(Math.max(Number.isFinite(used) ? used : 0, 0), ceiling)
  return <ChartContainer config={config} role="img" aria-label={`${label} ${amount(value)} / ${amount(ceiling)}`} className="ln-chart-ring">
    <Recharts.RadialBarChart data={[{ key: 'used', value }]} startAngle={90} endAngle={-270} innerRadius="72%" outerRadius="100%" barSize={14}>
      <Recharts.PolarAngleAxis type="number" domain={[0, ceiling]} tick={false} axisLine={false} />
      <Recharts.RadialBar dataKey="value" fill="var(--color-used)" background={{ fill: 'var(--ln-line,#e9e9e9)' }} cornerRadius={8} isAnimationActive={!reduce} />
      <Recharts.PolarRadiusAxis tick={false} tickLine={false} axisLine={false}>
        <Recharts.Label content={({ viewBox }) => viewBox && 'cx' in viewBox && 'cy' in viewBox ? <text x={viewBox.cx} y={viewBox.cy} textAnchor="middle" dominantBaseline="middle">
          <tspan x={viewBox.cx} y={(viewBox.cy || 0) - 10} className="ln-chart-label-value">{amount(value)}</tspan>
          <tspan x={viewBox.cx} y={(viewBox.cy || 0) + 12} className="ln-chart-label-meta">/ {amount(ceiling)}</tspan>
          {label && <tspan x={viewBox.cx} y={(viewBox.cy || 0) + 30} className="ln-chart-label-meta">{label}</tspan>}
        </text> : null} />
      </Recharts.PolarRadiusAxis>
    </Recharts.RadialBarChart>
  </ChartContainer>
}
