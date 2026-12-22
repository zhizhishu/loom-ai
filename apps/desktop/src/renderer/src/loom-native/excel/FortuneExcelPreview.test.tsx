import { describe, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import { utils,write } from '@e965/xlsx'
import { renderToStaticMarkup } from 'react-dom/server'
import { convertExcel } from './convert'
import { TableFallback } from './FortuneExcelPreview'

const limits = {maxBytes: 3_000_000,maxCells:100_000,timeoutMs:5000}
const bytes = (s: string) => new TextEncoder().encode(s)

describe('read-only workbook adapter', () => {
  it('preserves sheets, merges, frozen rows, styles and saved formulas from an actual XLSX', async () => {
    const wb = new ExcelJS.Workbook(); const a=wb.addWorksheet('甲'); wb.addWorksheet('乙')
    a.views=[{state:'frozen',ySplit:1}]; a.mergeCells('A1:B1'); a.getCell('A1').value='栏目'
    a.getCell('A1').font={bold:true}; a.getCell('A1').fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF22CC66'}}
    a.getCell('A1').border={bottom:{style:'thin',color:{argb:'FF113366'}}}
    a.getCell('A2').value={formula:'1+2',result:3}; a.getColumn(1).width=22; a.getRow(1).height=30
    const result=await convertExcel(new Uint8Array(await wb.xlsx.writeBuffer()),'xlsx',limits)
    expect(result.sheets.map(s=>s.name)).toEqual(['甲','乙'])
    expect(result.sheets[0].config).toMatchObject({merge:{'0_0':{rs:1,cs:2}},rowlen:{0:40},columnlen:{0:159}})
    expect(result.sheets[0].config?.borderInfo?.length).toBeGreaterThan(0)
    expect(result.sheets[0].frozen?.type).toBe('rangeRow')
    expect(result.sheets[0].celldata?.[0].v).toMatchObject({v:'栏目',bl:1,bg:'#22CC66'})
    expect(result.sheets[0].celldata?.find(c=>c.r===1)?.v).toMatchObject({v:3,f:'=1+2'})
  })
  it('reads real legacy BIFF and never guesses HTML as an XLS',async()=>{
    const wb=utils.book_new();utils.book_append_sheet(wb,utils.aoa_to_sheet([['BIFF',12]]),'Old')
    const value=await convertExcel(new Uint8Array(write(wb,{bookType:'biff8',type:'array'})),'xls',limits)
    expect(value.sheets[0].celldata?.[0].v?.v).toBe('BIFF')
    await expect(convertExcel(bytes('<html/>'),'xls',limits)).rejects.toThrow('invalid')
  })
  it('keeps CSV/TSV fields literal including quoted delimiters and leading zeros',async()=>{
    const csv=await convertExcel(bytes('"a,b",=1+2,007'),'csv',limits)
    expect(csv.sheets[0].celldata?.map(c=>[c.v?.v,c.v?.f])).toEqual([['a,b',undefined],['=1+2',undefined],['007',undefined]])
    const tsv=await convertExcel(bytes('甲\t乙'),'tsv',limits)
    expect(renderToStaticMarkup(<TableFallback value={tsv}/>)).toContain('<td>乙</td>')
  })
  it('declines over-budget bytes and invalid UTF-8',async()=>{
    await expect(convertExcel(bytes('a,b'),'csv',{...limits,maxBytes:2})).rejects.toThrow('tooLarge')
    await expect(convertExcel(new Uint8Array([0xc0]),'csv',limits)).rejects.toThrow('encoding')
  })
  it('provides a bounded table for a large rectangular CSV',async()=>{
    const v=await convertExcel(bytes('a,b,c\nd,e,f'),'csv',{...limits,maxCells:3})
    expect(v.tableOnly).toBe(true)
    expect(renderToStaticMarkup(<TableFallback value={v}/>)).toContain('<td>e</td>')
  })
})
