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

  it('drops blank, duplicate, non-boolean and malformed-permission rows while keeping valid items', async () => {
    const compatible = {
      ...skill, id: 'skill:compatible', slug: 'compatible',
      disclosure: { writesMarkdownOnly: true, runsLocalCommand: false, touchesExternalCliConfig: false, summary: 'Review' }
    }
    const builtinSkill = {
      ...skill, id: 'skill:code-review', slug: 'code-review', sourceLabel: 'LOOM 精选', markdownPreview: '# Code Review'
    }
    const httpMcp = {
      ...mcp, id: 'mcp:github', slug: 'github', sourceLabel: 'LOOM 精选',
      sourceUrl: 'https://github.com/github/github-mcp-server', transport: 'http',
      defaultEndpoint: 'https://api.githubcopilot.com/mcp/', defaultArgs: [],
      requiredEnvKeys: [], requiredHeaderKeys: ['Authorization'],
      disclosure: { writesMarkdownOnly: false, runsLocalCommand: false, accessesRemoteNetwork: true,
        requiresCredentials: true, touchesExternalCliConfig: false, summary: 'GitHub' }
    }
    const duplicate = { ...skill, id: 'skill:duplicate', slug: 'duplicate' }
    const malformed = [
      null,
      { ...skill, id: '' },
      { ...skill, id: '   ' },
      { ...skill, id: ' skill:padded' },
      { ...skill, slug: '  ' },
      { ...skill, name: ' ' },
      { ...skill, sourceLabel: '' },
      { ...skill, summary: null },
      { ...skill, installed: 'false' },
      { ...skill, installed: 0 },
      { ...skill, installed: undefined },
      { ...skill, disclosure: null },
      { ...skill, disclosure: [] },
      { ...skill, disclosure: { ...skill.disclosure, touchesExternalCliConfig: true } },
      { ...skill, disclosure: { ...skill.disclosure, writesMarkdownOnly: 'true' } },
      { ...skill, disclosure: { ...skill.disclosure, runsLocalCommand: 0 } },
      { ...skill, disclosure: { ...skill.disclosure, accessesRemoteNetwork: 'no' } },
      { ...skill, disclosure: { ...skill.disclosure, requiresCredentials: 1 } },
      { ...skill, disclosure: { ...skill.disclosure, summary: 1 } },
      { ...skill, disclosure: { ...skill.disclosure, writesMarkdownOnly: false } },
      { ...skill, disclosure: { ...skill.disclosure, runsLocalCommand: true } },
      { ...skill, id: 'mcp:filesystem' },
      { ...mcp, id: 'skill:filesystem' },
      { ...mcp, id: 'mcp:bad-transport', slug: 'bad-transport', transport: 'sse' },
      { ...mcp, id: 'mcp:bad-disclosure', slug: 'bad-disclosure',
        disclosure: { ...mcp.disclosure, writesMarkdownOnly: true } },
      { ...mcp, id: 'mcp:bad-args', slug: 'bad-args', defaultArgs: 'not-an-array' },
      { ...mcp, id: 'mcp:bad-env', slug: 'bad-env', requiredEnvKeys: [''] },
      duplicate,
      { ...duplicate, name: 'Duplicate again' },
      { ...skill, kind: 'hook' }
    ]
    const page = { source: 'curated', fetchedAt: null, fallbackReason: null,
      items: [skill, mcp, compatible, builtinSkill, httpMcp, ...malformed] }
    const request = vi.fn().mockResolvedValue(page)
    const result = await listMarketplace({ request } as McpRpc, { kind: 'all' })
    expect(result).toEqual({ ...page, items: [skill, mcp, compatible, builtinSkill, httpMcp] })
    expect(request.mock.calls).toEqual([['marketplace.catalog.list', { kind: 'all' }]])
  })

  it('rejects malformed rows before install without sending a request', async () => {
    const request = vi.fn()
    await expect(installMarketplaceSkill({ request } as McpRpc,
      { ...skill, installed: 'false' } as unknown as MarketplaceCatalogItem)).rejects.toThrow('marketplace.invalid_skill')
    await expect(installMarketplaceSkill({ request } as McpRpc,
      { ...skill, disclosure: { ...skill.disclosure, runsLocalCommand: 'no' } } as unknown as MarketplaceCatalogItem))
      .rejects.toThrow('marketplace.invalid_skill')
    await expect(installMarketplaceMcp({ request } as McpRpc,
      { ...mcp, installed: 1 } as unknown as MarketplaceCatalogItem, 'revision', 'host', new FormData()))
      .rejects.toThrow('marketplace.invalid_mcp')
    await expect(installMarketplaceMcp({ request } as McpRpc,
      { ...mcp, disclosure: { ...mcp.disclosure, touchesExternalCliConfig: true } } as unknown as MarketplaceCatalogItem,
      'revision', 'host', new FormData())).rejects.toThrow('marketplace.invalid_mcp')
    expect(request).not.toHaveBeenCalled()
  })
})
