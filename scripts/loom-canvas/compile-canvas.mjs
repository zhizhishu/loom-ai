#!/usr/bin/env node
// LOOM canvas compiler CLI: one `.canvas.tsx` module in, one self-contained HTML out.
//
//   node scripts/loom-canvas/compile-canvas.mjs --in report.canvas.tsx --out report.html [--title "标题"]
//   node scripts/loom-canvas/compile-canvas.mjs --guide     # print the SDK guide for authors
//
// Offline by construction: esbuild bundles React, ReactDOM and the canvas SDK from
// the installed node_modules, every other bare import is a compile error, and the
// emitted page is checked for external resource references before it is written.
// The result is one file with inline styles and scripts, so it can be shared
// through the existing artifact page flow under `connect-src 'none'`.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { compileCanvas } from "./canvas-compile.mjs";
import { DEFAULT_CANVAS_TITLE, findExternalResources, renderCanvasDocument } from "./canvas-html.mjs";
import { CANVAS_SDK_GUIDE } from "./canvas-sdk/guide.mjs";

const USAGE = `Usage: node scripts/loom-canvas/compile-canvas.mjs --in <file.canvas.tsx> --out <file.html> [--title <title>]

  --in     canvas module to compile (a .canvas.tsx file)
  --out    HTML file to write (one self-contained page)
  --title  page title shown in the browser tab (default: the input file name)
  --guide  print the canvas SDK guide for authors and exit
  --help   print this usage and exit`;

function fail(message, { code = 1 } = {}) {
  console.error(message);
  process.exitCode = code;
  return code;
}

function defaultTitle(inputPath) {
  const name = basename(inputPath);
  const suffix = name.endsWith(".canvas.tsx") ? ".canvas.tsx" : extname(name);
  return name.slice(0, name.length - suffix.length) || DEFAULT_CANVAS_TITLE;
}

export async function compileFile({ input, output, title }) {
  const source = await readFile(input, "utf8");
  const compiled = await compileCanvas(source);
  if (!compiled.ok) {
    return { ok: false, message: `canvas did not compile: ${input}\n${compiled.detail}` };
  }
  const html = renderCanvasDocument({ title: title ?? defaultTitle(input), bundle: compiled.code });
  const external = findExternalResources(html);
  if (external.length > 0) {
    return {
      ok: false,
      message:
        `canvas is not self-contained: ${input}\n` +
        external.map((item) => `- ${item.kind}: ${item.sample}`).join("\n") +
        `\nA canvas loads nothing: inline data, data: URIs and plain links only.`,
    };
  }
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, html, "utf8");
  return { ok: true, message: `canvas compiled: ${output} (${Buffer.byteLength(html, "utf8")} bytes, title: ${title ?? defaultTitle(input)})` };
}

export async function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        in: { type: "string" },
        out: { type: "string" },
        title: { type: "string" },
        guide: { type: "boolean", default: false },
        help: { type: "boolean", default: false },
      },
      allowPositionals: false,
      strict: true,
    });
  } catch (error) {
    return fail(`${error.message}\n\n${USAGE}`, { code: 2 });
  }
  const { values } = parsed;
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (values.guide) {
    console.log(CANVAS_SDK_GUIDE);
    return 0;
  }
  if (!values.in || !values.out) {
    return fail(`--in and --out are both required.\n\n${USAGE}`, { code: 2 });
  }
  if (!values.in.endsWith(".canvas.tsx")) {
    console.error(`note: ${values.in} is not named *.canvas.tsx; the canvas convention uses that suffix.`);
  }
  try {
    const result = await compileFile({ input: resolve(values.in), output: resolve(values.out), title: values.title });
    if (!result.ok) return fail(result.message);
    console.log(result.message);
    return 0;
  } catch (error) {
    return fail(`canvas compile failed: ${error?.message ?? error}`);
  }
}

const invokedDirectly = process.argv[1] ? pathToFileURL(process.argv[1]).href === import.meta.url : false;
if (invokedDirectly) {
  await main();
}
