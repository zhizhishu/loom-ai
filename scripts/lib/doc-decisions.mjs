/**
 * Current documentation and decision governance.
 *
 * 2026-12-05 clean break: `docs/versions/` and the one-time
 * `docs/decisions/ADR-MIGRATION-MANIFEST.json` are retired, and with them the
 * old numbered-ADR migration system. Nothing here walks version directories,
 * hashes historical ADR bodies, freezes "historical statuses", or compares a
 * Git base diff. The gate validates only what the repository still ships:
 *
 *   1. active documents exist, are non-empty and have exactly one title;
 *   2. required level-2 sections and explicit anchors are present;
 *   3. `CURRENT.md` records the five decided products with live authority links;
 *   4. `AUTHORITY-COVERAGE.md` routes current topics to exact authority anchors;
 *   5. `LEGACY-MAP.md` stays short retirement / Git-history guidance;
 *   6. retired carriers (`docs/versions/`, the migration manifest, numbered
 *      ADRs) cannot come back;
 *   7. every relative Markdown link and fragment in active docs resolves.
 *
 * Reading rules: the active document inventory comes from `git ls-files`; link
 * targets are checked against that tracked inventory (never by walking the
 * working tree), untracked/forbidden roots are refused, and enumeration fails
 * closed when Git is unavailable. Temp-fixture mode is explicit.
 *
 * The implementation is dependency-free on purpose (Node core only): the
 * previous gate needed `unified` + `yaml`, which tied the documentation gate to
 * the full JavaScript workspace install.
 */

import { execFileSync } from "node:child_process";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";

export const RETIRED_DOCUMENT_PREFIXES = ["docs/versions/"];
export const RETIRED_DOCUMENT_FILES = [
  "docs/decisions/ADR-MIGRATION-MANIFEST.json",
];
export const RETIRED_SOURCE_PREFIXES = ["docs/loom/archive/"];
export const DECISIONS_GATE_FLAG = "--require-base";

const CI_WORKFLOW_PATH = ".github/workflows/ci.yml";
const ALLOWED_LINK_PROTOCOLS = new Set(["http", "https", "mailto"]);
const MAX_RETIRED_SCAN_ENTRIES = 5000;

/** Current core model-context change records (no version traversal). */
const CONTEXT_CHANGE_DIRECTORY = "docs/development/context-changes/";
const CONTEXT_CHANGE_SECTIONS = ["变更前", "变更后", "明确不变", "二次确认", "验证"];
const CONTEXT_CHANGE_PLACEHOLDERS =
  /^(?:tbd|todo|unknown|none|n\/?a|placeholder|example|\u5f85\u5b9a|\u5f85\u8865|\u5360\u4f4d)$/i;
const CONTEXT_CHANGE_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?)?$/;

/** Untracked scratch roots that the gate must never enumerate or read. */
const FORBIDDEN_TARGET_PREFIXES = [
  "_artifacts/",
  "_worktrees/",
  ".env.loom-local/",
  "_secrets/",
  "node_modules/",
  "reference/",
  "archive/",
];

const DIRECTORY_SKIP_NAMES = new Set([
  ".git",
  "node_modules",
  "dist",
  "out",
  ".codex-worktrees",
  "prototypes",
]);

/** The five decided products. `CURRENT.md` must keep these keys stable. */
const DECIDED_PRODUCTS = [
  { id: "D1", key: "builtin-pi" },
  { id: "D2", key: "db-zero-migration" },
  { id: "D3", key: "retire-docs-versions" },
  { id: "D4", key: "loom-hard-cut" },
  { id: "D5", key: "multi-platform-validation" },
];

const AUTHORITY_ROOTS = new Map([
  ["Architecture", "docs/architecture/"],
  ["Contract", "docs/contracts/"],
  ["UI", "docs/ui/"],
  ["Development", "docs/development/"],
  ["Context", "CONTEXT.md"],
]);

const TOPIC_COVERAGE_HEADER = ["当前主题", "权威类型", "当前权威章节", "说明"];

const REQUIRED_DOCUMENTS = [
  { path: "README.md" },
  { path: "CONTEXT.md" },
  { path: "LOOM-IMPLEMENTATION.md" },
  {
    path: "docs/README.md",
    headings: ["从这里开始", "权威性与冲突处理"],
    crossLinks: ["docs/decisions/CURRENT.md", "docs/decisions/README.md"],
  },
  {
    path: "docs/decisions/CURRENT.md",
    headings: ["已决策产品与治理", "治理边界", "当前规范主题导航"],
    anchors: ["decided-products", "governance-boundary"],
    crossLinks: [
      "docs/decisions/README.md",
      "docs/decisions/AUTHORITY-COVERAGE.md",
      "docs/decisions/LEGACY-MAP.md",
    ],
    decidedProducts: true,
  },
  {
    path: "docs/decisions/README.md",
    headings: [
      "文档模型",
      "决定准入",
      "当前规范同步",
      "已退役的历史载体",
      "自动治理",
    ],
    crossLinks: [
      "docs/decisions/CURRENT.md",
      "docs/decisions/AUTHORITY-COVERAGE.md",
      "docs/decisions/LEGACY-MAP.md",
    ],
  },
  {
    path: "docs/decisions/AUTHORITY-COVERAGE.md",
    headings: ["当前主题覆盖"],
    topicCoverage: true,
  },
  {
    path: "docs/decisions/LEGACY-MAP.md",
    headings: ["退役与 Git 历史"],
    requiredText: ["docs/versions", "git log"],
  },
  {
    path: "docs/adr/README.md",
    crossLinks: ["docs/decisions/CURRENT.md", "docs/decisions/README.md"],
  },
  {
    path: "docs/loom/LOOM-ARCHITECTURE.md",
    headings: ["已拍板"],
    crossLinks: ["docs/loom/LOOM-HANDOFF.md", "docs/loom/LOOM-ACCEPTANCE.md"],
  },
  {
    path: "docs/loom/LOOM-HANDOFF.md",
    crossLinks: ["docs/loom/LOOM-ARCHITECTURE.md"],
  },
  {
    path: "docs/loom/LOOM-ACCEPTANCE.md",
    crossLinks: ["docs/loom/LOOM-ARCHITECTURE.md"],
  },
  {
    path: "docs/loom/README.md",
    crossLinks: ["docs/loom/LOOM-ARCHITECTURE.md", "docs/decisions/CURRENT.md"],
  },
  { path: "docs/architecture/README.md", architectureIndex: true },
  { path: "docs/contracts/README.md" },
  { path: "docs/ui/README.md" },
  { path: "docs/development/README.md" },
];

