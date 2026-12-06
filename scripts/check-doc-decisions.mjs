/**
 * Current decision governance gate.
 *
 * History: this script used to validate the numbered-ADR clean break: a
 * self-contained 3 MB `ADR-MIGRATION-MANIFEST.json`, hash-equivalence of every
 * migrated historical body, a version directory walk and a Git-base freeze of
 * historical `decisions.md` files. `docs/versions/` and that manifest are
 * retired (2026-12-05). Frozen provenance now lives in Git history, so the
 * gate validates only what the repository still ships:
 *
 *   - the active-document structure gate (shared with check-doc-version.mjs);
 *   - `AUTHORITY-COVERAGE.md`: every current topic routes to an existing exact
 *     anchor inside an active authority document;
 *   - `LEGACY-MAP.md`: short retirement / Git-history guidance, link-free;
 *   - `CURRENT.md` records the five decided products with live authority links;
 *   - every tracked `docs/development/context-changes/*.md` is a confirmed
 *     current model-context record (metadata, revision equality, five sections);
 *   - package scripts and `.github/workflows/ci.yml` keep invoking one unified
 *     documentation gate;
 *   - every relative Markdown link/fragment in active docs resolves (active set:
 *     README.md, CONTEXT.md, LOOM-IMPLEMENTATION.md, `docs/` minus
 *     `docs/loom/archive/`, plus `skills/`), and no active doc links a retired
 *     carrier.
 *
 * `--require-base` stays accepted for compatibility with `docs:check:ci`. The
 * diff-aware freeze it used to trigger is retired: `DOCS_BASE_REF` is only
 * carried through as provenance, never validated, resolved or compared, and no
 * Git lookup is needed. CI only has to invoke the unified gate.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DECISIONS_GATE_FLAG,
  formatDiagnostics,
  validateDecisionRepository,
} from "./lib/doc-decisions.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = new Set(process.argv.slice(2));
const requireBase = args.has(DECISIONS_GATE_FLAG);
const baseRef = process.env.DOCS_BASE_REF?.trim() || null;

for (const argument of args) {
  if (argument !== DECISIONS_GATE_FLAG) {
    console.error(`Unknown argument: ${argument}`);
    process.exitCode = 2;
  }
}

if (process.exitCode === undefined) {
  const result = await validateDecisionRepository(repoRoot, {
    baseRef,
    requireBase,
  });

  if (result.diagnostics.length > 0) {
    const byRule = new Map();
    for (const item of result.diagnostics) {
      byRule.set(item.rule, (byRule.get(item.rule) ?? 0) + 1);
    }
    console.error("Current decision governance checks failed:");
    console.error(formatDiagnostics(result.diagnostics));
    console.error("");
    console.error(
      "Diagnostics by rule: " +
        [...byRule.entries()]
          .sort((left, right) => left[0].localeCompare(right[0]))
          .map(([rule, count]) => `${rule}=${count}`)
          .join(", "),
    );
    process.exitCode = 1;
  } else {
    console.log(
      `Current decision governance checks passed: ${result.decidedProducts.length} decided products recorded, ${result.contextChangeFiles.length} confirmed model-context records, ${result.activeDocumentCount} active documents, ${result.markdownFileCount} linked Markdown files, no retired carrier restored.`,
    );
    if (requireBase) {
      console.log(
        baseRef
          ? `--require-base accepted; DOCS_BASE_REF recorded as provenance only: ${baseRef} (not validated, no Git lookup, no historical diff freeze).`
          : "--require-base accepted; DOCS_BASE_REF not set (nothing validated, no historical diff freeze).",
      );
    }
  }
}
