# LOOM canvas compiler — upstream mapping

The offline canvas compiler and its SDK are reused from RokBot (MIT). Nothing here
was reimplemented from a reading of the upstream; bodies were copied, then adapted
only where LOOM differs.

- Project: RokBot (`_artifacts/reference-repos/rokbot`)
- License: MIT (`LICENSE.rokbot` in this directory is the upstream license verbatim)
- Revision: `f54f613c13bdc2fe56c1d191f7e025ee89926981` (local disk HEAD; the
  reference directory's `LICENSE-UPSTREAM-NOTE.md` still names the older snapshot
  `165e1b6` and is not used as the revision of record)

## Mapping

| Upstream path | Local path | Reuse | Adaptations |
| --- | --- | --- | --- |
| `host/server/canvas-compile.mjs` | `canvas-compile.mjs` | copied, rewritten | SDK dir, canvas import aliases, virtual entry specifiers, importer path comparison, error wording, missing-dependency message |
| `host/server/canvas-sdk/index.jsx` | `canvas-sdk/index.jsx` | byte-identical | — |
| `host/server/canvas-sdk/mount.jsx` | `canvas-sdk/mount.jsx` | byte-identical | — |
| `host/server/canvas-sdk/theme.js` | `canvas-sdk/theme.js` | byte-identical | — |
| `host/server/canvas-sdk/hooks.js` | `canvas-sdk/hooks.js` | byte-identical | — |
| `host/server/canvas-sdk/ui.jsx` | `canvas-sdk/ui.jsx` | byte-identical | — |
| `host/server/canvas-sdk/forms.jsx` | `canvas-sdk/forms.jsx` | byte-identical | — |
| `host/server/canvas-sdk/charts.jsx` | `canvas-sdk/charts.jsx` | byte-identical | — |
| `host/server/canvas-sdk/extras.jsx` | `canvas-sdk/extras.jsx` | byte-identical | — |
| `host/server/canvas-sdk/dag.js` | `canvas-sdk/dag.js` | byte-identical | — |
| `host/server/canvas-sdk/guide.mjs` | `canvas-sdk/guide.mjs` | copied, rewritten | the two canvas import specifiers now say `loom/canvas` |
| `host/server/canvas-http.mjs` | `canvas-html.mjs` | extracted subset | only `renderCanvasFrame`, `inlineScript`, `escapeHtml`, the theme bootstrap and the frame/base CSS; the store, routes, 404 page, response headers and nonces are not ported |
| `host/server/public/tokens.css` | `tokens.css` | byte-identical | — |

Authored here (thin glue, no upstream counterpart): `compile-canvas.mjs` (CLI,
argument parsing, output writing, offline resource guard wiring),
`CANVAS_DOCUMENT_CSP` and the resource guard in `canvas-html.mjs`, and
`compile-canvas.test.mjs`.

## Deliberate differences

1. **No service, store or network.** RokBot serves canvases from a host with a
   token store, an in-app route and a public page. LOOM has no second server: the
   compiler emits one HTML file, which the existing artifact page flow shares and
   serves inside the `connect-src 'none'` sandbox frame
   (`crates/loom-web/src/lib.rs`, `public_share_frame`).
2. **Document-level policy.** The emitted page carries a `<meta
   http-equiv="Content-Security-Policy">` mirroring that frame policy, so the file
   stays offline when it is opened on its own as well. `sandbox` and
   `frame-ancestors` are not expressible in a meta policy; the HTTP header still
   enforces them when shared.
3. **Canvas aliases.** `loom/canvas`, `rokbot/canvas` and `cursor/canvas` (plus
   their `@`-scoped spellings) all resolve to the same SDK; the React packages
   (`react`, `react-dom` and their `jsx-runtime`, `jsx-dev-runtime` and `client`
   entrypoints) are the only other allowed bare imports.
4. **Dependency resolution.** Upstream shipped esbuild, React and ReactDOM inside
   its host image. Here the compiler resolves them through normal Node resolution
   from the release's own `node_modules` and prints one actionable error when they
   are missing; there is no fallback to any other checkout.

## Verify

```
node --check scripts/loom-canvas/canvas-compile.mjs
node --check scripts/loom-canvas/canvas-html.mjs
node --check scripts/loom-canvas/compile-canvas.mjs
node --test scripts/loom-canvas/compile-canvas.test.mjs
```

The tests bundle the SDK for real, so they need `esbuild`, `react` and
`react-dom` resolvable from the repository root; they write only under
`scripts/loom-canvas/.tmp/` and remove it again.