const PACKAGE_GATE_WIRING = [
  {
    name: "docs:check:version",
    includes: ["scripts/check-doc-version.mjs"],
    reason: "the active-document structure gate must stay wired",
  },
  {
    name: "docs:check:decisions",
    includes: ["scripts/check-doc-decisions.mjs"],
    reason: "the decision governance gate must stay wired",
  },
  {
    name: "docs:check:ci",
    includes: [
      "scripts/check-doc-version.mjs",
      "scripts/check-doc-decisions.mjs",
      DECISIONS_GATE_FLAG,
    ],
    reason: "CI must run one unified documentation gate over both scripts",
  },
  {
    name: "docs:test",
    includes: ["scripts/lib/doc-decisions.test.mjs"],
    reason: "the governance gate keeps its own regression suite",
  },
  {
    name: "docs:check",
    includes: ["docs:check:version", "docs:check:decisions"],
    reason: "the local documentation gate must run both scripts",
  },
  {
    name: "test",
    includes: ["pnpm docs:test", "pnpm docs:check"],
    reason: "the repository test entry point must keep the documentation gates",
  },
];

function diagnostic(rule, filePath, message, details = {}) {
  return { rule, path: filePath, message, ...details };
}

export function toRepoPath(repoRoot, filePath) {
  return path.relative(repoRoot, filePath).split(path.sep).join("/");
}

function blank(value) {
  return value.replace(/[^\n]/g, " ");
}

export function gfmSlug(value) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\-\s]/gu, "")
    .replace(/\s/g, "-");
}

