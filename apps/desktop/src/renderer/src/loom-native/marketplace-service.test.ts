// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import type { MarketplaceCatalogItem } from '@contracts'
import type { McpRpc } from './mcp-service'
import { filterMarketplace, installMarketplaceMcp, installMarketplaceSkill, listMarketplace } from './marketplace-service'

const skill: MarketplaceCatalogItem = {
  id: 'skill:review', kind: 'skill', name: 'Review', slug: 'review', summary: '', sourceLabel: 'LOOM',
  riskLevel: 'low', defaultLocation: 'host', installed: false,
  disclosure: { writesMarkdownOnly: true, runsLocalCommand: false, accessesRemoteNetwork: false,
    requiresCredentials: false, touchesExternalCliConfig: false, summary: '' }
}
const mcp: MarketplaceCatalogItem = {
  ...skill, id: 'mcp:filesystem', kind: 'mcp', name: 'Files', slug: 'filesystem', riskLevel: 'high',
  defaultLocation: 'node', transport: 'stdio', defaultEndpoint: 'npx', defaultArgs: ['-y', 'files'],
  disclosure: { ...skill.disclosure, writesMarkdownOnly: false, runsLocalCommand: true }
}

describe('managed plugin marketplace', () => {
  it('keeps the cache timestamp, excludes Hooks and filters the two dimensions independently', async () => {
    const page = { source: 'cache', fetchedAt: '2026-12-01T12:00:00Z', fallbackReason: 'offline',
      items: [skill, mcp, { ...skill, kind: 'hook' }] }
    const request = vi.fn().mockResolvedValue(page)
    const result = await listMarketplace({ request } as McpRpc, { kind: 'all', forceRefresh: true })
    expect(request).toHaveBeenCalledWith('marketplace.catalog.list', { kind: 'all', forceRefresh: true })
    expect(result).toEqual({ ...page, items: [skill, mcp] })
    expect(filterMarketplace(result.items, 'all', 'node')).toEqual([mcp])
    expect(filterMarketplace(result.items, 'skill', 'all')).toEqual([skill])
    expect(filterMarketplace(result.items, 'skill', 'node')).toEqual([])
  })

  it('sends only the Skill identity and source, never a preview or an assignment', async () => {
    const request = vi.fn().mockResolvedValue({ status: 'rejected' })
    const sourceUrl = 'https://skills.sh/example/review'
    const result = await installMarketplaceSkill({ request } as McpRpc, { ...skill, sourceUrl, markdownPreview: 'preview' })
    expect(result.status).toBe('rejected')
    expect(request.mock.calls).toEqual([['marketplace.skill.install', { itemId: skill.id, sourceUrl }]])
  })

  it('uses the saved digest, explicit location and fixed arguments; ignores unrelated form fields', async () => {
    const request = vi.fn().mockResolvedValue({ status: 'conflict' })
    const form = new FormData()
    form.set('name', 'files')
    form.set('directory', '/example')
    form.set('command', 'other')
    form.set('headers:Token', 'synthetic')
    const result = await installMarketplaceMcp({ request } as McpRpc, mcp, 'revision', 'host', form)
    expect(result.status).toBe('conflict')
    expect(request.mock.calls).toEqual([['marketplace.mcp.install', {
      itemId: mcp.id, name: 'files', executionLocation: 'host', expectedConfigDigest: 'revision',
      args: ['-y', 'files', '/example']
    }]])
  })
})
