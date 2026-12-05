# Canvas SDK reference

Everything below is exported by `loom/canvas`. The prose is adapted from RokBot's
`canvas-sdk/guide.mjs` (MIT); the code lives in `scripts/loom-canvas/canvas-sdk/`.

## Layout

| Component | Props |
| --- | --- |
| `Page` | `title?`, `subtitle?` — use as the root |
| `Stack` | `gap` (default 12) |
| `Row` | `gap`, `align` (`start`/`center`/`end`/`stretch`), `justify`, `wrap` |
| `Grid` | `columns: number \| "1fr 2fr"`, `gap`, `align` |
| `Divider` | — |
| `Spacer` | — |

## Typography

- `H1`, `H2`, `H3`.
- `Text { tone: primary|secondary|tertiary|quaternary, size: body|small, weight: normal|medium|semibold|bold, italic, truncate, as }`.
- `Code` — inline; a multi-line string renders as a block.
- `Link { href }` — opens in a new tab.
- String children of `Text`, `H1`, `H2`, `H3`, `CardBody` and `Callout` support
  `` `code` ``, `[label](url)` and `**bold**`.

## Surfaces

| Component | Props |
| --- | --- |
| `Card` | `variant: default\|borderless`, `size: base\|lg`, `collapsible`, `defaultOpen`, `stickyHeader` |
| `CardHeader` | `trailing` (label text) — children are plain text |
| `CardBody` | children |
| `Callout` | `tone: info\|success\|warning\|danger\|neutral`, `title`, `icon` |
| `Pill` | `active`, `size: sm\|md`, `onClick`, `leadingContent`, `keyboardHint` |
| `Stat` | `value`, `label`, `tone: success\|danger\|warning\|info` |
| `CollapsibleSection` | `title`, `count`, `leading`, `trailing`, `defaultOpen` |
| `Swatch` | `color` (category name) |
| `UsageBar` | `segments: [{ id, value, color? }]`, `total`, `topLeftLabel`, `topRightLabel` |
| `TodoList` / `TodoListCard` | `todos: [{ id, content, status: pending\|in_progress\|completed\|cancelled }]` |
| `DiffView` | `lines: [{ type: added\|removed\|unchanged, content, lineNumber? }]` |
| `DiffStats` | `additions`, `deletions` |

## Data and charts

- `Table { headers: string[], rows: ReactNode[][], columnAlign?: (left|center|right)[], rowTone?, framed?, striped?, stickyHeader?, emptyMessage? }`.
- `BarChart { categories, series: [{ name, data, tone? }], stacked?, horizontal?, normalized?, height?, valuePrefix?, valueSuffix?, referenceLines?: [{ value, label?, tone? }], beginAtZero?, yMin?, yMax?, showValues? }`.
- `LineChart` — same `categories`/`series`, plus `fill?`, `showValues?`, `showHoverGuide?`.
- `PieChart { data: [{ label, value, tone? }], donut?, size? }`.
- `computeDAGLayout({ nodes: [{ id }], edges: [{ from, to }], direction?, nodeWidth?, nodeHeight?, rankGap?, nodeGap?, padding? })`
  returns `{ nodes: [{ id, x, y, rank, order }], edges: [{ from, to, sourceX, sourceY, targetX, targetY, isBackEdge }], ranks, direction, width, height }`.

Charts measure their own width with a `ResizeObserver`, so give them a width by
placing them in `Page`/`Stack`/`CardBody`, not inside a zero-width flex child.

## Forms

`onChange` receives the value, not the DOM event. Every control works controlled
(`value`/`checked` set) or uncontrolled.

| Component | Props |
| --- | --- |
| `Button` | `variant: primary\|secondary\|ghost`, `onClick`, `disabled` |
| `IconButton` | `title`, `onClick`, `variant: default\|circle`, `size: sm\|md` |
| `TextInput` | `value`, `onChange`, `placeholder`, `type`, `disabled` |
| `TextArea` | `value`, `onChange`, `rows`, auto-grows unless `style.height` is set |
| `Select` | `value`, `onChange`, `options: [{ value, label, disabled? }]`, `placeholder` |
| `Toggle` | `checked`, `onChange`, `size: sm\|md`, `disabled` |
| `Checkbox` | `checked`, `onChange`, `label`, `disabled` |

## Hooks

- `useState`, `useMemo`, `useEffect`, `useRef`, `useCallback`, `useReducer`, `Fragment` — re-exported from React.
- `useCanvasState(key, defaultValue)` — `useState` kept per canvas under a unique key; the
  value survives re-renders while the page is open.
- `useHostTheme()` — theme-following tokens; see below.
- `useCanvasAction()` — a no-op that logs an ignored host action. Do not rely on it for
  behaviour; canvas state is local.

## Tokens

- `canvasTokens` / `canvasTokensLight` — concrete light/dark values:
  `text.{primary,secondary,tertiary,quaternary,link,onAccent}`, `bg.{editor,chrome,elevated}`,
  `fill.{primary…quaternary}`, `stroke.{primary,secondary,tertiary,focused}`,
  `accent.{primary,control,controlHover}`, `diff.*`, `category.{gray,purple,green,yellow,cyan,pink,blue,orange,red}`,
  `chart.sequence`.
- `canvasPaletteDark` / `canvasPaletteLight` (`canvasPaletteGrokDark`/`Light` are aliases),
  `categoryPaletteDark` / `categoryPaletteLight`, `chartPalette`, `chartColorSequence`,
  `usageColorSequence`, `colorPalette`.
- `canvasTypography`, `canvasSpacing`, `canvasRadius`, `mergeStyle(a, b)`.

Prefer `useHostTheme()` values (they follow dark/light mode) over hardcoded hex, and
use the token names rather than inventing colours.
