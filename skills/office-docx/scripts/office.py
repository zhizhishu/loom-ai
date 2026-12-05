#!/usr/bin/env python3
"""Thin LOOM CLI adapter for DSH tool-office render/convert/recalculate workflows.
MIT Copyright (c) 2026 DeepSeek. See ../LICENSE and ../NOTICE.
Uses system LibreOffice/Poppler, not DSH's private Cordis/officeKit npm services.
"""
import argparse
from pathlib import Path
import shutil
import subprocess
import tempfile


def run(args):
    subprocess.run([str(arg) for arg in args], check=True, timeout=120,
                   stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation', choices=['convert', 'render', 'recalculate'])
    parser.add_argument('input', type=Path)
    parser.add_argument('output', type=Path, help='New file, or new directory for rendered PNGs')
    parser.add_argument('--format', choices=['pdf', 'docx', 'odt', 'txt', 'xlsx', 'ods', 'csv', 'pptx', 'odp'])
    parser.add_argument('--page', type=int, action='append', help='One-based PDF page/slide; repeatable')
    parser.add_argument('--sheet', help='Exact XLSX worksheet name for rendering')
    parser.add_argument('--range', dest='cell_range', help='XLSX print area, e.g. A1:H40; requires --sheet')
    parser.add_argument('--dpi', type=int, default=144)
    args = parser.parse_args()
    source = args.input.resolve(strict=True)
    destination = args.output.resolve()
    extension = source.suffix.lower().lstrip('.')
    families = {'doc': ['pdf', 'docx', 'odt', 'txt'], 'docx': ['pdf', 'docx', 'odt', 'txt'],
                'odt': ['pdf', 'docx', 'odt', 'txt'], 'xls': ['pdf', 'xlsx', 'ods', 'csv'],
                'xlsx': ['pdf', 'xlsx', 'ods', 'csv'], 'ods': ['pdf', 'xlsx', 'ods', 'csv'],
                'ppt': ['pdf', 'pptx', 'odp'], 'pptx': ['pdf', 'pptx', 'odp'], 'odp': ['pdf', 'pptx', 'odp']}
    if not source.is_file() or destination.exists():
        parser.error('Input must be a regular file and output must not already exist')
    if args.operation == 'render':
        if extension not in families and extension != 'pdf':
            parser.error('Unsupported render input')
        if args.format or not 24 <= args.dpi <= 600 or any(page < 1 for page in args.page or []):
            parser.error('Render uses PNG, DPI 24..600 and positive page numbers')
    else:
        if args.page or args.sheet or args.cell_range:
            parser.error('Page/sheet/range selection applies only to rendering')
        if args.operation == 'recalculate':
            if extension not in ['xls', 'xlsx', 'ods'] or args.format not in [None, 'xlsx', 'ods']:
                parser.error('Recalculation requires a workbook and xlsx/ods output')
            args.format = args.format or 'xlsx'
        if not args.format or args.format not in families.get(extension, []):
            parser.error('Unsupported conversion for this input family')
        if destination.suffix.lower() != '.' + args.format:
            parser.error('Output extension must match --format')
    if (args.sheet or args.cell_range) and (extension != 'xlsx' or not args.sheet or args.page):
        parser.error('Worksheet/range selection requires XLSX, --sheet, and no --page')
    if args.page and extension in ['xls', 'xlsx', 'ods']:
        parser.error('Worksheet numbers are not PDF page numbers; use --sheet and --range')
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='loom-office-') as temporary:
        root = Path(temporary)
        copied = root / ('input.' + extension)
        shutil.copyfile(source, copied)
        if args.sheet:
            from openpyxl import load_workbook
            from openpyxl.worksheet.cell_range import CellRange
            workbook = load_workbook(copied, data_only=False)
            if args.sheet not in workbook.sheetnames:
                parser.error('Worksheet does not exist')
            selected = workbook[args.sheet]
            for sheet in workbook:
                sheet.sheet_state = 'visible' if sheet == selected else 'hidden'
            workbook.active = workbook.sheetnames.index(args.sheet)
            if args.cell_range:
                selected.print_area = str(CellRange(args.cell_range))
            workbook.save(copied)
        output_dir = root / 'converted'
        output_dir.mkdir()
        if extension == 'pdf':
            converted = copied
        else:
            soffice = shutil.which('soffice')
            if not soffice:
                parser.error('Missing dependency: soffice')
            target = 'pdf' if args.operation == 'render' else args.format
            # Isolated profile and fixed temporary input: source names never become options.
            run([soffice, '-env:UserInstallation=' + (root / 'profile').as_uri(),
                 '--headless', '--convert-to', target, '--outdir', output_dir, copied])
            converted = output_dir / ('input.' + target)
        if not converted.is_file() or converted.stat().st_size == 0:
            raise RuntimeError('Converter produced no output; original preserved')
        if converted.suffix == '.pdf':
            with converted.open('rb') as file:
                if not file.read(8).startswith(b'%PDF-'):
                    raise RuntimeError('Converter did not return PDF bytes')
        if args.operation == 'render':
            pdftoppm = shutil.which('pdftoppm')
            if not pdftoppm:
                parser.error('Missing dependency: pdftoppm')
            images = root / 'images'
            images.mkdir()
            for page in sorted(set(args.page or [None])):
                selection = [] if page is None else ['-f', page, '-l', page]
                run([pdftoppm, '-png', '-r', args.dpi, *selection, converted, images / 'page'])
            if not list(images.glob('*.png')):
                raise RuntimeError('No rendered images; visual inspection not completed')
            shutil.copytree(images, destination)
        else:
            # Exclusive creation prevents accidental replacement, including a concurrent writer.
            with converted.open('rb') as incoming, destination.open('xb') as outgoing:
                shutil.copyfileobj(incoming, outgoing)
    print(destination)


if __name__ == '__main__':
    main()
