#!/usr/bin/env node
// Local, offline document authoring. Nothing in a spec is a command, a filename or a URL.
import { execFileSync } from 'node:child_process'
import { constants, existsSync, realpathSync, statSync } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

const usage = 'office-cli.mjs create SPEC.json RESULT.{xlsx,docx,pptx,pdf} | convert INPUT RESULT.pdf | recalculate INPUT.xlsx RESULT.xlsx | render INPUT NEW_DIR [FIRST_PAGE [LAST_PAGE] | --sheet NAME [--range A1:H40]]'
const brand = { ink: '193842', teal: '236B66', accent: 'D6A254', paper: 'F8F5ED', muted: '526B72' }
const font = 'Noto Sans CJK SC'
function check(ok, message) { if (!ok) throw new Error(message) }
function list(value, label, max, min = 1) {
  check(Array.isArray(value) && value.length >= min && value.length <= max, label + ': expected an array of ' + min + '..' + max + ' items')
  return value
}
function string(value, label, max = 16000) {
  check(typeof value === 'string' && value.length <= max && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value), 'Invalid ' + label)
  return value
}
const titleOf = spec => string(spec.title, 'title', 220)
function content(value, label) { const text = string(value, label); check(text.trim(), 'Empty ' + label); return text }
function workspacePath(root, path) {
  const rel = relative(root, path)
  check(rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel), 'Path must be inside the current workspace')
  return path
}
async function sourcePath(root, file, max, types) {
  const p = workspacePath(root, await realpath(resolve(file)))
  const s = await stat(p)
  check(s.isFile() && s.size > 0 && s.size <= max, 'Input is empty, not regular, or exceeds the size limit')
  check(types.includes(extname(p).toLowerCase()), 'Unsupported input format')
  return p
}
async function destinationPath(root, file) {
  const p = workspacePath(root, join(await realpath(dirname(resolve(file))), basename(resolve(file))))
  try { await lstat(p); throw new Error('Output already exists: ' + p) } catch (e) { if (e.code !== 'ENOENT') throw e }
  return p
}
async function isolated(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'loom-office-'))
  try { return await fn(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}
function tool(name, args) {
  // Never resolve an executable relative to a document directory (notably on Windows).
  const cwd = realpathSync(process.cwd())
  const entries = (process.env.PATH ?? '').split(delimiter).filter(p => isAbsolute(p))
  const binary = process.platform === 'win32' ? name + '.exe' : name
  const executable = entries.map(p => join(p, binary)).find(p => {
    if (!existsSync(p)) return false
    const file = realpathSync(p), rel = relative(cwd, file)
    return (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) && statSync(file).isFile()
  })
  check(executable, name + ' is not installed in a trusted PATH directory')
  try { execFileSync(realpathSync(executable), args, { shell: false, timeout: 120000, maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }) }
  catch (e) { throw new Error(name + (e.code === 'ENOENT' ? ' is not installed or not on PATH' : ' failed or timed out')) }
}
async function convertIn(dir, source, format) {
  const input = join(dir, 'source' + extname(source).toLowerCase())
  if (source !== input) await copyFile(source, input, constants.COPYFILE_EXCL)
  const output = join(dir, 'converted')
  await mkdir(output)
  tool('soffice', ['-env:UserInstallation=' + pathToFileURL(join(dir, 'profile')).href, '--headless', '--nologo',
    '--norestore', '--convert-to', format, '--outdir', output, input])
  const result = join(output, 'source.' + format)
  const s = await stat(result)
  check(s.isFile() && s.size > 0 && s.size <= 64 * 1024 * 1024, 'Converter produced empty or oversized output')
  const bytes = await readFile(result)
  if (format !== 'txt' && format !== 'csv') check(format === 'pdf' ? bytes.subarray(0,5).toString() === '%PDF-' : bytes.readUInt32LE(0) === 0x04034b50, 'Unexpected converted file format')
  return result
}
async function xlsx(spec) {
  const { default: ExcelJS } = await import('exceljs')
  const book = new ExcelJS.Workbook()
  book.creator = 'LOOM'; book.title = titleOf(spec); book.calcProperties.fullCalcOnLoad = true
  for (const data of list(spec.sheets, 'sheets', 64)) {
    const name = content(data.name, 'worksheet name')
    check(name.length <= 31 && !/[\\/*?:\[\]]/.test(name) && !/^'|'$/.test(name), 'Invalid sheet name')
    const sheet = book.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1, showGridLines: false }],
      pageSetup: { paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0 } })
    const columns = list(data.columns, 'columns', 100)
    sheet.columns = columns.map(col => {
      const width = col.width ?? 20
      check(Number.isFinite(width) && width >= 4 && width <= 100, 'Column width must be 4..100')
      return { header: string(col.header, 'header', 256), width,
        style: col.numFmt ? { numFmt: string(col.numFmt, 'number format', 100) } : {} }
    })
    for (const values of list(data.rows, 'rows', 50000, 0)) {
      check(Array.isArray(values) && values.length <= columns.length, 'Too many cells or invalid row')
      const row = sheet.addRow(values.map(v => {
        if (v === null || typeof v === 'boolean' || Number.isFinite(v)) return v
        if (typeof v === 'string') return string(v, 'cell', 32767)
        check(v && typeof v === 'object' && typeof v.formula === 'string', 'Invalid typed cell')
        const formula = string(v.formula, 'formula', 1024).replace(/^=/, '')
        // Deliberately small arithmetic grammar: no external links, network functions, DDE, or macros.
        const tokens = formula.toUpperCase().match(/[A-Z]+[0-9]+|\$?[A-Z]{1,3}\$?[1-9][0-9]*|[A-Z]+|[0-9]+(?:\.[0-9]+)?|[()+*/,:\-^%]|\s+|./g)
        check(tokens?.every(t => /^\s+$|^\$?[A-Z]{1,3}\$?[1-9][0-9]*$|^[0-9]+(?:\.[0-9]+)?$|^[()+*/,:^%-]$|^(SUM|AVERAGE|MIN|MAX|COUNT|ROUND|ABS)$/.test(t)), 'Unsupported formula token')
        return { formula }
      }))
      row.eachCell((cell) => {
        cell.font = { name: font, size: 11, color: { argb: 'FF' + brand.ink } }
        if (row.number % 2 === 0) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F7F5' } }
        cell.alignment = { vertical: 'middle', wrapText: true }
      })
    }
    sheet.getRow(1).height = 27
    sheet.getRow(1).eachCell(cell => {
      cell.font = { name: font, bold: true, color: { argb: 'FFFFFFFF' } }
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF' + brand.teal } }
      cell.alignment = { vertical: 'middle', wrapText: true }
    })
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } }
    sheet.pageSetup.printTitlesRow = '1:1'
  }
  return book.xlsx.writeBuffer()
}
async function word(spec, pageGroups) {
  const d = await import('docx')
  const title = titleOf(spec)
  const para = (text, options = {}) => new d.Paragraph({ ...options, children: [new d.TextRun({
    text, font: { ascii: font, hAnsi: font, eastAsia: font, cs: font } })] })
  const groups = pageGroups ?? list(spec.sections, 'sections', 256).map(s => ({
    heading: s.heading, lines: list(s.paragraphs ?? [], 'paragraphs', 1000, 0), table: s.table, bullets: s.bullets }))
  const children = []
  for (const [i, group] of groups.entries()) {
    if (i === 0) children.push(para(title, { heading: d.HeadingLevel.TITLE }))
    const heading = string(group.heading ?? '', 'heading', 256)
    if (heading || (i && pageGroups)) children.push(para(heading, { heading: d.HeadingLevel.HEADING_1, pageBreakBefore: !!pageGroups && i > 0, keepNext: true }))
    for (const line of group.lines) children.push(...string(line, 'paragraph').split(/\r?\n/).map(s => para(s)))
    for (const item of list(group.bullets ?? [], 'bullets', 200, 0)) children.push(para(content(item, 'bullet'), { bullet: { level: 0 } }))
    if (!group.table) continue
    const rows = list(group.table, 'table rows', 1000)
    const count = list(rows[0], 'table columns', 10).length
    const widths = Array.from({ length: count }, (_, j) => Math.floor(9360 / count) + (j < 9360 % count ? 1 : 0))
    children.push(new d.Table({ width: { size: 9360, type: d.WidthType.DXA }, columnWidths: widths, layout: d.TableLayoutType.FIXED,
      rows: rows.map((row, r) => {
        check(Array.isArray(row) && row.length === count, 'Table rows must have equal width')
        return new d.TableRow({ tableHeader: !r, children: row.map((value, j) => new d.TableCell({
          width: { size: widths[j], type: d.WidthType.DXA }, shading: { fill: !r ? 'D0E6DE' : r % 2 ? 'FFFFFF' : 'F3F6F3' },
          margins: { left: 96, right: 96, top: 72, bottom: 72 }, children: [para(string(value, 'table text'))] })) })
      }) }))
  }
  return d.Packer.toBuffer(new d.Document({ creator: 'LOOM', title, styles: { default: { document: {
    run: { font: { ascii: font, hAnsi: font, eastAsia: font }, size: 22, color: brand.ink },
    paragraph: { spacing: { line: 300, after: 120 } } } }, paragraphStyles: [
    { id: 'Title', name: 'Title', basedOn: 'Normal', run: { color: brand.teal, bold: true, size: 44 }, paragraph: { spacing: { after: 240 } } },
    { id: 'Heading1', name: 'Heading 1', basedOn: 'Normal', next: 'Normal', run: { color: brand.ink, bold: true, size: 30 },
      paragraph: { outlineLevel: 0, spacing: { before: 180, after: 90 } } }] },
    sections: [{ properties: { page: { size: { width: 12240, height: 15840 }, margin: { top: 1296, bottom: 1296, left: 1440, right: 1440 } } }, children }] }))
}
async function deck(spec) {
  const { default: PptxGenJS } = await import('pptxgenjs')
  const ppt = new PptxGenJS()
  ppt.layout = 'LAYOUT_WIDE'; ppt.author = 'LOOM'; ppt.title = titleOf(spec)
  ppt.theme = { headFontFace: font, bodyFontFace: font, lang: 'zh-CN' }
  const slides = list(spec.slides, 'slides', 160)
  slides.forEach((s, index) => {
    const slide = ppt.addSlide()
    const dark = index === 0
    const foreground = dark ? 'FFFFFF' : brand.ink
    slide.background = { color: dark ? brand.ink : brand.paper }
    const label = (value, options) => slide.addText(value, { fontFace: font, margin: 0, color: foreground,
      valign: 'mid', fit: 'shrink', breakLine: false, ...options })
    label(string(s.kicker ?? spec.title, 'slide label', 220), { x: 0.8, y: 0.45, w: 10.5, h: 0.32,
      fontSize: 13, color: dark ? 'C8E7DF' : brand.teal, bold: true })
    label(content(s.title, 'slide title'), { x: 0.78, y: 1.05, w: 11.8, h: 1.32, fontSize: 38, bold: true })
    const items = list(s.points, 'slide points', 5)
    const stat = s.metric != null
    if (stat) {
      slide.addShape(ppt.ShapeType.rect, { x: 0.8, y: 2.89, w: 3.65, h: 3.21, line: { color: brand.teal }, fill: { color: brand.teal } })
      label(string(s.metric, 'metric', 36), { x: 1, y: 3.22, w: 3.24, h: 1.42, fontSize: 48, color: 'FFFFFF', bold: true })
      label(string(s.metricLabel ?? '', 'metric label', 80), { x: 1.03, y: 4.77, w: 3.17, h: 0.83, fontSize: 17, color: 'FFFFFF' })
    }
    items.forEach((t, i) => {
      const x = stat ? 4.95 : 0.82, y = 2.68 + i * (3.63 / items.length)
      label(String(i + 1).padStart(2, '0'), { x, y, w: 0.55, h: 0.54, fontSize: 15, bold: true, color: dark ? 'E8C482' : brand.teal })
      label(string(t, 'slide point', 280), { x: x + 0.75, y, w: 11.6 - x, h: Math.min(1.25, 3.63 / items.length - 0.09), fontSize: 21 })
    })
    label(String(index + 1).padStart(2, '0') + ' / ' + String(slides.length).padStart(2, '0'), {
      x: 10.9, y: 6.84, w: 1.6, h: 0.29, align: 'right', fontSize: 11, color: dark ? 'E9D3A5' : brand.muted })
  })
  return ppt.write({ outputType: 'nodebuffer', compression: true })
}
async function pdf(spec) {
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib')
  const title = titleOf(spec)
  const groups = list(spec.pages, 'pages', 256).map(p => ({ heading: string(p.heading ?? '', 'heading', 220),
    lines: list(p.lines, 'lines', 2048).map(s => string(s, 'PDF line')) }))
  const doc = await PDFDocument.create()
  doc.setTitle(title); doc.setCreator('LOOM')
  const body = await doc.embedFont(StandardFonts.Helvetica), head = await doc.embedFont(StandardFonts.HelveticaBold)
  try {
    for (const text of [title, ...groups.flatMap(g => [g.heading, ...g.lines])]) body.encodeText(text.replace(/\s/g, ' '))
  } catch {
    // Standard PDF fonts cannot encode CJK. Keep text searchable via the installed Noto family.
    return isolated(async dir => {
      const source = join(dir, 'source.docx')
      await writeFile(source, await word(spec, groups), { flag: 'wx' })
      return readFile(await convertIn(dir, source, 'pdf'))
    })
  }
  const teal = rgb(0.12,0.40,0.38), ink = rgb(0.10,0.19,0.22)
  let page, y
  const fresh = () => {
    page = doc.addPage([595.28,841.89]); y = 753
    page.drawRectangle({ x: 48, y: 786, width: 52, height: 5, color: teal })
    page.drawText(String(doc.getPageCount()), { x: 516, y: 36, size: 10, font: body, color: teal })
  }
  const line = (s, size, face) => {
    if (y < 64) fresh()
    if (s) page.drawText(s, { x: 48, y, size, font: face, color: ink })
    y -= size * 1.55
  }
  function wrapped(text, size, face) {
    for (const paragraph of text.split(/\r?\n/)) {
      let current = ''
      for (const word of paragraph.trim().split(/\s+/)) {
        if (current && face.widthOfTextAtSize(current + ' ' + word, size) > 496) { line(current, size, face); current = '' }
        if (current) current += ' '
        for (const ch of word) {
          if (face.widthOfTextAtSize(current + ch, size) > 496) { line(current, size, face); current = '' }
          current += ch
        }
      }
      line(current, size, face)
    }
  }
  for (const g of groups) {
    fresh()
    wrapped(title, 13, head)
    if (g.heading) wrapped(g.heading, 25, head)
    y -= 16
    g.lines.forEach(s => { wrapped(s, 12, body); y -= 7 })
  }
  return doc.save()
}
async function run(argv) {
  const [op, rawInput, rawOutput, first, last, areaFlag, area] = argv
  check(rawInput && rawOutput && (argv.length === 3 || (op === 'render' && (argv.length <= 5 || (argv.length === 7 && first === '--sheet' && areaFlag === '--range')))), usage)
  const root = await realpath(process.cwd())
  const output = await destinationPath(root, rawOutput)
  const ext = extname(output).toLowerCase()
  if (op === 'create') {
    const fn = new Map([['.xlsx', xlsx], ['.docx', word], ['.pptx', deck], ['.pdf', pdf]]).get(ext)
    check(fn, usage)
    const source = await sourcePath(root, rawInput, 2 * 1024 * 1024, ['.json'])
    const spec = JSON.parse((await readFile(source, 'utf8')).replace(/^\uFEFF/, ''))
    check(spec && typeof spec === 'object' && !Array.isArray(spec), 'Expected a JSON object')
    await writeFile(output, await fn(spec), { flag: 'wx' })
  } else {
    check(['convert','recalculate','render'].includes(op), usage)
    const families = [
      [['.doc','.docx','.odt'], ['.docx','.odt','.txt','.pdf']],
      [['.xls','.xlsx','.ods'], ['.xlsx','.ods','.csv','.pdf']],
      [['.ppt','.pptx','.odp'], ['.pptx','.odp','.pdf']]
    ]
    const inTypes = families.flatMap(([ins]) => ins)
    const source = await sourcePath(root, rawInput, 32 * 1024 * 1024,
      op === 'recalculate' ? families[1][0] : op === 'render' ? [...inTypes,'.pdf'] : inTypes)
    const inExt = extname(source).toLowerCase()
    const outputs = families.find(([ins]) => ins.includes(inExt))?.[1] ?? []
    check(op === 'render' || (op === 'convert' ? outputs : ['.xlsx','.ods']).includes(ext), 'Wrong output extension')
    await isolated(async dir => {
      if (op !== 'render') {
        await copyFile(await convertIn(dir, source, ext.slice(1)), output, constants.COPYFILE_EXCL)
        return
      }
      let selected = source
      const sheetMode = first === '--sheet'
      if (sheetMode) {
        check(inExt === '.xlsx' && typeof last === 'string', '--sheet requires XLSX and an exact sheet name')
        const { default: ExcelJS } = await import('exceljs')
        const book = new ExcelJS.Workbook()
        await book.xlsx.readFile(source)
        const chosen = book.worksheets.find(s => s.name === last)
        check(chosen, 'Worksheet not found')
        if (areaFlag) {
          check(/^[A-Z]{1,3}[1-9][0-9]{0,6}:[A-Z]{1,3}[1-9][0-9]{0,6}$/.test(area), 'Invalid print area')
          const [a,b] = area.split(':').map(x => chosen.getCell(x))
          check(a.row <= b.row && a.col <= b.col && b.row <= 1048576 && b.col <= 16384, 'Invalid print area')
          chosen.pageSetup.printArea = area
        }
        for (const s of book.worksheets) s.state = s === chosen ? 'visible' : 'hidden'
        book.views = [{ activeTab: book.worksheets.indexOf(chosen), firstSheet: book.worksheets.indexOf(chosen) }]
        selected = join(dir, 'source.xlsx')
        await book.xlsx.writeFile(selected)
      }
      const start = sheetMode ? 1 : Number(first ?? '1'), end = sheetMode ? 1 : Number(last ?? first ?? '1')
      check(Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start
        && end - start < 32 && end <= 10000, 'Select 1..32 pages, using one-based page numbers')
      const input = inExt === '.pdf' ? source : await convertIn(dir, selected, 'pdf')
      tool('pdftoppm', ['-f', String(start), '-l', String(end), '-scale-to', '1440', '-png', input, join(dir, 'page')])
      const files = (await readdir(dir)).filter(name => /^page-\d+\.png$/.test(name))
      check(files.length, 'No pages were rendered')
      for (const f of files) check((await stat(join(dir, f))).size > 8, 'Empty page image')
      await mkdir(output) // exclusive destination; only clean it up if this invocation created it
      try { for (const f of files) await copyFile(join(dir, f), join(output, f), constants.COPYFILE_EXCL) }
      catch (e) { await rm(output, { recursive: true, force: true }); throw e }
    })
  }
  console.log(output)
}
run(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1 })
