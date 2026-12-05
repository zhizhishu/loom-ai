// Renders one compiled canvas bundle as a single self-contained HTML document.
//
// Adapted from RokBot `host/server/canvas-http.mjs` (MIT, revision f54f613): only
// the frame template, the inline-script escaping and the theme bootstrap are
// reused — the store, the HTTP routes, the 404 page and the CSP response headers
// stay behind, because a LOOM canvas is one file shared through the existing
// artifact page flow, not a hosted service. See UPSTREAM.md.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_CANVAS_TITLE = "未命名画布";

// The page carries its own strict policy so the file is offline even when it is
// opened outside the share frame. It mirrors the share frame's effective policy
// (`crates/loom-web/src/lib.rs`, `public_share_frame`); `frame-ancestors` and
// `sandbox` are omitted because a meta policy cannot express them, and the HTTP
// header still supplies the sandbox when the file is shared.
export const CANVAS_DOCUMENT_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline' data:",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "worker-src 'none'",
].join("; ");

export const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
// A bundle is inlined into a <script>; `</script` and `<!--` inside string literals must not end it.
export const inlineScript = (code) => String(code).replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--");

// Follows the system theme, or `?theme=dark|light` when a client passes its own.
const THEME_SCRIPT = `(function(){var q=/[?&]theme=(dark|light)\\b/.exec(location.search);var d=q?q[1]==='dark':matchMedia('(prefers-color-scheme: dark)').matches;document.documentElement.dataset.theme=d?'dark':'light';if(!q)matchMedia('(prefers-color-scheme: dark)').addEventListener('change',function(e){document.documentElement.dataset.theme=e.matches?'dark':'light'})})();`;

const BASE_CSS = `
html,body{margin:0;padding:0;background:var(--sand-bg-pane);color:var(--sand-text-primary);font:var(--text-body1);-webkit-font-smoothing:antialiased}
*{box-sizing:border-box}
`;

const FRAME_CSS = `
body{min-height:100vh}
#rk-canvas-error{margin:24px;padding:16px;border-radius:var(--radius-lg);background:var(--sand-bg-danger-secondary);color:var(--sand-text-danger-primary);font:var(--text-body2);white-space:pre-wrap}
`;

let tokensCss;
// The SDK draws with RokBot Sand tokens (`--sand-*`); the vendored tokens.css supplies them.
export function themeTokens() {
  tokensCss ??= readFileSync(join(here, "tokens.css"), "utf8");
  return tokensCss;
}

export function renderCanvasDocument({ title, bundle } = {}) {
  const name = escapeHtml(title || DEFAULT_CANVAS_TITLE);
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="${CANVAS_DOCUMENT_CSP}">
<title>${name}</title>
<style>${themeTokens()}${BASE_CSS}${FRAME_CSS}</style>
<script>${THEME_SCRIPT}</script>
</head><body><div id="root"></div>
<script>${inlineScript(bundle)}</script>
</body></html>`;
}

// A shallow regression guard for resource-loading constructs written directly in
// the document. It is NOT a proof that canvas JavaScript stays offline: a URL can
// be computed at runtime (or written as a JSX `src="https://…"` prop). The
// enforced boundary is CANVAS_DOCUMENT_CSP above plus the share frame sandbox.
// Plain links (`<a href>`) stay allowed, exactly like the upstream canvas contract.
const EXTERNAL_RESOURCES = [
  ["link element", /<link\b/i],
  ["external script", /<script\b[^>]*\ssrc\s*=/i],
  ["remote src", /\ssrc\s*=\s*["']?(?:https?:)?\/\//i],
  ["remote srcset", /\ssrcset\s*=\s*["']?(?:https?:)?\/\//i],
  ["remote css url()", /url\(\s*["']?(?:https?:)?\/\//i],
  ["css @import", /@import\b/i],
  ["iframe", /<iframe\b/i],
  ["embedded object", /<(?:object|embed)\b/i],
  ["remote poster", /\sposter\s*=\s*["']?(?:https?:)?\/\//i],
];

/**
 * `findExternalResources(html)` -> `[]` when the document is offline-only, or one
 * `{ kind, sample }` per offending construct. A static check of the emitted page;
 * it is a regression guard, not a sandbox.
 */
export function findExternalResources(html) {
  const text = String(html);
  const found = [];
  for (const [kind, pattern] of EXTERNAL_RESOURCES) {
    const match = pattern.exec(text);
    if (match) found.push({ kind, sample: match[0].slice(0, 60) });
  }
  return found;
}
