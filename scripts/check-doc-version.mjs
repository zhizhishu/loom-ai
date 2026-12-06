/**
 * Current documentation structure gate.
 *
 * History: this script used to be `scripts/check-doc-version.mjs`, which walked
 * `docs/versions/`, validated the single `current_version` pointer and froze
 * historical version documents. `docs/versions/` is retired (2026-12-05), so
 * the script now validates the documents that are still shipped:
 *
 *   - required active documents exist, are non-empty, have exactly one level-1
 *     title, and carry the required level-2 headings and stable explicit
 *     anchors listed in REQUIRED_DOCUMENTS (no Front Matter is enforced here);
 *   - `CURRENT.md` records the five decided products with live authority links;
 *   - `CURRENT.md` records the five decided products with live authority links;
 *   - retired carriers (`docs/versions/`, `ADR-MIGRATION-MANIFEST.json`,
 *     numbered ADRs) cannot be restored;
 *   - `docs/architecture/README.md` still indexes every architecture document.
 *
 * The file name and the `docs:check:version` package script are kept so CI and
 * local entry points stay compatible; nothing here reads a version directory
 * except the targeted resurrection probe.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  formatDiagnostics,
  validateCurrentDocuments,
} from "./lib/doc-decisions.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const result = await validateCurrentDocuments(repoRoot);

if (result.diagnostics.length > 0) {
  const byRule = new Map();
  for (const item of result.diagnostics) {
    byRule.set(item.rule, (byRule.get(item.rule) ?? 0) + 1);
  }
  console.error("Current documentation structure checks failed:");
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
    `Current documentation structure checks passed: ${result.activeDocumentCount} active documents, decided products D1-D5 recorded, no resurrected retired carrier.`,
  );
}
