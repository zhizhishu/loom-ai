---
name: office-docx
description: Use for an editable Word report, letter, or briefing with real headings, paragraphs, lists, and tables. Use a PDF only as an additional requested export.
---

# Word documents

Build the outline first. Use actual heading styles, distinct paragraphs, and real list paragraphs. Do not fake a heading with larger bold body text or a list with typed bullets. The generator sets Word's East Asian font as well as Latin fonts; it writes fixed table column widths in DXA, a repeating header and page margins that fit the table. Each table row must have the same cell count.

For finer layout use the bundled `docx` package: DXA is one twentieth of a point, run sizes are half-points, and all table columns must add up to the usable page width. Keep captions with their table, repeat header rows, and avoid splitting a short heading from its first paragraph. Start a new paragraph for a new idea.

For an existing template, inventory headers, numbering, styles and relationships before editing a copy. The JSON creator authors a new document; it does not modify or preserve an imported template automatically. Check text and table contents in the saved file, then inspect the rendered pagination and CJK glyphs on every changed page.

## Generate a real .docx file

Save this shape as `spec.json` in the current workspace; replace its example data with the user's verified material. Run the bundled Node 22 CLI as shown in [Local Office operations](references/operations.md).

```json
{
  "title": "海岸试点简报",
  "sections": [
    {
      "heading": "本周进展",
      "paragraphs": [
        "两个站点完成清点。"
      ],
      "bullets": [
        "下周复核余量。"
      ],
      "table": [
        [
          "站点",
          "件数"
        ],
        [
          "东区",
          "1200"
        ]
      ]
    }
  ]
}
```

Keep the editable source and original inputs. See [attribution](NOTICE).
