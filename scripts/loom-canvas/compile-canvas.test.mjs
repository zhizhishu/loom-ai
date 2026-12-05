// Unit tests for the LOOM offline canvas compiler.
//
// Run with: node --test scripts/loom-canvas/compile-canvas.test.mjs
// Every temporary file lives under this directory's own .tmp/ and is removed again.
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { compileCanvas } from "./canvas-compile.mjs";
import { CANVAS_DOCUMENT_CSP, findExternalResources, renderCanvasDocument } from "./canvas-html.mjs";
import { computeDAGLayout } from "./canvas-sdk/dag.js";
import { canvasTokens, chartColorSequence } from "./canvas-sdk/theme.js";

const here = dirname(fileURLToPath(import.meta.url));
const TMP_ROOT = join(here, ".tmp");
const CLI = join(here, "compile-canvas.mjs");

const CHARTS = `
import { Page, BarChart, LineChart, PieChart, useCanvasState } from "loom/canvas";

const weeks = ["W1", "W2", "W3", "W4"];
const series = [{ name: "订单", data: [12, 18, 9, 21] }, { name: "退款", data: [2, 3, 1, 4] }];

export default function Canvas() {
  const [range] = useCanvasState("range", "4w");
  return (
    <Page title="每周订单" subtitle={"区间 " + range}>
      <BarChart categories={weeks} series={series} valueSuffix=" 单" />
      <LineChart categories={weeks} series={series} valueSuffix=" 单" fill />
      <PieChart data={[{ label: "退货", value: 3 }, { label: "换货", value: 1 }]} donut />
    </Page>
  );
}
`;

const TABLE = `
import { Page, H2, Table } from "loom/canvas";

const rows = [["登录", 128, "0.4%"], ["下单", 96, "1.1%"], ["支付", 61, "2.0%"]];

export default function Canvas() {
  return (
    <Page title="漏斗">
      <H2>按步骤</H2>
      <Table headers={["步骤", "人数", "流失"]} rows={rows} columnAlign={["left", "right", "right"]} striped />
    </Page>
  );
}
`;

const DAG = `
import { Page, Text, computeDAGLayout } from "loom/canvas";

const layout = computeDAGLayout({
  nodes: [{ id: "a" }, { id: "b" }, { id: "c" }],
  edges: [{ from: "a", to: "b" }, { from: "a", to: "c" }],
});

export default function Canvas() {
  return (
    <Page title="任务流程">
      <svg width={layout.width} height={layout.height} role="img">
        {layout.edges.map((edge, index) => (
          <line key={index} x1={edge.sourceX} y1={edge.sourceY} x2={edge.targetX} y2={edge.targetY} stroke="currentColor" />
        ))}
        {layout.nodes.map((node) => (
          <rect key={node.id} x={node.x} y={node.y} width={160} height={40} rx={6} fill="none" stroke="currentColor" />
        ))}
      </svg>
      <Text tone="secondary">节点 {layout.nodes.length} 个，方向 {layout.direction}</Text>
    </Page>
  );
}
`;

const FORMS = `
import { Page, Stack, Row, Button, TextInput, TextArea, Select, Toggle, Checkbox, useState, useCanvasState } from "loom/canvas";

export default function Canvas() {
  const [name, setName] = useState("");
  const [enabled, setEnabled] = useCanvasState("enabled", true);
  return (
    <Page title="设置">
      <Stack>
        <TextInput value={name} onChange={setName} placeholder="名称" />
        <TextArea value={name} onChange={setName} rows={2} />
        <Select value="a" onChange={() => {}} options={[{ value: "a", label: "A" }, { value: "b", label: "B" }]} />
        <Row>
          <Toggle checked={enabled} onChange={setEnabled} />
          <Checkbox checked={enabled} onChange={setEnabled} label="启用" />
        </Row>
        <Button variant="primary" onClick={() => {}}>保存</Button>
      </Stack>
    </Page>
  );
}
`;

