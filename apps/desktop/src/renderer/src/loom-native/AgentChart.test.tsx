// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AgentOpenUi, sortTableRows, tableRows, tabItems, toggleSort, type SortState } from './AgentOpenUi'

/**
 * Chart and report blocks, drawn from Mikka `components/workspace/agent-chart.tsx` +
 * `components/ui/chart.tsx` + `components/workspace/agent-report.tsx` (MIT, HEAD
 * a7d2d4c8932a09993ccf1daa88065df73b000746).
 *
 * Two seams, because the two kinds of block need different ones:
 * - Charts are drawn by Recharts 3.10.1, which learns its plot size from an effect
 *   (`ReportChartSize` → `dispatch(setChartSize)`) and measures tick labels through a hidden
 *   span. Under `renderToStaticMarkup` no effect runs, so every chart renders as an empty
 *   `.recharts-wrapper` — the SVG only exists after mount. They are therefore rendered into a
 *   real DOM here (`createRoot` + `act`, happy-dom) with the sizes stubbed below, which
 *   exercises the same Recharts code path the window uses.
 * - The report blocks are plain markup with no measurement, so `renderToStaticMarkup` still
 *   shows exactly what they draw.
 *
 * Neither seam is browser-interaction proof: a header click, a tab switch and reduced-motion
 * behaviour still need a real window (E3/lane run).
 */

/**
 * happy-dom has no layout engine: every rect is 0×0 and `ResizeObserver` never reports a size.
 * Recharts' ResponsiveContainer bails out entirely when `ResizeObserver` is undefined and takes
 * its first size from `getBoundingClientRect()`, and `getStringSize` measures tick text through
 * a hidden span. So: a silent observer to keep the measuring path alive, a plot-sized rect for
 * the chart container, and a glyph-sized rect for everything measured as text (reporting the
 * plot size for text would make Recharts drop ticks it thinks do not fit — e.g. the `A`/`B`
 * category labels, and a 0×0 rect would make them all vanish).
 */
const PLOT = { width: 320, height: 240 }
const GLYPH = { width: 24, height: 12 }
const box = (size: { width: number; height: number }): DOMRect => ({
  ...size, x: 0, y: 0, top: 0, left: 0, right: size.width, bottom: size.height, toJSON: () => size,
})

class SilentResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

Object.assign(globalThis, { ResizeObserver: SilentResizeObserver })
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
  return box(this.classList.contains('recharts-responsive-container') ? PLOT : GLYPH)
}
// Reduced motion, as the component's own `useReducedMotion` asks for: the charts then render at
// their final geometry instead of waiting for an enter animation, which keeps the markup stable.
window.matchMedia = ((query: string) => ({
  matches: query.includes('prefers-reduced-motion'),
  media: query,
  onchange: null,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
  dispatchEvent: () => false,
})) as unknown as typeof window.matchMedia

/** AgentMarkdown removes the fence before passing source to AgentOpenUi. */
const render = (source: string): string => renderToStaticMarkup(createElement(AgentOpenUi, { text: source }))

/** A chart needs a mounted DOM (see the file header), so this one is asynchronous. */
const renderChart = async (source: string): Promise<string> => {
  await import('./AgentChart')
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  await act(async () => { root.render(createElement(AgentOpenUi, { text: source })) })
  for (let i = 0; i < 40 && container.innerHTML.includes('role="status"'); i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  }
  const html = container.innerHTML
  await act(async () => { root.unmount() })
  container.remove()
  return html
}

/**
 * React's client renderer numbers `useId` per root and Recharts numbers its clip paths globally,
 * so two renders of the same chart differ only in those generated ids.
 */
const withoutGeneratedIds = (html: string): string => html
  .replace(/_r_[0-9a-z]+_/g, 'R')
  .replace(/recharts[0-9]+/g, 'RC')

const bar = 'root = BarChart(["Q1", "Q2", "Q3"], [{name: "Revenue", values: [12, 18, 9]}, {name: "Cost", values: [8, 9, 7]}], true, "k")'
const line = 'root = LineChart(["Mon", "Tue", "Wed"], [{name: "Visits", values: [120, 180, 150]}], "%")'
const area = 'root = AreaChart(["Mon", "Tue", "Wed"], [{name: "Organic", values: [12, 14, 18]}, {name: "Paid", values: [5, 6, 7]}])'
const donut = 'root = DonutChart([{name: "Direct", value: 42}, {name: "Search", value: 36, status: "success"}], "", "Total")'
const radial = 'root = RadialChart("Quota", 60, 100, "k")'

