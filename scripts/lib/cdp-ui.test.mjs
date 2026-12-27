import assert from 'node:assert/strict'
import test from 'node:test'
import { clickWithPointer, evaluate } from './cdp-ui.mjs'

function stubCdp(responses) {
  const calls = []
  return {
    calls,
    async send(method, params) {
      calls.push({ method, params })
      return responses.shift()
    }
  }
}

test('evaluate sends Runtime.evaluate params and preserves error branches', async () => {
  const cdp = stubCdp([{ result: { result: { value: 42 } } }])
  assert.equal(await evaluate(cdp, '6 * 7'), 42)
  assert.deepEqual(cdp.calls, [{ method: 'Runtime.evaluate', params: { expression: '6 * 7', awaitPromise: false, returnByValue: true } }])
  const awaited = stubCdp([{ result: { result: { value: 'ok' } } }])
  assert.equal(await evaluate(awaited, 'Promise.resolve("ok")', true), 'ok')
  assert.deepEqual(awaited.calls[0].params, { expression: 'Promise.resolve("ok")', awaitPromise: true, returnByValue: true })
  assert.equal(await evaluate(stubCdp([{}]), 'x'), undefined)
  await assert.rejects(evaluate(stubCdp([{ result: { exceptionDetails: { exception: { description: 'boom' }, text: 'ignored' } } }]), 'x'), { message: 'boom' })
  await assert.rejects(evaluate(stubCdp([{ result: { exceptionDetails: { text: 'bad expr' } } }]), 'x'), { message: 'bad expr' })
  await assert.rejects(evaluate(stubCdp([{ result: { exceptionDetails: {} } }]), 'bad()'), { message: 'Evaluation failed: bad()' })
})

test('clickWithPointer moves, presses, releases and rejects unclickable targets', async () => {
  const expression = `document.querySelector('.target')`
  const cdp = stubCdp([{ result: { result: { value: { x: 10, y: 20 } } } }])
  await clickWithPointer(cdp, expression, 'the target button')
  assert.equal(cdp.calls.length, 4)
  assert.match(cdp.calls[0].params.expression, /const node = document\.querySelector\('\.target'\)/)
  assert.match(cdp.calls[0].params.expression, /node\.disabled/)
  assert.match(cdp.calls[0].params.expression, /box\.width <= 0 \|\| box\.height <= 0/)
  assert.deepEqual(cdp.calls.slice(1), [
    { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 10, y: 20 } },
    { method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 10, y: 20, button: 'left', clickCount: 1 } },
    { method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', x: 10, y: 20, button: 'left', clickCount: 1 } }
  ])
  const blocked = stubCdp([{ result: { result: { value: null } } }])
  await assert.rejects(clickWithPointer(blocked, expression, 'the target button'), { message: 'Could not find the target button' })
  assert.equal(blocked.calls.length, 1)
})
