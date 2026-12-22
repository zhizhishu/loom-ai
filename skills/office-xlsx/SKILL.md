---
name: office-xlsx
description: Use for creating, editing, or checking an editable Excel workbook, including formulas, number formats, and worksheet layout. Do not substitute a CSV when the reader asked for Excel.
---

# Excel workbooks

Put one observation on each row. Give quantities their units in the heading and store identifiers with leading zeroes as strings. An actual formula cell is `{"formula":"SUM(B2:B3)"}`; a string beginning with `=` remains literal text. The CLI supports same-sheet arithmetic, ranges and SUM, AVERAGE, COUNT, MIN, MAX, ABS and ROUND, not arbitrary Excel features.

Keep assumptions in labeled input cells; point formulas at them. Distinguish rates from percentage-point changes and check zero and negative cases. For a financial model preserve the template's conventions. In a new model, differentiate editable assumptions and calculated values; explain the distinction rather than relying on color alone. Document each externally sourced number next to its input, not inside a formula.

**Verify the workbook.** Reopen with ExcelJS, inspect names, typed cells, freeze panes, formats and formulas. Formula writing is not calculation. For fresh results use the recalculation command below, reopen the result and compare formula *and cached result* against independent expected totals. Scan for `#REF!`, `#DIV/0!`, `#VALUE!`, `#NAME?` and `#N/A`. If recalculation fails, keep the original formula file and say the cache is unverified. Never paste values to hide a failure.

For edits, load the original with ExcelJS and save a new copy. Touch only requested cells. Do not flatten an existing template to rows or promise that macros, drawings or pivot tables will survive a round-trip; inventory the features first. Use page images for layout changes, not as proof of arithmetic.

## Generate a real .xlsx file

Save this shape as `spec.json` in the current workspace; replace its example data with the user's verified material. Run the bundled Node 22 CLI as shown in [Local Office operations](references/operations.md).

```json
{
  "title": "海岸订单",
  "sheets": [
    {
      "name": "Orders",
      "columns": [
        {
          "header": "地区",
          "width": 24
        },
        {
          "header": "件数",
          "width": 16,
          "numFmt": "#,##0;(#,##0);-"
        }
      ],
      "rows": [
        [
          "东区",
          1200
        ],
        [
          "西区",
          950
        ],
        [
          "合计",
          {
            "formula": "SUM(B2:B3)"
          }
        ]
      ]
    }
  ]
}
```

Keep the editable source and original inputs. See [attribution](NOTICE).
