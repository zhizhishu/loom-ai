import type {
  MarketplaceCatalogItem, MarketplaceCatalogParams, MarketplaceCatalogResponse,
  MarketplaceDisclosure, MarketplaceMcpInstallParams, MarketplaceSkillInstallParams,
  MarketplaceSkillInstallResult, McpExecutionLocation, McpMutationResult
} from '@contracts'
import type { McpRpc } from './mcp-service'

// Only Core contacts the catalog, selects a pinned file or template, and writes to LOOM.
export async function listMarketplace(rpc: McpRpc, params: MarketplaceCatalogParams): Promise<MarketplaceCatalogResponse> {
  const catalog = await rpc.request<MarketplaceCatalogResponse>('marketplace.catalog.list', params)
  if (!catalog || !['online', 'cache', 'curated'].includes(catalog.source) || !Array.isArray(catalog.items)) {
    throw new Error('marketplace.invalid_catalog')
  }
  const items = catalog.items.filter(isPublicItem)
  const counts = new Map<string, number>()
  for (const item of items) counts.set(item.id, (counts.get(item.id) ?? 0) + 1)
  return { ...catalog, items: items.filter(item => counts.get(item.id) === 1) }
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isIdentityString(value: unknown): value is string {
  return isNonBlankString(value) && value === value.trim()
}

function isOptionalNullableString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'string'
}

function isOptionalCount(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0)
}

function isOptionalStringArray(value: unknown, nonBlank: boolean): boolean {
  return value === undefined || (Array.isArray(value) &&
    value.every(entry => nonBlank ? isNonBlankString(entry) : typeof entry === 'string'))
}

function isOptionalTransport(value: unknown): boolean {
  return value === undefined || value === null || value === 'http' || value === 'stdio'
}

function isDisclosure(value: unknown): value is MarketplaceDisclosure {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const disclosure = value as Record<string, unknown>
  return disclosure.touchesExternalCliConfig === false &&
    typeof disclosure.writesMarkdownOnly === 'boolean' &&
    typeof disclosure.runsLocalCommand === 'boolean' &&
    typeof disclosure.summary === 'string' &&
    (disclosure.accessesRemoteNetwork === undefined || typeof disclosure.accessesRemoteNetwork === 'boolean') &&
    (disclosure.requiresCredentials === undefined || typeof disclosure.requiresCredentials === 'boolean')
}

// Built-in ids carry their kind prefix; a conflicting prefix is an ambiguous identity.
function hasConsistentIdentity(id: string, prefix: 'skill:' | 'mcp:'): boolean {
  if (id.startsWith('skill:')) return prefix === 'skill:'
  if (id.startsWith('mcp:')) return prefix === 'mcp:'
  return true
}

function isPublicItem(value: unknown): value is MarketplaceCatalogItem {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  const { id, slug, kind, name, sourceLabel, summary, installed, riskLevel, defaultLocation, transport, disclosure } = item
  if (!isDisclosure(disclosure)) return false
  if (!isIdentityString(id) || !isIdentityString(slug) || !isNonBlankString(name) ||
    !isNonBlankString(sourceLabel) || typeof summary !== 'string' || typeof installed !== 'boolean' ||
    (riskLevel !== 'low' && riskLevel !== 'medium' && riskLevel !== 'high') ||
    (defaultLocation !== 'host' && defaultLocation !== 'node') ||
    !isOptionalNullableString(item.sourceUrl) || !isOptionalCount(item.installCount) ||
    !isOptionalNullableString(item.defaultEndpoint) || !isOptionalNullableString(item.markdownPreview) ||
    !isOptionalTransport(transport) ||
    !isOptionalStringArray(item.defaultArgs, false) ||
    !isOptionalStringArray(item.requiredEnvKeys, true) ||
    !isOptionalStringArray(item.requiredHeaderKeys, true)) return false
  if (kind === 'skill') {
    return hasConsistentIdentity(id, 'skill:') &&
      disclosure.writesMarkdownOnly === true && disclosure.runsLocalCommand === false
  }
  return kind === 'mcp' && hasConsistentIdentity(id, 'mcp:') &&
    disclosure.writesMarkdownOnly === false && (transport === 'http' || transport === 'stdio')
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
