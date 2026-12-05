# Office operations in LOOM

Source: DSH `skill-office/assets/office/SKILL.md` and `document/tool-office/src/index.ts`, MIT Copyright (c) 2026 DeepSeek; revision recorded in [NOTICE](../NOTICE).

The private DSH tool service is not installed. Use this skill's bundled `scripts/office.py` with the existing Python executable. Resolve the script relative to the loaded skill directory, not the workspace. Run authoring scripts and store outputs in the workspace. The same adapter ships in all three Office skills so each bundle is self-contained.

| Upstream operation | LOOM equivalent (substitute the absolute script path) |
| --- | --- |
| `office_convert` | `python /path/to/skill/scripts/office.py convert report.docx report.pdf --format pdf` |
| `office_render` | `python /path/to/skill/scripts/office.py render report.pptx qa-images --page 1 --page 2` |
| `office_recalculate` | `python /path/to/skill/scripts/office.py recalculate report.xlsx report-recalculated.xlsx` |

Outputs must not already exist. Original inputs are never overwritten. LibreOffice uses a private temporary profile and fixed input basename. Conversion times out after 120 seconds and failure preserves the source. These helpers use only Python's standard library, plus openpyxl when selecting a worksheet; document creation uses python-docx/python-pptx/openpyxl as in the format skill. No private npm packages or background service are required.

## Formula recalculation

Writing formulas does not calculate their cached results. Run the recalculation operation, then reopen its new output twice with `openpyxl.load_workbook`: `data_only=False` verifies formulas survived; `data_only=True` verifies refreshed results against independently expected values. Scan affected cells for Excel errors such as `#REF!`, `#DIV/0!`, `#VALUE!`, `#NAME?`, and `#N/A`. Recalculation is not proof of business correctness. If it fails, retain formulas and the original, and report that results were not refreshed. Do not replace formulas with constants to hide the failure.

## Visual self-check

Use `--page` for PDF pages or PPTX slides, not worksheet numbers. For XLSX selection use `--sheet 'Revenue' --range A1:H40`; this changes print area and visibility only in a temporary copy, never the original. If selection would lose unsupported workbook features, render the full unchanged workbook instead. Example:

```sh
python /path/to/skill/scripts/office.py render report.xlsx qa-sheet --sheet Revenue --range A1:H40
```

Inspect the resulting PNGs with the session's image-reading capability; creating images alone is not visual inspection. Check Chinese glyphs, wrapping, clipping, overlap, alignment, chart labels and whitespace. Use system Noto Sans CJK SC (and DOCX `w:eastAsia` assignment) for Chinese. Blank/transparent images of populated source mean rendering failed: stop visual checks without altering the source and state “内容与结构检查通过；视觉检查未完成。” Only claim the checks actually performed. A request to skip rendering takes precedence.

New/changed visible slides require rendering. DOCX/XLSX appearance changes require rendering; routine content/formula edits use the upstream structural checks unless visual checks were requested. PDF-only export needs a nonempty real `%PDF-` output, not a renamed OOXML archive. Deliver final original Office files as well as any requested PDF, omitting temporary QA outputs unless requested.