function cleanHeadingText(raw) {
  return raw
    .replace(/\s+#+\s*$/, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, "$1")
    .replace(/<[^>]*>/g, "")
    .replace(/[*_~`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function fencedLines(text) {
  const lines = text.split("\n");
  const fenced = new Array(lines.length).fill(false);
  let open = null;
  for (const [index, line] of lines.entries()) {
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (open) {
      fenced[index] = true;
      if (fence && fence[1][0] === open[0] && fence[1].length >= open.length) {
        open = null;
      }
      continue;
    }
    if (fence) {
      open = fence[1];
      fenced[index] = true;
    }
  }
  return fenced;
}

function commentRanges(text) {
  const ranges = [];
  for (const match of text.matchAll(/<!--[\s\S]*?-->/g)) {
    ranges.push([match.index, match.index + match[0].length]);
  }
  return ranges;
}

function insideRanges(offset, ranges) {
  return ranges.some(([start, end]) => offset >= start && offset < end);
}

function blankInlineCode(line) {
  let result = "";
  let index = 0;
  while (index < line.length) {
    if (line[index] !== "`") {
      result += line[index];
      index += 1;
      continue;
    }
    let run = 1;
    while (line[index + run] === "`") run += 1;
    const ticks = line.slice(index, index + run);
    const close = line.indexOf(ticks, index + run);
    if (close < 0) {
      result += ticks;
      index += run;
      continue;
    }
    result += " ".repeat(close + run - index);
    index = close + run;
  }
  return result;
}

/** Blank fenced code, inline code and HTML comments; offsets are preserved. */
function maskedText(text) {
  const fenced = fencedLines(text);
  let masked = text
    .split("\n")
    .map((line, index) => (fenced[index] ? blank(line) : blankInlineCode(line)))
    .join("\n");
  for (const [start, end] of commentRanges(text)) {
    masked = masked.slice(0, start) + blank(masked.slice(start, end)) + masked.slice(end);
  }
  return masked;
}

/** Blank only fenced code and HTML comments; inline code stays readable. */
function maskedForLinks(text) {
  const fenced = fencedLines(text);
  let masked = text
    .split("\n")
    .map((line, index) => (fenced[index] ? blank(line) : line))
    .join("\n");
  for (const [start, end] of commentRanges(text)) {
    masked = masked.slice(0, start) + blank(masked.slice(start, end)) + masked.slice(end);
  }
  return masked;
}

function inlineCodeRanges(text) {
  const ranges = [];
  let lineStart = 0;
  for (const line of text.split("\n")) {
    let index = 0;
    while (index < line.length) {
      if (line[index] !== "`") {
        index += 1;
        continue;
      }
      let run = 1;
      while (line[index + run] === "`") run += 1;
      const ticks = line.slice(index, index + run);
      const close = line.indexOf(ticks, index + run);
      if (close < 0) {
        index += run;
        continue;
      }
      ranges.push([lineStart + index, lineStart + close + run]);
      index = close + run;
    }
    lineStart += line.length + 1;
  }
  return ranges;
}

export function parseHeadings(text) {
  const fenced = fencedLines(text);
  const comments = commentRanges(text);
  const headings = [];
  const counts = new Map();
  let offset = 0;
  for (const [index, line] of text.split("\n").entries()) {
    const lineOffset = offset;
    offset += line.length + 1;
    if (fenced[index] || insideRanges(lineOffset, comments)) continue;
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (!heading) continue;
    const label = cleanHeadingText(heading[2]);
    if (!label) continue;
    const base = gfmSlug(label);
    const count = counts.get(base) ?? 0;
    counts.set(base, count + 1);
    headings.push({
      depth: heading[1].length,
      text: label,
      slug: count === 0 ? base : `${base}-${count}`,
      line: index + 1,
    });
  }
  return headings;
}

/**
 * Anchors that GitHub actually exposes for a document: heading slugs plus
 * explicit `id=` / `<a name=>` attributes. Explicit anchors inside fenced code,
 * inline code or HTML comments are not anchors and are ignored.
 */
export function documentAnchors(text) {
  const anchors = new Set();
  for (const heading of parseHeadings(text)) anchors.add(heading.slug);
  const masked = maskedText(text);
  for (const match of masked.matchAll(/\bid=["']([^"']+)["']/gi)) {
    anchors.add(match[1].toLowerCase());
  }
  for (const match of masked.matchAll(/<a\s+name=["']([^"']+)["']/gi)) {
    anchors.add(match[1].toLowerCase());
  }
  return anchors;
}

/** Exact lowercase anchor equality; `#foobar` never matches `#foo-bar`. */
export function anchorMatches(anchors, fragment) {
  return anchors.has(fragment.toLowerCase());
}

export function splitFrontMatter(text) {
  const normalized = text.replace(/\r\n?/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!match) return { data: {}, body: normalized };
  const data = {};
  for (const line of match[1].split("\n")) {
    if (!line.trim() || /^\s/.test(line) || line.trim().startsWith("-")) continue;
    const field = line.match(/^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/);
    if (!field) continue;
    data[field[1]] = field[2].replace(/^(['"])(.*)\1$/, "$2").trim();
  }
  return { data, body: normalized.slice(match[0].length) };
}

function hasLinkLabel(masked, closeBracketIndex) {
  let depth = 0;
  const stop = Math.max(0, closeBracketIndex - 500);
  for (let index = closeBracketIndex; index >= stop; index -= 1) {
    const character = masked[index];
    if (character === "]") depth += 1;
    else if (character === "[") {
      depth -= 1;
      if (depth === 0) return true;
    }
  }
  return false;
}

/** Parse a destination after `](`, honouring balanced parentheses and <> form. */
function parseDestination(masked, start) {
  let cursor = start;
  while (cursor < masked.length && /\s/.test(masked[cursor])) cursor += 1;
  if (masked[cursor] === "<") {
    const close = masked.indexOf(">", cursor);
    if (close < 0) return null;
    return masked.slice(cursor + 1, close);
  }
  let depth = 0;
  let end = cursor;
  while (end < masked.length) {
    const character = masked[end];
    if (character === "\\") {
      end += 2;
      continue;
    }
    if (character === "(") {
      depth += 1;
      end += 1;
      continue;
    }
    if (character === ")") {
      if (depth === 0) break;
      depth -= 1;
      end += 1;
      continue;
    }
    if (/\s/.test(character) && depth === 0) break;
    end += 1;
  }
  if (end === cursor) return null;
  return masked.slice(cursor, end);
}

export function parseMarkdownLinks(text) {
  const masked = maskedForLinks(text);
  const code = inlineCodeRanges(masked);
  const lineOf = (offset) => masked.slice(0, offset).split("\n").length;
  const links = [];

  for (const match of masked.matchAll(/\]\(/g)) {
    const bracketIndex = match.index;
    if (insideRanges(bracketIndex, code)) continue;
    if (!hasLinkLabel(masked, bracketIndex)) continue;
    const url = parseDestination(masked, bracketIndex + 2);
    if (url === null) continue;
    links.push({ url, line: lineOf(bracketIndex) });
  }

  for (const match of masked.matchAll(/^ {0,3}\[([^\]]+)\]:\s*(<[^>\n]*>|\S+)/gm)) {
    if (insideRanges(match.index, code)) continue;
    links.push({
      url: match[2].replace(/^<(.*)>$/, "$1"),
      line: lineOf(match.index),
    });
  }

  return links;
}

function splitLocalUrl(rawUrl) {
  const hashIndex = rawUrl.indexOf("#");
  const queryIndex = rawUrl.indexOf("?");
  const cuts = [hashIndex, queryIndex].filter((value) => value >= 0);
  const end = cuts.length ? Math.min(...cuts) : rawUrl.length;
  return {
    pathname: rawUrl.slice(0, end),
    fragment: hashIndex >= 0 ? rawUrl.slice(hashIndex + 1) : "",
  };
}

function retiredReason(repoRelativePath) {
  for (const prefix of RETIRED_DOCUMENT_PREFIXES) {
    if (
      repoRelativePath === prefix.slice(0, -1) ||
      repoRelativePath.startsWith(prefix)
    ) {
      return `${prefix} is retired; the history lives in Git`;
    }
  }
  if (RETIRED_DOCUMENT_FILES.includes(repoRelativePath)) {
    return `${repoRelativePath} was a one-time migration carrier and is retired`;
  }
  if (/^docs\/adr\/\d{4}-.*\.md$/.test(repoRelativePath)) {
    return "numbered ADRs are retired";
  }
  return null;
}

function isForbiddenTarget(repoRelativePath) {
  const [head, ...rest] = repoRelativePath.split("/");
  return rest.length > 0 && FORBIDDEN_TARGET_PREFIXES.includes(`${head}/`);
}

async function pathExistsExact(repoRoot, absolutePath, cache = new Map()) {
  const relative = path.relative(repoRoot, absolutePath);
  if (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false;
  if (relative && isForbiddenTarget(relative.split(path.sep).join("/"))) return false;
  let cursor = repoRoot;
  for (const component of relative.split(path.sep).filter(Boolean)) {
    if (DIRECTORY_SKIP_NAMES.has(component)) return false;
    let entries = cache.get(cursor);
    if (!entries) {
      try {
        entries = new Set(await readdir(cursor));
      } catch {
        return false;
      }
      cache.set(cursor, entries);
    }
    if (!entries.has(component)) return false;
    cursor = path.join(cursor, component);
  }
  try {
    await lstat(cursor);
    return true;
  } catch {
    return false;
  }
}

async function readTextFile(absolutePath) {
  return (await readFile(absolutePath, "utf8")).replace(/^\uFEFF/, "");
}

function git(repoRoot, args) {
  return execFileSync("git", ["-C", repoRoot, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

function sameDirectory(left, right) {
  const normalize = (value) => {
    const resolved = path.resolve(value).split(path.sep).join("/");
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

/** Tracked files and their ancestor directories, or null outside Git. */
function buildInventory(repoRoot) {
  let topLevel;
  try {
    topLevel = git(repoRoot, ["rev-parse", "--show-toplevel"]).trim();
  } catch {
    return null;
  }
  if (!topLevel || !sameDirectory(topLevel, repoRoot)) return null;
  let output;
  try {
    output = git(repoRoot, ["ls-files", "-z"]);
  } catch {
    return null;
  }
  const files = new Set();
  const dirs = new Set([""]);
  for (const entry of output.split("\0")) {
    if (!entry) continue;
    files.add(entry);
    let directory = path.posix.dirname(entry);
    while (directory && directory !== "." && !dirs.has(directory)) {
      dirs.add(directory);
      directory = path.posix.dirname(directory);
    }
  }
  return { files, dirs };
}

async function loadIndex(repoRoot, { mode = "auto", index = null } = {}) {
  if (index) return { ...index, diagnostics: [] };
  if (mode === "fixture") {
    return { inventory: null, diagnostics: [], failClosed: false };
  }
  const inventory = buildInventory(repoRoot);
  if (inventory) return { inventory, diagnostics: [], failClosed: false };
  return {
    inventory: null,
    diagnostics: [
      diagnostic(
        "DOC_GIT_INVENTORY",
        "<repository>",
        "Unable to read the tracked file inventory with git; refusing to scan the working tree",
      ),
    ],
    failClosed: true,
  };
}

async function listMarkdownFiles(directory) {
  const files = [];
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return files;
    throw error;
  }
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (DIRECTORY_SKIP_NAMES.has(entry.name)) continue;
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await listMarkdownFiles(entryPath)));
    else if (entry.isFile() && entry.name.endsWith(".md")) files.push(entryPath);
  }
  return files;
}

function isRetiredSource(repoRelativePath) {
  return RETIRED_SOURCE_PREFIXES.some((prefix) => repoRelativePath.startsWith(prefix));
}

function isRetiredDocumentPath(repoRelativePath) {
  return RETIRED_DOCUMENT_PREFIXES.some((prefix) =>
    repoRelativePath.startsWith(prefix),
  );
}

function isActiveSource(repoRelativePath) {
  if (!repoRelativePath.endsWith(".md")) return false;
  if (isRetiredSource(repoRelativePath)) return false;
  if (isRetiredDocumentPath(repoRelativePath)) return false;
  return (
    repoRelativePath === "README.md" ||
    repoRelativePath === "CONTEXT.md" ||
    repoRelativePath === "LOOM-IMPLEMENTATION.md" ||
    repoRelativePath.startsWith("docs/") ||
    repoRelativePath.startsWith("skills/")
  );
}

/**
 * Active Markdown inventory.
 *
 * `auto` (production) only trusts `git ls-files` and fails closed otherwise.
 * `fixture` is the explicit temp-directory mode used by the gate's own tests;
 * even then only `docs/`, `skills/` and the two root routing files are visited.
 */
export async function collectActiveMarkdownFiles(
  repoRoot,
  { mode = "auto", index = null } = {},
) {
  const loaded = await loadIndex(repoRoot, { mode, index });
  if (loaded.inventory) {
    return [...loaded.inventory.files]
      .filter(isActiveSource)
      .sort()
      .map((repoRelative) => path.join(repoRoot, repoRelative));
  }
  if (!loaded.failClosed && mode === "fixture") {
    const files = [];
    for (const rootFile of ["README.md", "CONTEXT.md", "LOOM-IMPLEMENTATION.md"]) {
      const absolute = path.join(repoRoot, rootFile);
      if (!isActiveSource(rootFile)) continue;
      if (await pathExistsExact(repoRoot, absolute)) files.push(absolute);
    }
    for (const directory of ["docs", "skills"]) {
      for (const file of await listMarkdownFiles(path.join(repoRoot, directory))) {
        if (isActiveSource(toRepoPath(repoRoot, file))) files.push(file);
      }
    }
    return files;
  }
  return [];
}

async function existsInRepo(context, absolutePath) {
  const repoRelative = toRepoPath(context.repoRoot, absolutePath);
  if (repoRelative.startsWith("..") || path.isAbsolute(repoRelative)) return false;
  if (context.inventory) {
    return (
      context.inventory.files.has(repoRelative) ||
      context.inventory.dirs.has(repoRelative)
    );
  }
  return pathExistsExact(context.repoRoot, absolutePath, context.pathCache);
}

async function resolveLinkTarget(repoRoot, sourcePath, rawUrl) {
  if (!rawUrl) return { kind: "empty" };
  if (rawUrl.startsWith("//")) return { kind: "remote" };
  const scheme = rawUrl.match(/^([A-Za-z][A-Za-z0-9+.-]*):/);
  if (scheme) {
    const protocol = scheme[1].toLowerCase();
    if (ALLOWED_LINK_PROTOCOLS.has(protocol)) return { kind: "remote" };
    return { kind: "protocol", protocol };
  }
  const { pathname, fragment } = splitLocalUrl(rawUrl);
  let decodedPath;
  let decodedFragment;
  try {
    decodedPath = decodeURIComponent(pathname);
    decodedFragment = decodeURIComponent(fragment);
  } catch {
    return { kind: "encoding" };
  }
  const targetPath = decodedPath
    ? path.resolve(path.dirname(sourcePath), decodedPath)
    : sourcePath;
  const relative = path.relative(repoRoot, targetPath);
  if (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return { kind: "escape" };
  }
  return {
    kind: "local",
    absolutePath: targetPath,
    repoRelative: relative.split(path.sep).join("/"),
    fragment: decodedFragment,
  };
}

export async function validateMarkdownLinks(
  repoRoot,
  { files = null, mode = "auto", index = null, reportIndexDiagnostics = true } = {},
) {
  const diagnostics = [];
  const loaded = await loadIndex(repoRoot, { mode, index });
  if (reportIndexDiagnostics) diagnostics.push(...loaded.diagnostics);
  const context = {
    repoRoot,
    inventory: loaded.inventory,
    pathCache: new Map(),
  };
  const markdownFiles =
    files ?? (await collectActiveMarkdownFiles(repoRoot, { mode, index: loaded }));
  const anchorCache = new Map();

  async function anchorsFor(absolutePath) {
    if (!anchorCache.has(absolutePath)) {
      anchorCache.set(absolutePath, documentAnchors(await readTextFile(absolutePath)));
    }
    return anchorCache.get(absolutePath);
  }

  for (const sourcePath of markdownFiles) {
    const sourceRepoPath = toRepoPath(repoRoot, sourcePath);
    let text;
    try {
      text = await readTextFile(sourcePath);
    } catch (error) {
      diagnostics.push(
        diagnostic(
          "DOC_ACTIVE_UNREADABLE",
          sourceRepoPath,
          `Tracked active document cannot be read: ${error.message}`,
        ),
      );
      continue;
    }
    for (const link of parseMarkdownLinks(text)) {
      const rawUrl = link.url.trim();
      const resolved = await resolveLinkTarget(repoRoot, sourcePath, rawUrl);
      if (resolved.kind === "empty" || resolved.kind === "remote") continue;
      if (resolved.kind === "protocol") {
        diagnostics.push(
          diagnostic(
            "MARKDOWN_LINK_PROTOCOL",
            sourceRepoPath,
            `Unsupported link protocol: ${resolved.protocol}`,
            { line: link.line, actual: rawUrl },
          ),
        );
        continue;
      }
      if (resolved.kind === "encoding") {
        diagnostics.push(
          diagnostic(
            "MARKDOWN_LINK_ENCODING",
            sourceRepoPath,
            `Invalid URL encoding: ${rawUrl}`,
            { line: link.line },
          ),
        );
        continue;
      }
      if (resolved.kind === "escape") {
        diagnostics.push(
          diagnostic(
            "MARKDOWN_LINK_ESCAPE",
            sourceRepoPath,
            `Link escapes repository: ${rawUrl}`,
            { line: link.line },
          ),
        );
        continue;
      }
      const retired = retiredReason(resolved.repoRelative);
      if (retired) {
        diagnostics.push(
          diagnostic(
            "DOC_RETIRED_LINK",
            sourceRepoPath,
            `Retired documentation target ${resolved.repoRelative}: ${retired}`,
            { line: link.line, actual: rawUrl },
          ),
        );
        continue;
      }
      if (!(await existsInRepo(context, resolved.absolutePath))) {
        diagnostics.push(
          diagnostic(
            "MARKDOWN_LINK_MISSING",
            sourceRepoPath,
            `Local link target does not exist: ${rawUrl}`,
            { line: link.line },
          ),
        );
        continue;
      }
      if (!resolved.fragment) continue;
      if (!resolved.repoRelative.toLowerCase().endsWith(".md")) continue;
      if (!anchorMatches(await anchorsFor(resolved.absolutePath), resolved.fragment)) {
        diagnostics.push(
          diagnostic(
            "MARKDOWN_FRAGMENT_MISSING",
            sourceRepoPath,
            `Fragment does not exist: ${rawUrl}`,
            { line: link.line },
          ),
        );
      }
    }
  }
  return { diagnostics, markdownFiles };
}

function hasHeading(headings, needle) {
  const lowered = needle.toLowerCase();
  return headings.some(
    (heading) => heading.slug === lowered || heading.text.toLowerCase().includes(lowered),
  );
}

async function validateDecidedProducts(context, repoRelativePath, text) {
  const diagnostics = [];
  const rows = new Map();
  for (const [index, line] of text.split("\n").entries()) {
    const row = line.match(/^\|\s*(D\d+)\s*\|\s*`([a-z0-9-]+)`\s*\|(.*)$/);
    if (!row) continue;
    const [, id, key, rest] = row;
    if (rows.has(id)) {
      diagnostics.push(
        diagnostic(
          "DOC_DECIDED_PRODUCTS",
          repoRelativePath,
          `Duplicate decided product row ${id}`,
          { line: index + 1 },
        ),
      );
      continue;
    }
    rows.set(id, { id, key, rest, line: index + 1 });
  }

  const expected = new Map(DECIDED_PRODUCTS.map((item) => [item.id, item.key]));
  for (const [id, key] of expected) {
    const row = rows.get(id);
    if (!row) {
      diagnostics.push(
        diagnostic(
          "DOC_DECIDED_PRODUCTS",
          repoRelativePath,
          `Missing decided product row ${id} (${key})`,
        ),
      );
      continue;
    }
    if (row.key !== key) {
      diagnostics.push(
        diagnostic(
          "DOC_DECIDED_PRODUCTS",
          repoRelativePath,
          `Decided product ${id} must keep the stable key \`${key}\`, found \`${row.key}\``,
          { line: row.line },
        ),
      );
    }
    const statement = row.rest
      .split("|")[0]
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .trim();
    if (!statement) {
      diagnostics.push(
        diagnostic(
          "DOC_DECIDED_PRODUCTS",
          repoRelativePath,
          `Decided product ${id} needs a statement`,
          { line: row.line },
        ),
      );
    }
    let liveAuthority = 0;
    for (const link of parseMarkdownLinks(row.rest)) {
      const resolved = await resolveLinkTarget(
        context.repoRoot,
        path.join(context.repoRoot, repoRelativePath),
        link.url.trim(),
      );
      if (resolved.kind !== "local") continue;
      if (retiredReason(resolved.repoRelative)) continue;
      if (await existsInRepo(context, resolved.absolutePath)) liveAuthority += 1;
    }
    if (liveAuthority === 0) {
      diagnostics.push(
        diagnostic(
          "DOC_DECIDED_PRODUCTS",
          repoRelativePath,
          `Decided product ${id} must link at least one live authority document`,
          { line: row.line },
        ),
      );
    }
  }

  for (const [id, row] of rows) {
    if (!expected.has(id)) {
      diagnostics.push(
        diagnostic(
          "DOC_DECIDED_PRODUCTS",
          repoRelativePath,
          `Unknown decided product row ${id}; the decided set is fixed at five`,
          { line: row.line },
        ),
      );
    }
  }
  return diagnostics;
}

async function validateTopicCoverage(context) {
  const repoRelativePath = "docs/decisions/AUTHORITY-COVERAGE.md";
  const absolutePath = path.join(context.repoRoot, repoRelativePath);
  const text = await readTextFile(absolutePath);
  const diagnostics = [];
  const lines = text.split("\n");

  const headerIndex = lines.findIndex((line) => line.trim().startsWith("| 当前主题 |"));
  if (headerIndex < 0) {
    return [
      diagnostic(
        "DECISION_COVERAGE_HEADER",
        repoRelativePath,
        `Missing topic coverage header: | ${TOPIC_COVERAGE_HEADER.join(" | ")} |`,
      ),
    ];
  }
  const headerCells = lines[headerIndex]
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim());
  if (JSON.stringify(headerCells) !== JSON.stringify(TOPIC_COVERAGE_HEADER)) {
    diagnostics.push(
      diagnostic(
        "DECISION_COVERAGE_HEADER",
        repoRelativePath,
        `Topic coverage header must be exactly: | ${TOPIC_COVERAGE_HEADER.join(" | ")} |`,
        { line: headerIndex + 1 },
      ),
    );
  }

  const anchorCache = new Map();
  const topics = new Set();
  let rows = 0;
  for (const [index, line] of lines.entries()) {
    if (index <= headerIndex) continue;
    if (!line.trim().startsWith("|")) continue;
    if (/^\|\s*-{2,}\s*\|/.test(line.trim())) continue;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cells.length !== TOPIC_COVERAGE_HEADER.length) {
      diagnostics.push(
        diagnostic(
          "DECISION_COVERAGE_ROW",
          repoRelativePath,
          `Topic row must have ${TOPIC_COVERAGE_HEADER.length} cells, found ${cells.length}`,
          { line: index + 1 },
        ),
      );
      continue;
    }
    rows += 1;
    const [topic, authority, targetCell, note] = cells;
    if (!topic) {
      diagnostics.push(
        diagnostic("DECISION_COVERAGE_ROW", repoRelativePath, "Topic must not be empty", {
          line: index + 1,
        }),
      );
    }
    if (topics.has(topic)) {
      diagnostics.push(
        diagnostic(
          "DECISION_COVERAGE_DUPLICATE",
          repoRelativePath,
          `Duplicate topic: ${topic}`,
          { line: index + 1 },
        ),
      );
    }
    topics.add(topic);
    if (!note) {
      diagnostics.push(
        diagnostic(
          "DECISION_COVERAGE_ROW",
          repoRelativePath,
          `${topic} needs a routing note`,
          { line: index + 1 },
        ),
      );
    }
    const target = targetCell.match(/^\[[^\]]+\]\(([^)]+)\)$/)?.[1];
    if (!target || !target.includes("#")) {
      diagnostics.push(
        diagnostic(
          "DECISION_COVERAGE_TARGET",
          repoRelativePath,
          `${topic} must link an exact authority anchor`,
          { line: index + 1 },
        ),
      );
      continue;
    }
    const [rawTargetPath, rawFragment] = target.split("#");
    let targetPathText;
    let fragment;
    try {
      targetPathText = decodeURIComponent(rawTargetPath);
      fragment = decodeURIComponent(rawFragment);
    } catch {
      diagnostics.push(
        diagnostic(
          "DECISION_COVERAGE_TARGET",
          repoRelativePath,
          `${topic} has an invalid encoded authority target`,
          { line: index + 1 },
        ),
      );
      continue;
    }
    const targetPath = path.resolve(path.dirname(absolutePath), targetPathText);
    const repoTarget = toRepoPath(context.repoRoot, targetPath);
    const expectedRoot = AUTHORITY_ROOTS.get(authority);
    if (
      !expectedRoot ||
      (expectedRoot.endsWith("/")
        ? !repoTarget.startsWith(expectedRoot)
        : repoTarget !== expectedRoot)
    ) {
      diagnostics.push(
        diagnostic(
          "DECISION_COVERAGE_AUTHORITY",
          repoRelativePath,
          `${topic} authority ${authority} does not match ${repoTarget}`,
          { line: index + 1 },
        ),
      );
      continue;
    }
    const retired = retiredReason(repoTarget);
    if (retired) {
      diagnostics.push(
        diagnostic(
          "DECISION_COVERAGE_TARGET",
          repoRelativePath,
          `${topic} authority target is retired: ${retired}`,
          { line: index + 1 },
        ),
      );
      continue;
    }
    if (!(await existsInRepo(context, targetPath))) {
      diagnostics.push(
        diagnostic(
          "DECISION_COVERAGE_TARGET",
          repoRelativePath,
          `${topic} authority file does not exist: ${target}`,
          { line: index + 1 },
        ),
      );
      continue;
    }
    if (!anchorCache.has(targetPath)) {
      anchorCache.set(targetPath, documentAnchors(await readTextFile(targetPath)));
    }
    if (!anchorMatches(anchorCache.get(targetPath), fragment)) {
      diagnostics.push(
        diagnostic(
          "DECISION_COVERAGE_TARGET",
          repoRelativePath,
          `${topic} authority fragment does not exist: ${target}`,
          { line: index + 1 },
        ),
      );
    }
  }

  if (rows < 8) {
    diagnostics.push(
      diagnostic(
        "DECISION_COVERAGE_COUNT",
        repoRelativePath,
        `Topic coverage must route the current topics; found ${rows} rows (>= 8 required)`,
      ),
    );
  }
  return diagnostics;
}

async function listEveryEntry(directory, budget) {
  const found = [];
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return { found, overflow: false };
    throw error;
  }
  for (const entry of entries) {
    if (budget.count >= MAX_RETIRED_SCAN_ENTRIES) return { found, overflow: true };
    budget.count += 1;
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      const nested = await listEveryEntry(entryPath, budget);
      found.push(...nested.found);
      if (nested.overflow) return { found, overflow: true };
    } else {
      found.push(entryPath);
    }
  }
  return { found, overflow: false };
}