async function withTmp(run) {
  await mkdir(TMP_ROOT, { recursive: true });
  const directory = await mkdtemp(join(TMP_ROOT, "case-"));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function runCli(args) {
  return new Promise((settle) => {
    execFile(process.execPath, [CLI, ...args], { cwd: join(here, "..", "..") }, (error, stdout, stderr) => {
      settle({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr });
    });
  });
}

async function assertCompiles(source, label) {
  const compiled = await compileCanvas(source);
  assert.equal(compiled.ok, true, `${label} should compile: ${compiled.detail ?? ""}`);
  assert.ok(compiled.code.length > 1000, `${label} bundle should contain the React runtime and SDK`);
  const html = renderCanvasDocument({ title: label, bundle: compiled.code });
  assert.deepEqual(findExternalResources(html), [], `${label} must not reference external resources`);
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<div id="root"><\/div>/);
  assert.equal((html.match(/<style>/g) ?? []).length, 1, "all styles are inline in one block");
  assert.ok(html.includes("prefers-color-scheme: dark"), "the theme bootstrap follows the system theme");
  assert.ok(html.endsWith("</script>\n</body></html>"), "one inlined bundle closes the document");
  assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="${CANVAS_DOCUMENT_CSP}">`), "the page carries its own offline policy");
  assert.ok(!/<link\b/i.test(html), "no <link> elements");
  assert.ok(!/<script\b[^>]*\ssrc\s*=/i.test(html), "no external scripts");
  assert.ok(!/@import\b/i.test(html), "no css imports");
  assert.ok(!/url\(\s*["']?(?:https?:)?\/\//i.test(html), "no remote css urls");
  return { compiled, html };
}

test("charts canvas compiles to one self-contained page", async () => {
  const { html } = await assertCompiles(CHARTS, "charts");
  assert.match(html, /<title>charts<\/title>/);
});

test("table canvas compiles", async () => {
  await assertCompiles(TABLE, "table");
});

test("DAG canvas compiles", async () => {
  const { compiled } = await assertCompiles(DAG, "dag");
  assert.match(compiled.code, /computeDAGLayout|rankGap|sourceX/, "the DAG layout module is bundled");
});

test("forms canvas compiles", async () => {
  await assertCompiles(FORMS, "forms");
});

test("compiled bundle contains no eval and no Function constructor", async () => {
  const compiled = await compileCanvas(CHARTS);
  assert.equal(compiled.ok, true);
  assert.ok(!/\beval\s*\(/.test(compiled.code), "frame CSP has no 'unsafe-eval'");
  assert.ok(!/\bnew Function\s*\(/.test(compiled.code), "frame CSP has no 'unsafe-eval'");
});

test("a bare import is rejected as not self-contained", async () => {
  const compiled = await compileCanvas(`import _ from "lodash";\nexport default function Canvas() { return <div>{_.VERSION}</div>; }\n`);
  assert.equal(compiled.ok, false);
  assert.match(compiled.detail, /Cannot import "lodash"/);
  assert.match(compiled.detail, /loom\/canvas/);
});

test("a missing default export is rejected", async () => {
  const compiled = await compileCanvas(`export function Canvas() { return null; }\n`);
  assert.equal(compiled.ok, false);
  assert.match(compiled.detail, /export default/);
});

test("every documented canvas alias resolves to the same SDK", async () => {
  for (const specifier of ["loom/canvas", "rokbot/canvas", "cursor/canvas"]) {
    const compiled = await compileCanvas(`import { Page } from "${specifier}";\nexport default function Canvas() { return <Page title="别名" />; }\n`);
    assert.equal(compiled.ok, true, `${specifier} should resolve: ${compiled.detail ?? ""}`);
  }
});

test("titles and inline bundles cannot break the page", () => {
  const html = renderCanvasDocument({ title: `<b>&"'`, bundle: `var a = "</script><!--";` });
  assert.match(html, /<title>&lt;b&gt;&amp;&quot;&#39;<\/title>/);
  assert.ok(!html.includes(`</script><!--`), "an inline script must not end early");
  assert.match(html, /<\\\/script>/);
});

