import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {inspect} from './rules.mjs'
import {differences} from './check.mjs'
const sample=JSON.parse(readFileSync(new URL('./fixtures/project.json',import.meta.url),'utf8'))
const entry={web:'web/main.tsx',desktop:'desktop/main.tsx'}
const scan=(over={})=>inspect(new Map(Object.entries({...sample,...over})),['.ln-text-action'],entry)
for(const [rule,title,change,fragment] of [
  ['R1','ProfileMenu CSS moved behind lazy settings',{
    'web/app.css':"@import './shared.css'; .ln-hidden{display:block}",
    'web/settings.css':'.ln-profile-menu {position:fixed}'
  },'web: .ln-profile-menu'],
  ['R2','TSX ln class undefined',{'web/Detached.tsx':"export const El=()=> <i className='ln-unowned'/>"},'.ln-unowned'],
  ['R3','important counted by declaration',{'web/app.css':"@import './shared.css'; /* !important */ .badge{content:'!important';color:red ! important}"},'!important #1'],
  ['R4','remove nowrap from text action',{'web/shared.css':'.ln-text-action{flex:none}.parent .ln-text-action{white-space:nowrap}@media(max-width:900px){.ln-text-action{white-space:nowrap}}'},'white-space:nowrap'],
  ['R4','shrunk action despite nowrap',{'web/shared.css':'.ln-text-action{white-space:nowrap;flex-shrink:0;flex:1}'},'flex-shrink:0'],
  ['R5','duplicated base (even equal declaration)',{'web/settings.css':'.ln-text-action{flex:none}'},'base also in'],
  ['R5','conflicting contextual selector',{'web/shared.css':'.parent>.tag{color:blue}','web/settings.css':'.parent > .tag{color:red}'},'color:'],
  ['R6','orphaned stylesheet',{'web/dead.css':'.d{color:red}'},'stylesheet unreachable'],
  ['R7','dead test target',{'web/dead.css':'.d{color:red}','web/style.test.ts':"const src=new URL('./dead.css',import.meta.url);fs.readFileSync(src,'utf8')"},'web/dead.css'],
  ['R8','invalid CSS enums',{'web/settings.css':'@supports(display:grid){@media print{.x{white-space:none;display:sticky;overflow:none;position:middle}}}'},'white-space: none'],
  ['R9','desktop-only CSS cannot satisfy Web',{'web/app.css':"@import './shared.css';.ln-hidden{display:block}"},'web never loads .ln-profile-menu']
]){
  test(rule+' '+title,()=>{
    const bad=scan(change)[rule]
    assert.ok(bad.some(x=>x.issue.includes(fragment)),JSON.stringify(bad))
    assert.ok(!scan()[rule].some(x=>x.issue.includes(fragment)))
    if(rule==='R8')assert.equal(bad.length,4)
  })
}
test('R1 does not borrow CSS between lazy siblings; R9 sees both reachable chunks',()=>{
  const changed={'web/main.tsx':"const a=lazy(()=>import('./ProfileMenu'));const b=lazySurface(()=>import('./Settings'))",
    'web/ProfileMenu.tsx':"export const El=()=> <i className='settings'/>"}
  assert.ok(scan(changed).R1.some(x=>x.file==='web/ProfileMenu.tsx'))
  assert.deepEqual(scan(changed).R9,[])
})
test('R5 scope, selector, and media context must match for a value conflict',()=>{
  assert.deepEqual(scan({'web/settings.css':'@media print{.host .badge{color:red}}','web/shared.css':'.host .badge{color:blue}.else .badge{color:red}'}).R5.filter(x=>x.issue.includes('color:')),[])
})
test('R8 accepts variables, CSS-wide and multi-keyword syntax',()=>{
  assert.deepEqual(scan({'web/settings.css':'.x{display:inline flow-root;position:var(--p);overflow:hidden auto;white-space:preserve nowrap}.y{display:revert-layer}'}).R8,[])
})
test('baseline rejects both new and stale findings, not line-only moves',()=>{
  assert.deepEqual(differences({R3:['x.css:7 | !important #1','x.css:9 | !important #2'],R6:[]},{R3:['x.css:1 | !important #1'],R6:['old.css:1 | dead']}),
    {added:['R3 x.css:9 | !important #2'],stale:['R6 old.css:1 | dead']})
})

test('R1 lazy shell guarantees its static CSS through descendants and nested lazy cycles',()=>{
  const over={'web/main.tsx':"import('./Shell')",'web/Shell.tsx':"import './app.css'; export {ProfileMenu} from './ProfileMenu'; import('./Inner')",
    'web/Inner.tsx':"import('./Leaf')",'web/Leaf.tsx':"import('./Inner'); export const Leaf=()=> <i className='ln-profile-menu'/>"}
  assert.deepEqual(scan(over).R1,[])
})
test('R1 intersects all static owners and all importers of a shared lazy root',()=>{
  const over={'web/main.tsx':"import('./A'); import('./B')",
    'web/A.tsx':"import './app.css'; export {ProfileMenu} from './ProfileMenu'; import('./Leaf')",
    'web/B.tsx':"export {ProfileMenu} from './ProfileMenu'; import('./Leaf')",
    'web/Leaf.tsx':"export const Leaf=()=> <i className='ln-profile-menu'/>"}
  const bad=scan(over).R1
  assert.ok(bad.some(x=>x.file==='web/ProfileMenu.tsx'&&x.issue.includes('web: .ln-profile-menu')))
  assert.ok(bad.some(x=>x.file==='web/Leaf.tsx'&&x.issue.includes('web: .ln-profile-menu')))
  assert.deepEqual(scan({...over,'web/B.tsx':"import './app.css';"+over['web/B.tsx']}).R1,[])
})