/** Targeted probe of the retired roots only; nothing else is enumerated. */
async function validateRetiredCarriers(context) {
  const diagnostics = [];
  for (const prefix of RETIRED_DOCUMENT_PREFIXES) {
    const directory = path.join(context.repoRoot, prefix.replace(/\/$/, ""));
    const { found, overflow } = await listEveryEntry(directory, { count: 0 });
    if (overflow) {
      diagnostics.push(
        diagnostic(
          "DOC_RETIRED_PATH",
          prefix.slice(0, -1),
          `${prefix} is retired but still holds more than ${MAX_RETIRED_SCAN_ENTRIES} entries`,
        ),
      );
      continue;
    }
    for (const file of found.map((entry) => toRepoPath(context.repoRoot, entry)).sort()) {
      diagnostics.push(
        diagnostic(
          "DOC_RETIRED_PATH",
          file,
          `${prefix} is retired; delete the file and keep the history in Git`,
        ),
      );
    }
  }
  for (const retiredFile of RETIRED_DOCUMENT_FILES) {
    if (await existsInRepo(context, path.join(context.repoRoot, retiredFile))) {
      diagnostics.push(
        diagnostic(
          "DOC_RETIRED_PATH",
          retiredFile,
          "The one-time ADR migration manifest is retired; frozen provenance lives in Git history",
        ),
      );
    }
  }
  const adrRoot = path.join(context.repoRoot, "docs", "adr");
  try {
    for (const entry of await readdir(adrRoot, { withFileTypes: true })) {
      if (entry.name === "README.md") continue;
      diagnostics.push(
        diagnostic(
          "DECISION_ADR_RETIRED_ENTRY",
          `docs/adr/${entry.name}`,
          "docs/adr may contain only README.md; numbered ADRs are retired",
        ),
      );
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return diagnostics;
}

async function validateArchitectureIndex(context) {
  const root = path.join(context.repoRoot, "docs", "architecture");
  const diagnostics = [];
  let files;
  try {
    files = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map((entry) => `docs/architecture/${entry.name}`)
      .sort();
  } catch (error) {
    if (error?.code === "ENOENT") return diagnostics;
    throw error;
  }
  const readmePath = path.join(root, "README.md");
  if (!(await existsInRepo(context, readmePath))) return diagnostics;
  const readme = await readTextFile(readmePath);
  const block = readme.match(
    /<!-- architecture-index:begin -->([\s\S]*?)<!-- architecture-index:end -->/,
  )?.[1];
  if (!block) {
    return [
      diagnostic(
        "ARCHITECTURE_INDEX_MARKER",
        "docs/architecture/README.md",
        "Missing architecture-index markers",
      ),
    ];
  }
  const targets = [...block.matchAll(/\]\(([^)]+)\)/g)]
    .map((match) => match[1].split("#")[0])
    .filter((target) => target.endsWith(".md"))
    .map((target) => path.posix.normalize(path.posix.join("docs/architecture", target)))
    .sort();
  const expected = files.filter((file) => file !== "docs/architecture/README.md");
  for (const file of expected) {
    if (!targets.includes(file)) {
      diagnostics.push(
        diagnostic(
          "ARCHITECTURE_INDEX_MISSING",
          "docs/architecture/README.md",
          `Missing architecture index entry for ${file}`,
        ),
      );
    }
  }
  for (const target of targets) {
    if (!files.includes(target)) {
      diagnostics.push(
        diagnostic(
          "ARCHITECTURE_INDEX_EXTRA",
          "docs/architecture/README.md",
          `Architecture index entry has no file: ${target}`,
        ),
      );
    }
  }
  if (new Set(targets).size !== targets.length) {
    diagnostics.push(
      diagnostic(
        "ARCHITECTURE_INDEX_DUPLICATE",
        "docs/architecture/README.md",
        "Duplicate architecture index entry",
      ),
    );
  }
  return diagnostics;
}

