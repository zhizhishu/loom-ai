import { describe, expect, it } from 'vitest'
import { translateUi } from '../interface-language'
import { visibleSettingsSections } from './settings-sections'
import { searchWorkspaceDestinations } from './workspace-destinations'

const hits = (query: string, language: 'en' | 'zh-CN' = 'zh-CN') =>
  searchWorkspaceDestinations(query, source => translateUi(language, source)).map(hit => `${hit.kind}:${hit.id}`)

describe('workspace navigation destinations', () => {
  it.each([
    ['  ＭＣＰ  ', 'settings:connections'],
    ['settings model', 'settings:runtime'],
    ['FOLDER', 'settings:workspace'],
    ['pair', 'settings:devices'],
    ['定时', 'page:automations'],
    ['automation', 'page:automations'],
    ['threads', 'page:threads']
  ])('finds %s in either interface language', (query, destination) => {
    expect(hits(query)).toEqual([destination])
    expect(hits(query, 'en')).toEqual([destination])
  })

  it('uses the visible settings table in sidebar order, including translated group and section names', () => {
    const sections = visibleSettingsSections()
    expect(hits('设置')).toEqual(sections.map(section => 'settings:' + section.id))
    expect(hits('settings')).toEqual(hits('设置'))
    expect(hits('Computer & engines', 'en')).toEqual(sections.filter(section => section.group === 'machine').map(section => 'settings:' + section.id))
    expect(hits('Data & diagnostics', 'en')).toEqual(['settings:diagnostics'])
  })

  it('excludes management by default and only includes it for explicit admin visibility', () => {
    for (const query of ['invite 成员', '审计 audit', 'mail 邮箱']) {
      expect(hits(query)).toEqual([])
      expect(searchWorkspaceDestinations(query, key => key, { admin: false })).toEqual([])
      expect(searchWorkspaceDestinations(query, key => key, { admin: true }).map(hit => hit.id)).toEqual(['users'])
    }
  })

  it('keeps blank searches for quick open and does not offer executable shortcuts', () => {
    expect(hits('   ')).toEqual([])
    expect(hits('new thread')).toEqual([])
    expect(hits('run automation')).toEqual([])
  })
})
