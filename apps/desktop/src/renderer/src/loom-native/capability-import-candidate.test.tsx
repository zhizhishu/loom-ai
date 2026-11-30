import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { SkillImportCandidate } from '@contracts'
import { CapabilityImportCandidate } from './SettingsMachine'

function candidate(importAction: SkillImportCandidate['importAction']): SkillImportCandidate {
  return {
    name: 'loom-skill',
    description: '内置技能候选',
    contentDigest: 'sha256:test',
    riskSummary: { executableFileCount: 0, scriptFileCount: 0, binaryCandidateCount: 0, declaredTools: [] },
    fileCount: 1,
    totalBytes: 64,
    sourcePath: '/tmp/loom-skill',
    existingSkillId: null,
    existingSkillVersion: null,
    existingOrigin: null,
    importAction
  }
}

function row(value: SkillImportCandidate, index = 0): string {
  return renderToStaticMarkup(createElement(CapabilityImportCandidate, {
    candidate: value,
    busy: false,
    index,
    onCommit: vi.fn()
  }))
}

describe('capability import candidate', () => {
  it('explains an official_conflict on and next to the disabled import button', () => {
    const markup = row(candidate('official_conflict'), 2)

    expect(markup).toContain('disabled=""')
    expect(markup).toContain('aria-describedby="capability-import-conflict-2"')
    expect(markup).toContain('id="capability-import-conflict-2"')
    expect(markup).toContain('title="这个名字属于 LOOM 内置技能，导入不能覆盖。"')
    expect(markup).toContain('role="alert"')
    expect(markup).toContain('这个名字属于 LOOM 内置技能，导入不能覆盖。')
    expect(markup).toContain('确认导入')
  })

  it('does not add a conflict note or disable a normal create candidate', () => {
    const markup = row(candidate('create'))

    expect(markup).not.toContain('disabled')
    expect(markup).not.toContain('aria-describedby')
    expect(markup).not.toContain('capability-import-conflict')
    expect(markup).not.toContain('名字属于 LOOM 内置技能')
  })

  it('keeps the update label and a normal enabled button for an update candidate', () => {
    const markup = row(candidate('update'))

    expect(markup).toContain('确认更新这个版本')
    expect(markup).not.toContain('disabled')
  })
})