async function validateGateWiring(repoRoot) {
  const diagnostics = [];
  let packageJson = null;
  try {
    packageJson = JSON.parse(await readTextFile(path.join(repoRoot, "package.json")));
  } catch (error) {
    diagnostics.push(
      diagnostic(
        "DOC_GATE_WIRING",
        "package.json",
        `Unable to read package scripts: ${error.message}`,
      ),
    );
  }
  if (packageJson) {
    const scripts = packageJson.scripts ?? {};
    for (const requirement of PACKAGE_GATE_WIRING) {
      const value = scripts[requirement.name];
      if (typeof value !== "string" || !value.trim()) {
        diagnostics.push(
          diagnostic(
            "DOC_GATE_WIRING",
            "package.json",
            `Missing package script ${requirement.name}: ${requirement.reason}`,
          ),
        );
        continue;
      }
      for (const token of requirement.includes) {
        if (!value.includes(token)) {
          diagnostics.push(
            diagnostic(
              "DOC_GATE_WIRING",
              "package.json",
              `Package script ${requirement.name} no longer contains ${token} (${requirement.reason})`,
            ),
          );
        }
      }
    }
  }

  let workflow = null;
  try {
    workflow = await readTextFile(path.join(repoRoot, CI_WORKFLOW_PATH));
  } catch (error) {
    diagnostics.push(
      diagnostic(
        "DOC_GATE_WIRING",
        CI_WORKFLOW_PATH,
        `Unable to read the CI workflow: ${error.message}`,
      ),
    );
  }
  if (workflow) {
    const invocations = workflow.match(/pnpm docs:check:ci/g)?.length ?? 0;
    if (invocations !== 1) {
      diagnostics.push(
        diagnostic(
          "DOC_GATE_WIRING",
          CI_WORKFLOW_PATH,
          `CI must invoke the unified documentation gate exactly once; found ${invocations}`,
        ),
      );
    }
    for (const separate of ["pnpm docs:check:version", "pnpm docs:check:decisions"]) {
      if (workflow.includes(separate)) {
        diagnostics.push(
          diagnostic(
            "DOC_GATE_WIRING",
            CI_WORKFLOW_PATH,
            `CI must not bypass the unified gate with ${separate}`,
          ),
        );
      }
    }
    // `DOCS_BASE_REF` is no longer required: the historical diff freeze it fed
    // is retired, so the workflow may pass it or not without changing the gate.
  }
  return diagnostics;
}

