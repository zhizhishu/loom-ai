---
name: loom-canvas
description: Use when the user wants a report, dashboard, explainer or status page delivered as one interactive offline canvas with charts, tables, flow diagrams or form controls. Keep using it while revising that canvas, fixing a compile error or preparing it for sharing. Exclude ordinary Markdown writing, slide decks, and edits to existing product screens.
---

# Loom Canvas

A canvas is one React module (`*.canvas.tsx`) that the offline compiler turns into a
single self-contained HTML file. The file loads nothing: its styles and scripts are
inline, so it can be shared through the existing artifact page flow and still render
inside the `connect-src 'none'` sandbox frame.

Write the canvas only when the user wants an interactive or visual result. For prose,
a plain Markdown answer, or a change to an existing product screen, answer directly.

## The canvas contract

- One file, one `export default function Canvas()` React component.
- Import from `loom/canvas` only (`rokbot/canvas` and `cursor/canvas` are accepted
  aliases). The only other permitted bare imports are the React packages: `react`,
  `react-dom` and their `jsx-runtime` / `jsx-dev-runtime` / `client` entrypoints. Every
  other bare import is a compile error on purpose.
- All data is inline in the module. No fetch, no WebSocket, no CDN, no external
  images or fonts; `data:` URIs and plain links are fine.
- Anything the user must see is in that one file: no companion JSON, no server, no
  lookup at view time.
- The page carries its own strict policy (`default-src 'none'`, `connect-src 'none'`)
  and the shared frame adds the `sandbox`. Do not try to work around it.

## Workflow

1. Decide the single question the page answers and the two or three numbers that carry
   it. Ask the user only if the data or the decision is genuinely missing.
2. Write `<name>.canvas.tsx` next to the material you are working from. Use
   [the SDK reference](references/sdk.md) for props and [the authoring guide](references/authoring.md)
   for structure, charts, tables, diagrams and forms.
3. Compile it:

   ```
   compiler=/opt/loom/scripts/loom-canvas/compile-canvas.mjs
   if [ ! -f "$compiler" ]; then compiler=scripts/loom-canvas/compile-canvas.mjs; fi
   node "$compiler" --in report.canvas.tsx --out report.html --title "本周订单"
   ```

   On the server the absolute compiler works from the task workspace. For the development fallback run from the repository root; the compiler bundles React, ReactDOM and
   the canvas SDK from the installed dependencies, with the network unused.
4. Check the reported size and open the page before delivering. A broken canvas is a
   failed canvas; do not hand over an uncompiled module.
5. Share only when the user asks for a link. The page must stay under 2 MB (the Core
   share limit) and is staged from the Run's private temp directory. Follow
   [compile and share](references/compile-and-share.md).

## Failure handling

| Symptom | Fix |
| --- | --- |
| `Cannot import "x"` | Replace the import with SDK components or inline data. |
| `export default` missing | Export the component default, not named only. |
| `line:column` syntax error | Read that line; JSX usually needs a closing tag or wrapping fragment. |
| `canvas is not self-contained` | Remove the `<link>`, remote `src`, `url(http…)` or `@import` the guard names. |
| Missing dependencies message | The checkout has no installed dependencies; do not install them yourself, report it. |

## References

| Need | Read |
| --- | --- |
| Component and hook props, tokens, layout algorithm | [SDK reference](references/sdk.md) |
| Page structure, chart choice, tables, DAG SVG, forms and state | [Authoring guide](references/authoring.md) |
| Compiler flags, offline rules, linking and troubleshooting | [Compile and share](references/compile-and-share.md) |