test("the document policy stays strict and offline", () => {
  const html = renderCanvasDocument({ title: "策略", bundle: "var a = 1;" });
  for (const directive of [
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
  ]) {
    assert.ok(CANVAS_DOCUMENT_CSP.includes(directive), `policy must contain ${directive}`);
  }
  // A meta policy cannot express these; the share frame header still applies them.
  assert.ok(!/sandbox/.test(CANVAS_DOCUMENT_CSP));
  assert.ok(!/frame-ancestors/.test(CANVAS_DOCUMENT_CSP));
  assert.ok(html.includes('content="default-src \'none\'; script-src \'unsafe-inline\''));
});

test("the resource guard flags loading constructs but allows plain links", () => {
  assert.deepEqual(findExternalResources(`<p>ok</p><a href="https://example.com">链接</a>`), []);
  assert.deepEqual(findExternalResources(`<link rel="stylesheet" href="/a.css">`).map((item) => item.kind), ["link element"]);
  assert.deepEqual(findExternalResources(`<script src="/a.js"></script>`).map((item) => item.kind), ["external script"]);
  assert.deepEqual(findExternalResources(`<img src="https://example.com/a.png">`).map((item) => item.kind), ["remote src"]);
  assert.deepEqual(findExternalResources(`<style>@import url("a.css");</style>`).map((item) => item.kind), ["css @import"]);
  assert.deepEqual(findExternalResources(`<img src="data:image/png;base64,AA">`), [], "inline data is allowed");
});

test("the DAG layout module produces stable ranks", () => {
  const layout = computeDAGLayout({ nodes: [{ id: "a" }, { id: "b" }, { id: "c" }], edges: [{ from: "a", to: "b" }, { from: "b", to: "c" }] });
  assert.equal(layout.nodes.length, 3);
  assert.equal(layout.edges.length, 2);
  assert.deepEqual(layout.nodes.map((node) => node.rank), [0, 1, 2]);
  assert.ok(layout.width > 0 && layout.height > 0);
});

test("the theme modules stay importable outside a browser", () => {
  assert.equal(typeof canvasTokens.text.primary, "string");
  assert.ok(chartColorSequence.length >= 8);
});

test("the CLI writes the page and reports failure with a line number", async () => {
  await withTmp(async (directory) => {
    const input = join(directory, "report.canvas.tsx");
    const output = join(directory, "report.html");
    await writeFile(input, TABLE, "utf8");
    const ok = await runCli(["--in", input, "--out", output, "--title", "离线报表"]);
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(ok.stdout, /canvas compiled:/);
    const html = await readFile(output, "utf8");
    assert.match(html, /<title>离线报表<\/title>/);
    assert.match(html, /<div id="root"><\/div>/);
    assert.deepEqual(findExternalResources(html), []);

    const broken = join(directory, "broken.canvas.tsx");
    await writeFile(broken, `import lodash from "lodash";\nexport default function Canvas() { return <div>{lodash.VERSION}</div>; }\n`, "utf8");
    const failed = await runCli(["--in", broken, "--out", join(directory, "broken.html")]);
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /did not compile|Cannot import/);

    const syntax = join(directory, "syntax.canvas.tsx");
    await writeFile(syntax, `import { Page } from "loom/canvas";\nexport default function Canvas() {\n  return <Page title="x"> oops;\n}\n`, "utf8");
    const located = await runCli(["--in", syntax, "--out", join(directory, "syntax.html")]);
    assert.equal(located.code, 1);
    assert.match(located.stderr, /\d+:\d+ /, "a syntax error is reported with line:column");
  });
});

test("the CLI prints the SDK guide for authors", async () => {
  const guide = await runCli(["--guide"]);
  assert.equal(guide.code, 0, guide.stderr);
  assert.match(guide.stdout, /loom\/canvas/);
  assert.match(guide.stdout, /export default function Canvas/);
});
