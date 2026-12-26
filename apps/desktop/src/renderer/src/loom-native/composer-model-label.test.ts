import { describe, expect, it } from 'vitest'
import type { ModelDescriptor } from '@contracts'
import { defaultModel, modelChoices, modelDisplayName, modelShortName, modelSourceLabel } from './composer-model-label'

const row = (id: string, displayName = id, extra: Partial<ModelDescriptor> = {}): ModelDescriptor =>
  ({ id, displayName, isDefault: false, hidden: false, deprecated: false, options: [], ...extra })

describe('model labels preserve routing identities', () => {
  it('uses readable short names without chopping a genuine display name', () => {
    const pi = 'pi://model?' + new URLSearchParams({ provider: 'provider', id: 'team/flash' })
    const dsh = JSON.stringify(['native/team', 'model/flash'])
    expect(modelDisplayName(row(pi))).toBe('flash')
    expect(modelDisplayName(row(pi, 'team/flash'))).toBe('flash')
    expect(modelDisplayName(row(dsh, dsh, { runtimeMetadata: { dshSource: 'native' } }))).toBe('flash')
    expect(modelShortName({ mode: 'explicit', modelId: dsh, dshSource: 'native', options: {} })).toBe('flash')
    expect(modelDisplayName(row('provider/flash', 'Flash / High'))).toBe('Flash / High')
  })

  it('uses concrete defaults and excludes only this engine’s entire reserved ID', () => {
    const real = row('vendor/runtime-default', 'Real model', { isDefault: true })
    const unrelated = row('vendor://runtime-default', 'Other real selection')
    const sentinel = row('claude-code://runtime-default', 'Internal default')
    const rows = [sentinel, real, unrelated]
    const choices = modelChoices(rows, 'claude-code-cli')
    expect(choices).toEqual([real, unrelated])
    expect(defaultModel(rows, choices)).toBe(real)
    expect(modelChoices(rows, 'pi')).toEqual(rows)
  })

  it('shows route details only where names collide or a DSH source is already shown', () => {
    const unique = row('provider/unique', 'Unique')
    const one = row('a/flash'), two = row('b/flash')
    const rows = [unique, one, two]
    expect(modelSourceLabel(unique, rows)).toBe('')
    expect(modelSourceLabel(one, rows)).toBe('a')
    expect(modelSourceLabel(two, rows)).toBe('b')
    const native = row(JSON.stringify(['provider', 'flash']), 'Flash', { runtimeMetadata: { dshSource: 'native' } })
    const web = row(native.id, 'Flash', { runtimeMetadata: { dshSource: 'web' } })
    expect(modelSourceLabel(native, [native, web], 'deepseek-harness')).toBe('native · provider')
    expect(modelSourceLabel(web, [native, web], 'deepseek-harness')).toBe('web · provider')
  })
})
