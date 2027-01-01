import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {inspect} from './rules.mjs'
import {advisory,budget,differences} from './check.mjs'
const sample=JSON.parse(readFileSync(new URL('./fixtures/project.json',import.meta.url),'utf8'))
const entry={web:'web/main.tsx',desktop:'desktop/main.tsx'}
const scan=(over={})=>inspect(new Map(Object.entries({...sample,...over})),['.ln-text-action'],entry)
for(const [rule,title,change,fragment] of [
  ['R1','ProfileMenu CSS moved behind lazy settings',{
    'web/app.css':"@import './shared.css'; .ln-hidden{display:block}",
    'web/settings.css':'.ln-profile-menu {position:fixed}'
  },'web: .ln-profile-menu'],
  ['R2','TSX ln class undefined',{'web/Detached.tsx':"export const El=()=> <i className='ln-unowned'/>"},'.ln-unowned'],
  ['R3','important counted by declaration',{'web/app.css':"@import './shared.css'; /* !important */ .badge{content:'!important';color:red ! important}"},'!important:'],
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
test('R1/R2/R9 ignore state modifiers but still flag the same element’s missing base',()=>{
  const file='web/ProfileMenu.tsx',found=scan({[file]:"export const ProfileMenu=()=> <div className='ln-unowned is-expanded has-errors'/>"})
  for(const rule of ['R1','R2','R9']){
    const own=found[rule].filter(x=>x.file===file)
    assert.ok(own.length)
    assert.ok(own.every(x=>x.subject.endsWith('.ln-unowned')))
  }
})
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
test('baseline keys survive line moves; repeated JSX sites are advisory',()=>{
  const key='web/Repeat.tsx',make=n=>({[key]:'export const Items=()=> <>'+Array(n).fill("<i className='ln-gap ln-gap'/>").join('\n')+'</>'})
  const original=scan(make(2))
  assert.deepEqual(budget(original).R2,[[key,'.ln-gap',2]])
  assert.deepEqual(differences(scan({[key]:'\n\n'+make(2)[key]}),budget(original)),{added:[],stale:[]})
  const increased=advisory(scan(make(3)),budget(original))
  assert.equal(increased.ok,true)
  assert.match(increased.added.join('\n'),/ln-gap \[2 -> 3\]/)
  assert.equal(advisory(original,null).ok,true)
  assert.match(differences(scan(make(1)),budget(original)).stale.join('\n'),/ln-gap \[2 -> 1\]/)
})
test('line numbers and CSS values are diagnostics, not selector/property identity',()=>{
  const b=budget(scan({'web/settings.css':'.tag { position:middle; position:wrong }'}))
  assert.deepEqual(b.R8,[['web/settings.css','.tag | position',2]])
  assert.deepEqual(differences(scan({'web/settings.css':'\n.tag{position:incorrect;position:bad}'}),b),{added:[],stale:[]})
  assert.match(differences(scan({'web/settings.css':'.tag{position:fixed}'}),b).stale.join('\n'),/R8 web\/settings.css \| .tag \| position \[2 -> 0\]/)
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

test('layers are unconditional for button bases, but do not erase media or create same-tier conflicts',()=>{
  const wrapped={'web/shared.css':'@layer components{.ln-text-action{white-space:nowrap;flex:none}.host .tag{color:blue}}','web/settings.css':'@layer legacy{.host .tag{color:red}}'}
  assert.deepEqual(scan(wrapped).R4,[])
  assert.deepEqual(scan(wrapped).R5.filter(x=>x.issue.includes('color:')),[])
  assert.ok(scan({...wrapped,'web/settings.css':'@layer components{.host .tag{color:red}}'}).R5.some(x=>x.issue.includes('color:')))
  assert.ok(scan({...wrapped,'web/shared.css':'@layer components{@media print{.ln-text-action{white-space:nowrap;flex:none}}}'}).R4.length)
  const subject=css=>scan({'web/settings.css':css}).R10.map(r=>r.subject)
  assert.deepEqual(subject('@layer components{@media print{.unproduced-layer-test{color:red}}}'),subject('@media print{.unproduced-layer-test{color:red}}'))
})
