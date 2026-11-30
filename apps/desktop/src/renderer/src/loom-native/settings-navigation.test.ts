import { describe, expect, it, vi } from 'vitest'
import { guardedSettingsTask, type SettingsLeaveGuard } from './settings-navigation'

describe('guarded settings navigation', () => {
  it('waits for the actual navigation promise after leaving is allowed', async () => {
    let finish = () => {}
    const pending = new Promise<void>(resolve => { finish = resolve })
    const task = vi.fn(() => pending)
    const done = vi.fn()
    const result = guardedSettingsTask(leave => leave(), task).then(done)
    await Promise.resolve()
    expect(task).toHaveBeenCalledOnce()
    expect(done).not.toHaveBeenCalled()
    finish()
    await result
    expect(done).toHaveBeenCalledOnce()
  })

  it('settles keeping the draft without navigating or hanging the creator', async () => {
    let leave = () => {}
    let keep = () => {}
    const guard: SettingsLeaveGuard = (next, stay) => { leave = next; keep = stay! }
    const task = vi.fn(async () => {})
    const result = guardedSettingsTask(guard, task)
    expect(task).not.toHaveBeenCalled()
    keep()
    await result
    leave()
    await Promise.resolve()
    expect(task).not.toHaveBeenCalled()
  })

  it('navigates once only after confirming discard', async () => {
    let leave = () => {}
    const task = vi.fn(async () => {})
    const result = guardedSettingsTask(next => { leave = next }, task)
    expect(task).not.toHaveBeenCalled()
    leave()
    leave()
    await result
    expect(task).toHaveBeenCalledOnce()
  })

  it('returns a delayed navigation failure to the creator', async () => {
    let leave = () => {}
    const result = guardedSettingsTask(next => { leave = next }, () => { throw new Error('navigation failed') })
    leave()
    await expect(result).rejects.toThrow('navigation failed')
  })
})
