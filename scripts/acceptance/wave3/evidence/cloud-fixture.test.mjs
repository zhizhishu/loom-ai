import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve, join } from 'node:path'
import { inside, startCloudFixture } from './cloud-fixture.mjs'

test('fixture path containment rejects root and traversal without touching files',()=>{
  const root=resolve('scripts/acceptance/wave3/evidence')
  assert.equal(inside(root,join(root,'repo')),join(root,'repo'))
  assert.throws(()=>inside(root,root))
  assert.throws(()=>inside(root,join(root,'..','escape')))
})
test('absent packaged assets block without launching services',async()=>{
  await assert.rejects(startCloudFixture({out:resolve('scripts/acceptance/wave3/evidence')}),error=>error.blocked===true)
})
