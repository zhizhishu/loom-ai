# Local Office operations

Set the working directory to the **current thread's host-assigned workspace**, not the installed skill directory. In Quick Chat use only its confirmed private workspace (for example, the supplied thread-specific subdirectory); never use a shared root or guess a thread ID. The CLI validates resolved paths under its working directory; existing outputs cannot be overwritten. This check is not an OS sandbox. Use local, trusted documents only with native converters. Do not open untrusted uploads using a privileged Office process.

```sh
office=/opt/loom/scripts/loom-office/office-cli.mjs
node "$office" create spec.json delivery.xlsx
```

In a development checkout use the **absolute path** to `scripts/loom-office/office-cli.mjs` from that checkout. Keep output files in the workspace. Node libraries resolve beside the installed CLI, not the workspace: a task-local Node module can use `createRequire(pathToFileURL(absoluteOfficeCliPath))` to access the same locked packages. Do not install replacements.

| Operation | Example |
| --- | --- |
| Word/slides/workbook to PDF | `node "$office" convert draft.docx proof.pdf` |
| Recalculate an XLSX copy | `node "$office" recalculate source.xlsx refreshed.xlsx` |
| Render a PDF or Office page | `node "$office" render proof.pdf inspect 2` |
| Render inclusive page range | `node "$office" render slides.pptx inspect 1 8` |

Renders default to page **1**, not all pages. Pass at most 32 pages per range. A worksheet number is not a PDF page number. Use `node "$office" render result.xlsx sample --sheet Orders --range A1:B20` to set a temporary print area and inspect its first page. ExcelJS rewrites only the temporary copy; if the workbook uses features it cannot preserve, render the original's saved print area instead. Convert an authorized legacy workbook with `node "$office" convert input.xls current.xlsx` before editing. The converter uses a private temporary profile, no shell, and a two-minute timeout per subprocess. Missing tools, empty conversions, existing destinations or invalid inputs are failures; keep the original and report the missing check. `soffice` is required for Office conversion/recalculation and PDF creation with CJK; `pdftoppm` renders PNGs. The direct XLSX/DOCX/PPTX and Latin PDF generators need only the bundled Node packages.

Open the requested outputs, compare their contents to the source and visually inspect pages when appearance matters. File signatures alone do not prove presentation quality or numerical correctness. Deliver only the requested final files using the current session's authorized delivery method. Never publish a share link merely because a file was generated.
