# Compile and share

## Compile

Always run from the repository or release root, so `esbuild`, `react` and
`react-dom` resolve from that root's own installed dependencies:

```
node scripts/loom-canvas/compile-canvas.mjs --in report.canvas.tsx --out report.html --title "本周订单"
```

| Flag | Meaning |
| --- | --- |
| `--in` | the `*.canvas.tsx` module to compile |
| `--out` | the HTML file to write (one self-contained page) |
| `--title` | page title; defaults to the input file name without `.canvas.tsx` |
| `--guide` | print the SDK guide for authors and exit |
| `--help` | print usage and exit |

- Exit code `0` means the page was written; `1` means it did not compile (the message
  names the file, the `line:column` and esbuild's text) or the page was rejected; `2` means
  the arguments were wrong.
- The printed line reports the output path, the byte size and the title.
- A canvas whose name is not `*.canvas.tsx` still compiles, but a one-line note is printed;
  rename it instead of relying on that.

## What gets bundled

The compiler feeds your module through esbuild into one IIFE bundle containing React 19
(production), ReactDOM and `scripts/loom-canvas/canvas-sdk/`. It is not a build system for
the rest of the app: only this one entry point is bundled, and nothing is emitted besides
the HTML file.

- Allowed imports: `loom/canvas` (also `rokbot/canvas`, `cursor/canvas` and their
  `@`-scoped spellings), plus the React packages the SDK compiles against — `react`,
  `react-dom` and their `jsx-runtime`, `jsx-dev-runtime` and `client` entrypoints.
  Anything else fails compilation with `Cannot import "…"`.
- The bundle is capped at 4 MB, well above a normal canvas (a chart page is around 200 KB).
- No source map, no legal comments and no external chunk is written.

## Offline rules

The emitted page has inline `<style>` and `<script>` blocks only, and carries its own
policy in `<meta http-equiv="Content-Security-Policy">`:

```
default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' data:;
img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none';
form-action 'none'; base-uri 'none'; frame-src 'none'; object-src 'none'; worker-src 'none'
```

- The shared page is served inside a sandboxed frame with the same `connect-src 'none'`
  and a sandbox attribute; the header adds the parts a meta policy cannot express.
- Practical meaning: no fetch/XHR/WebSocket, no remote images or fonts, no forms that post,
  no popups. Inline data, `data:` URIs and ordinary links are fine.
- Before writing, the compiler also rejects a document that names a resource-loading
  construct (`<link>`, external `<script src>`, remote `src`/`srcset`/`poster`, `url(http…)`,
  `@import`, `<iframe>`, `<object>`/`<embed>`). This is a shallow static check for the
  obvious mistakes — the policy above, not the check, is what actually keeps the page
  offline. A URL computed at runtime will not be caught at compile time; do not write one.

## Deliver

- Report the output path and the size, and state that the page is a single offline file.
- Do not paste the whole compiled HTML into the conversation; it is a bundle, not a source.
- Keep the module and the HTML together so a later revision recompiles the same source.

## Share a link

Sharing goes through the existing artifact page flow, not a second server:

1. Compile the final `report.html`, then stage it inside the current Run's private temp
   directory (the share tool refuses any other location, symlinks and files above 2 MB).
2. Request the share with the staged absolute path, its SHA-256, its byte size, a title up
   to 200 characters and one expiry of `1d`, `7d`, `30d` or `never`:

   ```
   loom share-page request --input-file share.json
   ```

   with `share.json` holding `title`, `expiry`, `htmlPath`, `htmlSha256`, `byteSize`.
   Recompute the digest after the last compile: Core re-reads and re-hashes the staged
   file and refuses a mismatch. Run `loom share-page request --help` for the closed input.
3. Core returns the confirmation dialog text and a request id. The user approves it in the
   app; the model never supplies the confirmation.
4. After approval, `loom share-page confirm --input-file confirm.json` with `requestId`
   returns `shareId`, `urlPath` (`/s/<token>`) and `expiresAt`. The page renders at
   `/s/<token>/frame`. Use `loom share-page cancel` to drop a pending request.

Do not share unless the user asked for a link, and do not claim a link works before the
confirm call returned `urlPath`.

## Troubleshooting

| Message | Cause and fix |
| --- | --- |
| `Cannot resolve "esbuild" …` | The checkout has no installed dependencies. Report it; do not install anything. |
| `canvas did not compile: …` with `line:column` | Real syntax or type-shape error in the module; fix that line. |
| `The canvas must export default a React component` | Use `export default function Canvas()`, not a named-only export. |
| `canvas is not self-contained` | The listed construct loads something; inline it or delete it. |
| `The compiled canvas is too large` | Aggregate the data or move a long table to a second canvas. |
| Share: `the staged page must live inside this Run's temp root` | Stage the file in the Run's private temp directory, not in the workspace. |
| Share: `the staged page exceeds the share-page limit` | Keep the page under 2 MB; a normal canvas is about a tenth of that. |

## Verification

```
node --check scripts/loom-canvas/compile-canvas.mjs
node --test scripts/loom-canvas/compile-canvas.test.mjs
```

The tests bundle the SDK for real (charts, table, DAG, forms, rejected imports, offline
output) and write only under `scripts/loom-canvas/.tmp/`.
