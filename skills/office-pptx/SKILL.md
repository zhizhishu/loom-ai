---
name: office-pptx
description: Use when the deliverable is an editable PowerPoint presentation, or when reviewing slide structure and visual layout before exporting page images or a PDF.
---

# PowerPoint slides

Write a claim for each slide title, then choose the evidence that earns it. The generator creates editable wide slides, not full-slide screenshots. Use a large metric when one number tells the story. On supporting slides prefer two short comparisons or a short ordered sequence to a dense wall of text. Use one dominant color, a quieter field and one accent; repeat a single visual motif across the deck. Keep units and comparisons adjacent to their numbers.

The JSON path accepts 1–5 points per slide. If a slide needs a chart or image, author the slide directly with the bundled PptxGenJS; its positions and dimensions are in inches. Give editable charts real data, align labels on a shared baseline, and use real list metadata rather than typing bullet glyphs. Do not stretch photography or let a placeholder substitute for evidence.

Review each changed slide as rendered at the final aspect ratio. Look for accidental overlap, text shrinking to illegibility, low contrast and inconsistent alignment. Re-render after fixes. PptxGenJS creates new decks; it is not an existing-template importer. Keep source decks untouched unless an editing path preserves the required masters and relationships.

## Generate a real .pptx file

Save this shape as `spec.json` in the current workspace; replace its example data with the user's verified material. Run the bundled Node 22 CLI as shown in [Local Office operations](references/operations.md).

```json
{
  "title": "海岸试点",
  "slides": [
    {
      "kicker": "运营回顾",
      "title": "东区承担了过半订单",
      "metric": "56%",
      "metricLabel": "东区占比",
      "points": [
        "东区 1,200 件，西区 950 件。",
        "下周在东区增加一次补货。"
      ]
    },
    {
      "title": "下一步先验证补货频率",
      "points": [
        "记录补货前后缺货时长。",
        "两周后按站点复盘。"
      ]
    }
  ]
}
```

Keep the editable source and original inputs. See [attribution](NOTICE).
