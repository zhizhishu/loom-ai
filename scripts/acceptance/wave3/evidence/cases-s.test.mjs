import test from 'node:test'
import assert from 'node:assert/strict'
import { S03, S05, requiredSuites } from './cases-s.mjs'

test('missing hashes and suite commands block without running processes', async () => {
  const c={options:{},terminalCommand(){throw Error('must not spawn')}}
  await assert.rejects(S03(c),error=>error.blocked===true)
  await assert.rejects(S05(c),error=>error.blocked===true)
  assert.equal(requiredSuites.length,7)
})
