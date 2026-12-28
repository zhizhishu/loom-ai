import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { PassThrough } from 'node:stream'
import { run, runCapture } from './process-helpers.mjs'
import { runProcess } from './run-process.mjs'

test('process helpers decode UTF-8 across pipe chunks and keep output and exit contracts', async t => {
  const message = '  中文 🚀\n'
  const bytes = Buffer.from(message)
  const spawn = t.mock.method(childProcess, 'spawn', (_command, [code]) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() })
    queueMicrotask(() => {
      const stream = code ? child.stderr : child.stdout
      for (const byte of bytes) stream.write(Buffer.from([byte]))
      stream.end()
      child.emit('close', code)
    })
    return child
  })
  syncBuiltinESMExports()
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports() })
  assert.equal(await run('fixture', [0]), undefined)
  assert.equal(spawn.mock.calls[0].arguments[2].stdio[1], 'ignore')
  for (const capture of [runCapture, runProcess]) assert.equal(await capture('fixture', [0]), message)
  for (const command of [run, runCapture]) {
    await assert.rejects(command('fixture', [7]), { message: 'fixture failed (7): ' + message })
  }
  await assert.rejects(runProcess('fixture', [7]), { message: 'fixture exited with 7: ' + message })
})
