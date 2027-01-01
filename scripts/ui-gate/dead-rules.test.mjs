import {test} from 'node:test'
import assert from 'node:assert/strict'
import {inspect} from './rules.mjs'
import {advisory,budget,differences} from './check.mjs'

const entries={desktop:'desktop.tsx',web:'web.tsx'}
function scan(css,src={},report={}) {
  const files=new Map(Object.entries({'desktop.tsx':"import './style.css'; import('./Pane')",
    'web.tsx':"export {Badge} from './Badge'", 'Badge.tsx':"export const Badge=()=> <span className='badge'/>",
    'Pane.tsx':"export const pane=<i className={`ln-pane-${kind}`}/>",'style.css':css,...src}))
  return inspect(files,[],entries,report)
}
test('R10 follows both roots and lazy imports, but not test and unmounted modules',()=>{
  const src={'badge.test.tsx':"export const v=<b className='test-only'/>",
    'Removed.tsx':"export const v=<b className='gone-pane'/>",
    'desktop.tsx':"import './style.css'; import('./Pane'); import type {V} from './Removed'"}
  const css='.badge, .ln-pane-wide, .gone-pane, .test-only {color:red}'
  assert.deepEqual(scan(css,src).R10.map(x=>x.subject),['.gone-pane','.test-only'])
  src['web.tsx']="export {Badge} from './Badge'; import './Removed'"
  assert.deepEqual(scan(css,src).R10.map(x=>x.subject),['.test-only'])
})
test('R10 retains DOM mutations, class helpers, data maps and state modifiers; requires compound bases',()=>{
  const src={'web.tsx':"el.classList.add('dom-tag'); el.classList.toggle('dom-open',on); el.className='on-dom'; const data={nav:'from-map'}; const v=<i className={clsx(cn('base',{'object-key':ready}),data[key])}/>"}
  const css='.dom-tag,.dom-open,.on-dom,.from-map,.base,.object-key,.is-active,.has-data,.missing.is-active{color:red}'
  assert.deepEqual(scan(css,src).R10.map(x=>x.subject),['.missing.is-active'])
})
test('R10 never drops live arms in selector lists, negations, alternative pseudos or attribute values',()=>{
  const report={}
  const css=".lost,\n.badge:not(.lost),\n:is(.lost,.badge),.badge[title='.lost'],.badge:has(:where(.lost,.badge)){\n color:red\n}\n"+
    ".lost.is-active{\n color:blue\n}\n.lost-again{}.badge{}\n@media print{.badge:has(.lost,.absent){}}"
  const rows=scan(css,{},report).R10
  assert.equal(rows.length,4)
  const [f]=report.files
  assert.equal(f.mixed.length,1);assert.deepEqual(f.mixed[0].deadSelectors,[{selector:'.lost',missing:['lost']}])
  assert.deepEqual(f.rules.map(r=>[r.line,r.endLine]),[[6,8],[9,9],[10,10]])
  assert.equal(f.totalLines,10);assert.equal(f.deadLines,3)
})
test('R10 keeps composed producer prefixes, not templates in unrelated IDs, durations or titles',()=>{
  const src={'web.tsx':"const prefix='nav-'; const secs=n=>`\${n}s`; const el=<i title='label-only' id={`other-\${id}`} className={prefix+mode}/>; el.classList.add(`tag-\${mode}`); const ex=<i className={['kind',tone].join('-')}/>"}
  const css='.label-only,.other-red,.controls,.nav-wide,.tag-ok,.kind-warm{color:red}'
  assert.deepEqual(scan(css,src).R10.map(x=>x.subject),['.controls','.label-only','.other-red'])
})
test('R10 retains prefixed values passed through custom props, returned helpers and data tables',()=>{
  const src={'web.tsx':"import {choices, helper} from './map'; const p=<Row variant={`indirect-\${mode}`}/>; const x=<i className={choices[id].value}/>; el.classList.add(helper(mode))",
    'map.ts':"export const choices=[{value:`from-table-\${key}`}]; export const helper=v=>`from-helper-\${v}`"}
  assert.deepEqual(scan('.indirect-on,.from-table-off,.from-helper-ready{}',src).R10,[])
})
test('R10 keeps enumerated prop values used directly in a className',()=>{
  const src={'web.tsx':"function Attachment({presentation}:{presentation:'composer'|'user-timeline'}){ return <b className={`card \${presentation==='composer'?'compose':presentation}`}/> }"}
  assert.deepEqual(scan('.user-timeline,.compose,.not-a-presentation{}',src).R10.map(r=>r.subject),['.not-a-presentation'])
})
test('R10 ignores line moves and reports both new and retired selectors without failing',()=>{
  const before=budget(scan('@media print{.lost{}}'))
  const delta=css=>differences({R10:scan(css).R10},{R10:before.R10})
  assert.deepEqual(delta('\n@media print{\n.lost { } }'),{added:[],stale:[]})
  assert.equal(delta('@media print{.lost{}.new-orphan{}}').added.length,1)
  assert.equal(delta('@media print{.lost{}.lost{}}').added.length,1)
  assert.equal(delta('@media screen{.lost{}}').added.length,1)
  assert.equal(delta('').stale.length,1)
  const report=advisory({R10:scan('.replacement{}').R10},before)
  assert.equal(report.ok,true)
  assert.match(report.summary,/1 added, 1 stale/)
})
