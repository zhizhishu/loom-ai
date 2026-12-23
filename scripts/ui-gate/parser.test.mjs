import {test} from 'node:test'
import assert from 'node:assert/strict'
import {parseCss,classesIn} from './css.mjs'
import {parseModule} from './module.mjs'

test('comments, quoted punctuation, nested groups and compact selectors retain locations',()=>{
  const css='/* .fake{color:red} */\n@layer ui{@media (width<500px){@supports (display:grid){@container pane (width>200px){.one,:is(.two,.three)[title=".fake"]{content:"/* ; } */";display:grid!important}}}}}'
  const {rules:[r]}=parseCss(css)
  assert.deepEqual(r.selectors.flatMap(classesIn),['one','two','three'])
  assert.equal(r.ctx.length,4); assert.equal(r.decls[0].value,'"/* ; } */"')
  assert.deepEqual(r.decls[1],{property:'display',value:'grid',important:true,line:2})
})
test('JSX names and runtime import edges, not comments, prop comparisons or erased imports',()=>{
  const src="import type {T} from './erased';import {type K} from './also-erased';export {A} from './live';type L=typeof import('./never');const p=lazy(()=>import('./later'));const c=mode==='wrong'?'ln-on':'ln-off';const el=<div className={c} title='wrong'/>"
  const scan=parseModule('x.tsx',src)
  assert.deepEqual(scan.eager,['./live']);assert.deepEqual(scan.lazy,['./later'])
  assert.deepEqual([...scan.uses.keys()],['ln-on','ln-off'])
})

test('templates preserve whole known classes, not unknown dynamic prefixes',()=>{
  const src='const v=<i className={`ln-base${on ? " is-on" : ""} status-${ready ? "yes" : "no"} scope-${runtime} end`}/>'
  assert.deepEqual([...parseModule('x.tsx',src).uses.keys()].sort(),['end','is-on','ln-base','status-no','status-yes'])
})