function sectionBody(text, label) {
  const lines = text.split("\n");
  const headingIndex = lines.findIndex((line) => {
    const heading = line.match(/^##\s+(.+)$/);
    return heading && cleanHeadingText(heading[1]).includes(label);
  });
  if (headingIndex < 0) return null;
  const body = [];
  for (let index = headingIndex + 1; index < lines.length; index += 1) {
    if (/^#{1,2}\s+/.test(lines[index])) break;
    body.push(lines[index]);
  }
  return body.join("\n");
}

function isSubstantiveSection(body) {
  if (typeof body !== "string") return false;
  const withoutComments = body.replace(/<!--[\s\S]*?-->/g, " ");
  if (withoutComments.replace(/[\s|>*_`#:-]+/g, "").length < 2) return false;
  const firstValue = withoutComments
    .split("\n")
    .map((line) => line.trim().replace(/^[-*+]\s*/, "").replace(/[`*_]/g, "").trim())
    .find((line) => line);
  return !(firstValue && CONTEXT_CHANGE_PLACEHOLDERS.test(firstValue));
}

/**
 * Current core model-context change records.
 *
 * The retired version gate required a separate `model-context-change*.md`
 * statement with `confirmation_status: confirmed` for the current version. That
 * check is migrated to the current layout instead of dropped: every tracked
 * `docs/development/context-changes/<slug>.md` must be a confirmed record. The
 * directory may be absent when no current model-context change exists.
 *
 * Fail-closed: an unconfirmed proposal may be edited, but it must not be a
 * tracked record here until the developer has confirmed that exact revision.
 */
async function validateContextChanges(context, { mode = "auto" } = {}) {
  const diagnostics = [];
  let files;
  if (context.inventory) {
    files = [...context.inventory.files]
      .filter(
        (repoRelative) =>
          repoRelative.startsWith(CONTEXT_CHANGE_DIRECTORY) &&
          repoRelative.endsWith(".md"),
      )
      .sort();
  } else if (mode === "fixture") {
    // Explicit temp-fixture mode only: the single directory is probed, nothing
    // else in the tree is enumerated.
    const directory = path.join(context.repoRoot, CONTEXT_CHANGE_DIRECTORY);
    files = (await listMarkdownFiles(directory))
      .map((file) => toRepoPath(context.repoRoot, file))
      .sort();
  } else {
    // Production mode could not read the tracked inventory: fail closed and do
    // not scan the working tree (the caller reports DOC_GIT_INVENTORY).
    return { diagnostics, files: [] };
  }

  for (const repoRelative of files) {
    let text;
    try {
      text = await readTextFile(path.join(context.repoRoot, repoRelative));
    } catch (error) {
      diagnostics.push(
        diagnostic(
          "DOC_CONTEXT_UNREADABLE",
          repoRelative,
          `Tracked model-context record cannot be read: ${error.message}`,
        ),
      );
      continue;
    }
    const { data } = splitFrontMatter(text);
    const revision = (data.revision ?? "").trim();
    const confirmedRevision = (data.confirmed_revision ?? "").trim();
    const confirmedBy = (data.confirmed_by ?? "").trim();
    const confirmedAt = (data.confirmed_at ?? "").trim();

    if (data.document_type !== "model-context-change") {
      diagnostics.push(
        diagnostic(
          "DOC_CONTEXT_METADATA",
          repoRelative,
          `Front Matter must declare document_type: model-context-change, found ${data.document_type || "nothing"}`,
        ),
      );
    }
    if (!/^\d+$/.test(revision)) {
      diagnostics.push(
        diagnostic(
          "DOC_CONTEXT_METADATA",
          repoRelative,
          `revision must be a number, found ${revision || "nothing"}`,
        ),
      );
    }
    if (confirmedRevision !== revision) {
      diagnostics.push(
        diagnostic(
          "DOC_CONTEXT_REVISION_MISMATCH",
          repoRelative,
          `confirmed_revision (${confirmedRevision || "missing"}) must equal revision (${revision || "missing"})`,
        ),
      );
    }
    if (data.confirmation_status !== "confirmed") {
      diagnostics.push(
        diagnostic(
          "DOC_CONTEXT_UNCONFIRMED",
          repoRelative,
          `confirmation_status must be confirmed before the record is tracked, found ${data.confirmation_status || "nothing"}`,
        ),
      );
    }
    if (!confirmedBy || CONTEXT_CHANGE_PLACEHOLDERS.test(confirmedBy)) {
      diagnostics.push(
        diagnostic(
          "DOC_CONTEXT_UNCONFIRMED",
          repoRelative,
          `confirmed_by must identify the developer who confirmed this revision, found ${confirmedBy || "nothing"}`,
        ),
      );
    }
    if (!CONTEXT_CHANGE_TIMESTAMP.test(confirmedAt)) {
      diagnostics.push(
        diagnostic(
          "DOC_CONTEXT_METADATA",
          repoRelative,
          `confirmed_at must be an ISO date or timestamp, found ${confirmedAt || "nothing"}`,
        ),
      );
    }
    for (const section of CONTEXT_CHANGE_SECTIONS) {
      const body = sectionBody(text, section);
      if (body === null) {
        diagnostics.push(
          diagnostic("DOC_CONTEXT_SECTION", repoRelative, `Missing section: ## ${section}`),
        );
      } else if (!isSubstantiveSection(body)) {
        diagnostics.push(
          diagnostic(
            "DOC_CONTEXT_SECTION",
            repoRelative,
            `Section ## ${section} needs concrete content instead of a placeholder`,
          ),
        );
      }
    }
  }

  return { diagnostics, files };
}

export async function validateContextChangeRecords(
  repoRoot,
  { mode = "auto", index = null } = {},
) {
  const loaded = await loadIndex(repoRoot, { mode, index });
  const context = { repoRoot, inventory: loaded.inventory, pathCache: new Map() };
  const result = loaded.failClosed
    ? { diagnostics: [], files: [] }
    : await validateContextChanges(context, { mode });
  return {
    ...result,
    diagnostics: [...loaded.diagnostics, ...result.diagnostics],
  };
}

async function validateDocumentSpec(context, spec, activeRepoPaths) {
  const diagnostics = [];
  const absolutePath = path.join(context.repoRoot, spec.path);
  if (!(await existsInRepo(context, absolutePath))) {
    return [
      diagnostic("DOC_ACTIVE_MISSING", spec.path, "Required active document is missing"),
    ];
  }
  const text = await readTextFile(absolutePath);
  const { body } = splitFrontMatter(text);
  if (!body.replace(/[\s>|*_`#-]+/g, "").trim()) {
    return [
      diagnostic(
        "DOC_ACTIVE_EMPTY",
        spec.path,
        "Document has no substantive body after its Front Matter",
      ),
    ];
  }

  const headings = parseHeadings(text);
  const levelOne = headings.filter((heading) => heading.depth === 1);
  if (levelOne.length !== 1) {
    diagnostics.push(
      diagnostic(
        "DOC_TITLE",
        spec.path,
        `Document must have exactly one level-1 title; found ${levelOne.length}`,
      ),
    );
  }
  for (const needle of spec.headings ?? []) {
    if (!hasHeading(headings, needle)) {
      diagnostics.push(
        diagnostic(
          "DOC_REQUIRED_HEADING",
          spec.path,
          `Required section is missing: ${needle}`,
        ),
      );
    }
  }
  const anchors = documentAnchors(text);
  for (const anchor of spec.anchors ?? []) {
    if (!anchors.has(anchor.toLowerCase())) {
      diagnostics.push(
        diagnostic(
          "DOC_REQUIRED_ANCHOR",
          spec.path,
          `Required explicit anchor is missing: id="${anchor}"`,
        ),
      );
    }
  }
  for (const token of spec.requiredText ?? []) {
    if (!text.includes(token)) {
      diagnostics.push(
        diagnostic(
          "DOC_REQUIRED_TEXT",
          spec.path,
          `Required current statement is missing: ${token}`,
        ),
      );
    }
  }

  const links = parseMarkdownLinks(text);
  for (const target of spec.crossLinks ?? []) {
    const found = links.some((link) => {
      const cleaned = link.url.trim().split("#")[0].split("?")[0];
      if (!cleaned || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(cleaned)) return false;
      let decoded = cleaned;
      try {
        decoded = decodeURIComponent(cleaned);
      } catch {
        return false;
      }
      const normalized = path.posix.normalize(
        path.posix.join(path.posix.dirname(spec.path), decoded),
      );
      return normalized === target;
    });
    if (!found) {
      diagnostics.push(
        diagnostic(
          "DOC_ROUTING",
          spec.path,
          `Active document must route readers to ${target}`,
        ),
      );
    } else if (activeRepoPaths && !activeRepoPaths.has(target)) {
      diagnostics.push(
        diagnostic(
          "DOC_ROUTING",
          spec.path,
          `Routing target is not an active document: ${target}`,
        ),
      );
    }
  }

  if (spec.architectureIndex) {
    diagnostics.push(...(await validateArchitectureIndex(context)));
  }
  if (spec.topicCoverage) {
    diagnostics.push(...(await validateTopicCoverage(context)));
  }
  if (spec.decidedProducts) {
    diagnostics.push(...(await validateDecidedProducts(context, spec.path, text)));
  }
  return diagnostics;
}

export async function validateCurrentDocuments(
  repoRoot,
  { mode = "auto", index = null, reportIndexDiagnostics = true } = {},
) {
  const loaded = await loadIndex(repoRoot, { mode, index });
  const diagnostics = [];
  if (reportIndexDiagnostics) diagnostics.push(...loaded.diagnostics);
  const context = { repoRoot, inventory: loaded.inventory, pathCache: new Map() };
  const markdownFiles = await collectActiveMarkdownFiles(repoRoot, {
    mode,
    index: loaded,
  });
  const activeRepoPaths = new Set(
    markdownFiles.map((file) => toRepoPath(repoRoot, file)),
  );
  for (const spec of REQUIRED_DOCUMENTS) {
    diagnostics.push(...(await validateDocumentSpec(context, spec, activeRepoPaths)));
  }
  diagnostics.push(...(await validateRetiredCarriers(context)));
  return {
    diagnostics,
    activeDocuments: [...activeRepoPaths].sort(),
    activeDocumentCount: activeRepoPaths.size,
    decidedProducts: DECIDED_PRODUCTS.map((product) => ({ ...product })),
    mode,
  };
}

export async function validateDecisionRepository(
  repoRoot,
  {
    baseRef = null,
    requireBase = false,
    includeLinks = true,
    mode = "auto",
  } = {},
) {
  const loaded = await loadIndex(repoRoot, { mode });
  // `baseRef`/`requireBase` stay accepted for CLI and CI compatibility. The
  // historical diff freeze they used to drive is retired, so the value is only
  // echoed back as provenance: it is never validated, resolved or compared.
  const diagnostics = [...loaded.diagnostics];
  const structure = await validateCurrentDocuments(repoRoot, {
    mode,
    index: loaded,
    reportIndexDiagnostics: false,
  });
  diagnostics.push(...structure.diagnostics);
  diagnostics.push(...(await validateGateWiring(repoRoot)));
  const contextChangeRecords = loaded.failClosed
    ? { diagnostics: [], files: [] }
    : await validateContextChanges(
        { repoRoot, inventory: loaded.inventory, pathCache: new Map() },
        { mode },
      );
  diagnostics.push(...contextChangeRecords.diagnostics);
  const links = includeLinks
    ? await validateMarkdownLinks(repoRoot, {
        mode,
        index: loaded,
        reportIndexDiagnostics: false,
      })
    : { diagnostics: [], markdownFiles: [] };
  diagnostics.push(...links.diagnostics);
  return {
    diagnostics,
    activeDocuments: structure.activeDocuments,
    activeDocumentCount: structure.activeDocumentCount,
    decidedProducts: structure.decidedProducts,
    markdownFileCount: links.markdownFiles.length,
    contextChangeFiles: contextChangeRecords.files,
    baseRef,
    requireBase,
    mode,
  };
}

export function formatDiagnostics(diagnostics) {
  return diagnostics
    .map(
      (item) =>
        `${item.path}${item.line ? `:${item.line}` : ""} [${item.rule}] ${item.message}`,
    )
    .join("\n");
}
