import type {
  MarketplaceCatalogItem, MarketplaceCatalogParams, MarketplaceCatalogResponse,
  MarketplaceMcpInstallParams, MarketplaceSkillInstallParams, MarketplaceSkillInstallResult,
  McpExecutionLocation, McpMutationResult
} from '@contracts'
import type { McpRpc } from './mcp-service'

// Only Core contacts the catalog, selects a pinned file or template, and writes to LOOM.
export async function listMarketplace(rpc: McpRpc, params: MarketplaceCatalogParams): Promise<MarketplaceCatalogResponse> {
  const catalog = await rpc.request<MarketplaceCatalogResponse>('marketplace.catalog.list', params)
  if (!catalog || !['online', 'cache', 'curated'].includes(catalog.source) || !Array.isArray(catalog.items)) {
    throw new Error('marketplace.invalid_catalog')
  }
  return { ...catalog, items: catalog.items.filter(isPublicItem) }
}

function isPublicItem(item: MarketplaceCatalogItem): boolean {
  if (!item || item.disclosure?.touchesExternalCliConfig !== false ||
    !['low', 'medium', 'high'].includes(item.riskLevel) ||
    !['host', 'node'].includes(item.defaultLocation)) return false
  if (item.kind === 'skill') return item.disclosure.writesMarkdownOnly && !item.disclosure.runsLocalCommand
  return item.kind === 'mcp' && (item.transport === 'http' || item.transport === 'stdio')
}

export function filterMarketplace(
  items: MarketplaceCatalogItem[], kind: 'all' | MarketplaceCatalogItem['kind'], location: 'all' | McpExecutionLocation
): MarketplaceCatalogItem[] {
  return items.filter(item => (kind === 'all' || item.kind === kind) &&
    (location === 'all' || item.defaultLocation === location))
}

export async function installMarketplaceSkill(rpc: McpRpc, item: MarketplaceCatalogItem): Promise<MarketplaceSkillInstallResult> {
  if (item.kind !== 'skill' || !isPublicItem(item)) throw new Error('marketplace.invalid_skill')
  const params: MarketplaceSkillInstallParams = {
    itemId: item.id, ...(item.sourceUrl ? { sourceUrl: item.sourceUrl } : {})
  }
  return rpc.request<MarketplaceSkillInstallResult>('marketplace.skill.install', params)
}

// Only the selected template's keys enter this request. The command and fixed arguments
// come from Core, never from pasted JSON. No secrets are kept in a React draft or storage.
export async function installMarketplaceMcp(
  rpc: McpRpc, item: MarketplaceCatalogItem, expectedConfigDigest: string,
  executionLocation: McpExecutionLocation, form: FormData
): Promise<McpMutationResult> {
  if (item.kind !== 'mcp' || !isPublicItem(item) || !expectedConfigDigest.trim() ||
    (executionLocation !== 'host' && executionLocation !== 'node')) throw new Error('marketplace.invalid_mcp')
  const field = (key: string) => String(form.get(key) ?? '')
  const pairs = (keys: string[], group: string) => keys.map(key => ({ key, value: field(group + ':' + key) }))
  const params: MarketplaceMcpInstallParams = {
    itemId: item.id, expectedConfigDigest, name: field('name').trim(), executionLocation,
    ...(item.transport === 'http'
      ? { endpoint: field('endpoint').trim() }
      : { args: [...(item.defaultArgs ?? []), ...(item.id === 'mcp:filesystem' ? [field('directory').trim()] : [])] }),
    ...(item.requiredEnvKeys?.length ? { env: pairs(item.requiredEnvKeys, 'env') } : {}),
    ...(item.requiredHeaderKeys?.length ? { headers: pairs(item.requiredHeaderKeys, 'headers') } : {})
  }
  return rpc.request<McpMutationResult>('marketplace.mcp.install', params)
}
