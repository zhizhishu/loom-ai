# Authoring guide

## Page structure

```tsx
import { Page, H2, Text, Grid, Stat, Card, CardBody, Table } from "loom/canvas";

export default function Canvas() {
  return (
    <Page title="本周订单" subtitle="10 月 14 日至 10 月 20 日，全部渠道">
      <Grid columns={3}>
        <Stat value="812" label="订单数" />
        <Stat value="2.3%" label="退款率" tone="danger" />
        <Stat value="¥ 196,400" label="成交额" />
      </Grid>
      <H2>按渠道</H2>
      <Table headers={["渠道", "订单", "退款率"]} rows={[["直达", 512, "1.8%"], ["搜索", 300, "3.2%"]]} columnAlign={["left", "right", "right"]} />
      <Card>
        <CardBody>数据来源：订单库，截至 10 月 20 日 23:59。</CardBody>
      </Card>
    </Page>
  );
}
```

- `Page` is the root and owns the title, the subtitle (period, scope, unit) and the padding.
- Lead with a small `Grid` of `Stat`s: the reader should learn the answer before scrolling.
- Mix open sections (`H2` + content) with a few `Card`s; do not wrap every element in a card.
- One clear focal point per page. If the page needs two unrelated stories, it is two pages.
- Put the source and the as-of time in a `Text tone="secondary"` caption or a `Callout`, not in the title.

## Choosing a chart

| Data shape | Component |
| --- | --- |
| Compare categories, one or few series | `BarChart` |
| Parts of a whole for a handful of items | `PieChart` (`donut` when the total matters) |
| Change over time, continuous periods | `LineChart` (`fill` for a single series) |
| Two-level breakdown where the total matters | `BarChart stacked` or `normalized` |

- Title every chart with the metric and the unit (`H3` above it, or `CardHeader`).
- Pass `valueSuffix`/`valuePrefix` so axis ticks and labels carry units.
- Legends appear automatically for two or more series; do not build a second legend.
- `referenceLines` marks a target, budget or average; label it.
- Never render an empty chart, placeholder bars or sample numbers. Aggregate real data or say the data is missing.
- Keep categories readable: 6–12 bars, ticks every period for a line; aggregate finer data first.

## Tables

`Table` renders framed, tabular numbers and an empty state.

- First column = the row identity; align numbers right and text left with `columnAlign`.
- `rowTone` colours the first cell's status dot: `["success", "warning", "danger"]` etc.
- `striped` for long scans, `stickyHeader` for more than ~15 rows, `emptyMessage` for a real empty case.
- Cells accept nodes: `<Pill size="sm">已确认</Pill>`, `<DiffStats />`, `<Text tone="secondary">…</Text>`.

## Flow diagrams

`computeDAGLayout` gives layered coordinates; draw them with SVG and the theme tokens so
the diagram follows dark/light mode.

```tsx
import { Page, H2, computeDAGLayout, useHostTheme } from "loom/canvas";

const NODES = [{ id: "采集" }, { id: "清洗" }, { id: "入库" }, { id: "报表" }];
const EDGES = [{ from: "采集", to: "清洗" }, { from: "清洗", to: "入库" }, { from: "入库", to: "报表" }];

export default function Canvas() {
  const theme = useHostTheme();
  const layout = computeDAGLayout({ nodes: NODES, edges: EDGES, nodeWidth: 120, nodeHeight: 36 });
  return (
    <Page title="数据链路">
      <H2>处理步骤</H2>
      <svg width={layout.width} height={layout.height} role="img" aria-label="数据链路，四步">
        {layout.edges.map((edge, index) => (
          <line key={index} x1={edge.sourceX} y1={edge.sourceY} x2={edge.targetX} y2={edge.targetY} stroke={theme.stroke.secondary} strokeWidth={1.5} />
        ))}
        {layout.nodes.map((node) => (
          <g key={node.id}>
            <rect x={node.x} y={node.y} width={120} height={36} rx={8} fill={theme.bg.elevated} stroke={theme.stroke.primary} />
            <text x={node.x + 60} y={node.y + 23} textAnchor="middle" fontSize={13} fill={theme.text.primary}>{node.id}</text>
          </g>
        ))}
      </svg>
    </Page>
  );
}
```

- `direction: "horizontal"` for wide pages; default is vertical.
- Node ids are the labels here; wrap long labels with `truncate` or a shorter id plus a caption.
- Back edges are flagged (`isBackEdge`) when the graph has cycles; draw them dashed.

## Forms and state

```tsx
import { Page, Stack, Row, TextInput, Toggle, Button, useCanvasState, useState } from "loom/canvas";

export default function Canvas() {
  const [query, setQuery] = useState("");
  const [onlyFailed, setOnlyFailed] = useCanvasState("only-failed", false);
  return (
    <Page title="任务筛选">
      <Stack>
        <Row justify="space-between">
          <TextInput value={query} onChange={setQuery} placeholder="按名称筛选" />
          <Toggle checked={onlyFailed} onChange={setOnlyFailed} size="md" />
        </Row>
        <Button variant="primary" onClick={() => setQuery("")}>清除筛选</Button>
      </Stack>
    </Page>
  );
}
```

- `onChange` gives you the value; pass `setX` directly, never `e.target.value`.
- `useCanvasState` keys must be unique and stable (`"only-failed"`), not derived from render order.
- Forms are for exploring data already in the module; a canvas never submits anywhere.

## Visual rules

- Flat and calm: no gradients, no shadows, no emoji, no decorative icons.
- Colours come from `useHostTheme()` or the category palette; no hardcoded hex, no brand colours.
- Type scale is the SDK's: `H1` page title, `H2` section, `H3` chart title, `Text size="small"` captions.
- Numbers use the SDK's tabular figures; do not pad with spaces or manual separators.
- Keep the page within one screen of scrolling where possible; a canvas is a page, not a dashboard farm.

## Copy and accessibility

- Write all user-facing text in the user's language (Simplified Chinese by default).
- Say the unit, the period and the sample size next to the number they qualify.
- `IconButton` needs `title`; every `svg` needs `role="img"` and an `aria-label` when it carries meaning.
- Colour is never the only signal: pair a status dot with a `Pill` label or a `rowTone` plus text.
- Keep the data honest: no invented rows, no "示例" numbers, no silent rounding that changes the conclusion.