describe('the five chat charts draw real Recharts markup from the reply data', () => {
  it('draws a vertical and a horizontal bar chart with the theme series colour', async () => {
    const html = await renderChart('root = BarChart(["A", "B"], [{name: "Done", values: [3, 5]}])')
    expect(html).toContain('data-slot="chart"')
    expect(html).toContain('var(--ln-chart-1)')
    expect(html).toMatch(/<(?:rect|path)[^>]*class="[^"]*recharts-rectangle/)
    expect(html).toContain('>A<')
    expect(html).toContain('aria-label="Done"')
    // Vertical bars keep the fixed 15rem plot; horizontal rows grow with the row count (agent-chart.tsx:37-40).
    expect(html).toContain('ln-chart-h60')
    const horizontal = await renderChart(bar)
    expect(horizontal).toContain('ln-chart-h64')
    expect(horizontal).toContain('role="img"')
    expect(horizontal).toContain('aria-label="Revenue, Cost (k)"')
  })

  it('draws one monotone line per series with no dots', async () => {
    const html = await renderChart(line)
    expect(html).toContain('data-slot="chart"')
    expect(html).toMatch(/<path[^>]*class="[^"]*recharts-curve/)
    expect(html).toContain('stroke="var(--color-s0)"')
    expect(html).not.toMatch(/recharts-dot/)
    expect(html).toContain('%')
    expect(html).toContain('>Mon<')
  })

  it('stacks the area chart with one gradient per series, first series solid', async () => {
    const html = await renderChart(area)
    expect(html).toContain('data-slot="chart"')
    expect(html).toMatch(/<linearGradient[^>]*id="[^"]+-s0"/)
    expect(html).toMatch(/<linearGradient[^>]*id="[^"]+-s1"/)
    expect(html).toContain('fill="url(#')
    expect(html).toContain('var(--ln-chart-2)')
  })

  it('draws a donut with the total in the centre and status colour for an outcome slice', async () => {
    const html = await renderChart(donut)
    expect(html).toContain('data-slot="chart"')
    expect(html).toContain('var(--ln-chart-success)')
    expect(html).toContain('var(--ln-chart-1)')
    expect(html).toContain('>78<')
    expect(html).toContain('>Total<')
    expect(html).toMatch(/<path[^>]*class="[^"]*recharts-sector/)
  })

  it('draws a progress ring with used and limit, clamped to the limit', async () => {
    const html = await renderChart(radial)
    expect(html).toContain('data-slot="chart"')
    expect(html).toContain('var(--ln-chart-1)')
    expect(html).toContain('>60k<')
    expect(html).toContain('>Quota<')
    expect(await renderChart('root = RadialChart("Quota", 400, 100)')).toContain('>100<')
  })

  it('draws a plain pie from the same renderer, and a radial bar under its other name', async () => {
    const pie = await renderChart('root = PieChart([{name: "Direct", value: 42}, {name: "Search", value: 36}], false, "", "Total")')
    expect(pie).toContain('data-slot="chart"')
    expect(pie).toContain('var(--ln-chart-1)')
    expect(pie).toMatch(/<path[^>]*class="[^"]*recharts-sector/)
    // No ring and no centre figure on a plain pie; the donut keeps both.
    expect(await renderChart(donut)).toContain('>78<')
    expect(withoutGeneratedIds(await renderChart('root = RadialBarChart("Quota", 60, 100, "k")')))
      .toBe(withoutGeneratedIds(await renderChart(radial)))
  })

  it('draws a metric whose precision would make Intl.NumberFormat throw', () => {
    expect(() => render('root = BeStat("A", 1, "", -5)')).not.toThrow()
    expect(() => render('root = BeStat("A", 1, "", 99)')).not.toThrow()
    expect(render('root = BeStat("A", 1.23456, "", 99)')).toContain('1.2346')
    expect(render('root = BeStat("A", 1.6, "", -5)')).toContain('2')
  })

  it('draws a chart the schema would reject instead of throwing', async () => {
    // A ragged series, a non-numeric value and an empty slice list: upstream keeps drawing (agent-chart.tsx:18).
    for (const source of [
      'root = BarChart(["A", "B"], [{name: "S", values: [1]}])',
      'root = LineChart(["A"], [{name: "S", values: ["x"]}], "")',
      'root = DonutChart([])',
      'root = RadialChart("Q", 5, 0)',
      'root = AreaChart([], [])',
    ]) expect(await renderChart(source)).toEqual(expect.any(String))
    expect(await renderChart('root = BarChart(["A", "B"], [{name: "S", values: [1]}])')).toContain('data-slot="chart"')
  })
})

