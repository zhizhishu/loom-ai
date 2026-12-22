---
name: office-pdf
description: Use for creating a paginated PDF, exporting an Office document to searchable PDF, inspecting page images, or assembling pages without changing the originals.
---

# PDF documents

Use the PDF generator for short reports. It wraps long lines and adds pages when the current page fills. Latin text uses pdf-lib fonts; scripts outside that character set take the DOCX → LibreOffice route so the system Noto CJK fonts can supply selectable glyphs. Missing conversion software is an error, not permission to drop unfamiliar characters. Verify the output font coverage for scripts beyond the installed families.

For a designed Word, spreadsheet or slide layout, export a PDF from its original editable source. Do not print screenshots in place of searchable text. For an authorized merge, use bundled pdf-lib: load each regular input, copy its selected pages with `copyPages`, add them to the destination in order and save as a new file. Count pages after saving. Never discard a signed original, claim a signature survived rewriting, or silently flatten a fillable form.

Inspect the title, page order, text extraction and the visible page boundaries; check at least all changed pages at readable size. For scanned pages, distinguish a page image from searchable text. Rendering is not OCR. If an input is encrypted, ask for a suitable authorized copy rather than trying to bypass its protection.

## Generate a real .pdf file

Save this shape as `spec.json` in the current workspace; replace its example data with the user's verified material. Run the bundled Node 22 CLI as shown in [Local Office operations](references/operations.md).

```json
{
  "title": "Coast dispatch",
  "pages": [
    {
      "heading": "Inventory",
      "lines": [
        "East: 1,200 units. West: 950 units.",
        "Next review: Friday."
      ]
    },
    {
      "heading": "Notes",
      "lines": [
        "Quantities are physical counts."
      ]
    }
  ]
}
```

Keep the editable source and original inputs. See [attribution](NOTICE).
