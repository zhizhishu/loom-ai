import { describe, expect, it } from 'vitest'
import { hostFeatureError } from './host-services'

describe('unknown Host error presentation', () => {
  it.each(['constructor', '__proto__', 'toString', 'future_host_error'])('keeps %s renderable and retains the actual error detail', code => {
    const error = Object.assign(new Error('upstream detail'), { code })
    expect(hostFeatureError(error)).toBe('upstream detail')
    expect(typeof hostFeatureError({ code })).toBe('string')
  })
})