describe('the report blocks', () => {
  it('draws a table that sorts by every column, numbers right-aligned', () => {
    const html = render('root = BeTable(["Team", "Done"], [["Design", 3], ["Build", 5]])')
    expect(html).toContain('role="region"')
    expect(html).toContain('aria-label="数据表格"')
    expect(html).toContain('aria-sort="none"')
    expect(html).toContain('title="按Done排序"')
    expect(html).toContain('<td data-align="right">5</td>')
    expect(html).toContain('<td data-align="left">Design</td>')
    expect(render('root = DataTable(["Team"], [])')).toContain('没有数据')
  })

  it('keeps upstream\'s sort cycle as a pure seam: new column asc, then desc, then none', () => {
    let sort: SortState | null = toggleSort(null, 1)
    expect(sort).toEqual({ column: 1, direction: 'asc' })
    sort = toggleSort(sort, 1)
    expect(sort).toEqual({ column: 1, direction: 'desc' })
    expect(toggleSort(sort, 1)).toBeNull()
    expect(toggleSort({ column: 0, direction: 'desc' }, 2)).toEqual({ column: 2, direction: 'asc' })
    expect(tableRows([['a', 1, true], ['b']])).toEqual([{ c0: 'a', c1: 1, c2: '' }, { c0: 'b' }])
    const rows = tableRows([['b', 2], ['a', 10]])
    expect(sortTableRows(rows, { column: 0, direction: 'asc' }).map(row => row.c0)).toEqual(['a', 'b'])
    expect(sortTableRows(rows, { column: 1, direction: 'asc' }).map(row => row.c1)).toEqual([2, 10])
    expect(sortTableRows(rows, { column: 1, direction: 'desc' }).map(row => row.c1)).toEqual([10, 2])
  })

  it('draws tabs with the first pane open and the second still in the list', () => {
    const html = render('root = BeTabs([{title: "Overview", children: [TextContent("First pane")]}, {title: "Detail", children: [TextContent("Second pane")]}])')
    expect(html).toContain('role="tablist"')
    expect(html).toContain('aria-label="标签页"')
    expect(html).toContain('aria-selected="true"')
    expect(html).toContain('First pane')
    expect(html).toContain('Detail')
    expect(html).not.toContain('Second pane')
  })

  it('draws a callout by variant and announces warnings as alerts', () => {
    const warning = render('root = BeAlert("Sample data", "Figures below are illustrative.", "warning")')
    expect(warning).toContain('data-variant="warning"')
    expect(warning).toContain('role="alert"')
    expect(warning).toContain('Figures below are illustrative.')
    const info = render('root = Callout("Note", "Detail", "info")')
    expect(info).toContain('role="status"')
    expect(info).toContain('data-variant="info"')
    expect(render('root = BeAlert("Note", "Detail", "loud")')).toContain('data-variant="default"')
  })

  it('draws a metric card with its unit and keeps the saved-reply class', async () => {
    const html = render('root = BeStat("已完成", 3, "项")')
    // AgentOpenUi.test.tsx asserts this class and the words; the native metric keeps both.
    expect(html).toContain('ln-openui-plain')
    expect(html).toContain('已完成')
    expect(html).toContain('项')
    expect(render('root = MetricCard("Budget", 12.5, "%", 1)')).toContain('12.5%')
    // The progress ring is a Recharts radial chart (AgentOpenUi:116), so its centre figure needs
    // the mounted seam like the charts above; a static render has no ring and no label.
    expect(await renderChart('root = ShadcnProgress("Quota", 60)')).toContain('>60%<')
  })

  it('draws a badge from a current or a retired tone name', () => {
    expect(render('root = Tag("Done", null, "sm", "success")')).toContain('data-tone="success"')
    expect(render('root = ShadcnBadge("Late", "destructive")')).toContain('data-tone="destructive"')
    expect(render('root = ReuiBadge("Done", "success-light")')).toContain('data-tone="success"')
    expect(render('root = BeBadge("Review", "info")')).toContain('data-tone="info"')
    expect(render('root = Badge("Late", "loud")')).toContain('data-tone="neutral"')
  })

  it('draws the retired card names as the card, as upstream\'s legacy renderers do', () => {
    expect(render('root = ShadcnCard("Card", [TextContent("Body")], "Note")')).toContain('<h3>Card</h3>')
    expect(render('root = ReuiFrame("Frame", [TextContent("Body")])')).toContain('Body')
    expect(render('root = ShadcnTable(["Name"], [["a"]])')).toContain('role="region"')
    expect(render('root = ShadcnTabs([{title: "First tab", children: [TextContent("First pane")]}])')).toContain('First pane')
  })

  it('leaves the reply parts this round did not change exactly as they were', () => {
    const html = render('root = Stack([TextContent("前言"), BeCard("标题", [TextContent("内容")], "说明"), BeButton("继续", "继续了解")])')
    expect(html).toContain('前言')
    expect(html).toContain('<h3>标题</h3>')
    expect(html).toContain('ln-openui-button-face')
    expect(render('root = Stack([TextContent("A"), Separator(), TextContent("B")])')).toContain('role="separator"')
  })
})
