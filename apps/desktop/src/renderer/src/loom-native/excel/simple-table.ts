import Papa from 'papaparse'
import {read,utils} from '@e965/xlsx'
import { XlsxPreviewArchive } from './xlsx-archive'
import { ExcelPreviewError } from './error'
import type { ExcelFormat } from './format'
import type { ExcelPreview } from './model'

// Preserve only bounded, inert display values. Never evaluate formulas or resolve hyperlinks.
export function sampleSpreadsheet(bytes:Uint8Array<ArrayBuffer>,format:ExcelFormat,expansionLimit=48*1024*1024):ExcelPreview {
    let pages: Array<{name: string; rows: unknown[][]}>
    if (format === 'csv' || format === 'tsv') {
      const encoding = bytes[0]===255 && bytes[1]===254 ? 'utf-16le' : bytes[0]===254 && bytes[1]===255 ? 'utf-16be' : 'utf-8'
      const text = new TextDecoder(encoding,{fatal:true}).decode(bytes)
      const sample=Papa.parse<string[]>(text,{delimiter: format==='csv'?',':'\t',preview:100})
      pages=[{name:format.toUpperCase(),rows:sample.data}]
    } else {
      if (format === 'xlsx') new XlsxPreviewArchive(bytes, expansionLimit) // Check ZIP entries before passing bytes to another parser.
      if (format==='xls' && !([0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1].every((v,i)=>bytes[i]===v) ||
        (bytes[0]===9 && [0,2,4,8].includes(bytes[1])))) throw new ExcelPreviewError('invalid')
      const wb=read(bytes,{type:'array',sheetRows:100,cellFormula:false,cellHTML:false})
      pages=wb.SheetNames.filter((_,i)=>!wb.Workbook?.Sheets?.[i]?.Hidden).slice(0,8).map(name => {
        const sh=wb.Sheets[name]
        const r=utils.decode_range(sh['!ref'] || 'A1')
        const rows=utils.sheet_to_json<unknown[]>(sh,{header:1,raw:false,range:{s:{r:0,c:0},e:{r:Math.min(99,r.e.r),c:Math.min(23,r.e.c)}}})
        return {name,rows}
      })
    }
    return {tableOnly:true,missingResults:0,unsupportedFeatures:[],sheets:pages.map(({name,rows},i)=>({
      id:String(i+1),name,order:i,status:i===0?1:0,row:rows.length,column:Math.min(24,Math.max(1,...rows.map(r=>r.length))),
      celldata:rows.flatMap((row,r)=>row.slice(0,24).map((v,c)=>({r,c,v:{m:String(v??'')}})).filter(Boolean))
    }))}
}
