import type { AdapterKind, ModelDescriptor, ModelSelection } from '@contracts'

const piDefault = 'pi://runtime-default'

// Core's runtime_default_model_id uses the adapter kind with two reserved aliases.
function runtimeDefaultId(kind?: AdapterKind) {
  if (!kind) return piDefault
  const prefix = kind === 'claude-code-cli' ? 'claude-code' : kind === 'antigravity-app' ? 'antigravity' : kind
  return prefix + '://runtime-default'
}

function readable(value?: string | null): string | null {
  const text = value?.trim()
  return text && !text.includes('://') ? text : null
}

function modelRoute(id: string, dsh = false): { source: string | null; model: string | null } {
  if (id.startsWith('pi://model?')) {
    const params = new URLSearchParams(id.slice(id.indexOf('?') + 1))
    return { source: readable(params.get('provider')), model: readable(params.get('id')) }
  }
  // DSH identifies a route by the JSON pair [provider, model], not a URL.
  if (dsh && id.startsWith('[')) {
    try {
      const pair: unknown = JSON.parse(id)
      if (Array.isArray(pair) && pair.length === 2 && pair.every(value => typeof value === 'string'))
        return { source: readable(pair[0]), model: readable(pair[1]) }
    } catch { /* not a DSH route */ }
  }
  const parts = readable(id)?.split('/').filter(Boolean) ?? []
  return { source: parts.length > 1 ? parts.slice(0, -1).join('/') : null, model: parts.at(-1) ?? null }
}

function idLabel(id: string, dsh = false): string | null {
  return modelRoute(id, dsh).model?.split('/').filter(Boolean).at(-1)?.trim() || null
}

export function modelShortName(model?: ModelSelection, kind?: AdapterKind): string | null {
  return model?.mode === 'explicit' ? idLabel(model.modelId, kind === 'deepseek-harness' || !!model.dshSource) : null
}

export function modelDisplayName(row: ModelDescriptor, kind?: AdapterKind): string {
  const name = readable(row.displayName)
  const dsh = kind === 'deepseek-harness' || !!dshSource(row)
  const route = modelRoute(row.id, dsh)
  return name && name !== row.id.trim() && name !== route.model ? name : idLabel(row.id, dsh) ?? '—'
}

function dshSource(row: ModelDescriptor): 'web' | 'native' | undefined {
  const source = row.runtimeMetadata?.dshSource
  return source === 'web' || source === 'native' ? source : undefined
}

/** Decoded route for the tooltip, even if no other model shares the visible name. */
export function modelRouteSource(row: ModelDescriptor, kind?: AdapterKind): string {
  return [dshSource(row), modelRoute(row.id, kind === 'deepseek-harness' || !!dshSource(row)).source].filter(Boolean).join(' · ')
}

/** Only expand shared names. The returned label never becomes the selection ID. */
export function modelSourceLabel(row: ModelDescriptor, choices: readonly ModelDescriptor[], kind?: AdapterKind): string {
  const peers = choices.filter(other => other !== row && modelDisplayName(other, kind) === modelDisplayName(row, kind))
  if (!peers.length) return dshSource(row) ?? ''
  const source = modelRouteSource(row, kind)
  return !source || peers.some(other => modelRouteSource(other, kind) === source)
    ? [source, modelRoute(row.id, kind === 'deepseek-harness' || !!dshSource(row)).model].filter(Boolean).join(' · ')
    : source
}

export function modelChoices(rows: readonly ModelDescriptor[], kind?: AdapterKind) {
  return rows.filter(row => !row.hidden && !row.deprecated && row.id !== runtimeDefaultId(kind))
}

export function isExplicitModel(model: ModelSelection | undefined, kind?: AdapterKind): model is Extract<ModelSelection, { mode: 'explicit' }> {
  return model?.mode === 'explicit' && model.modelId !== runtimeDefaultId(kind)
}

// Do not promote the first model in a multi-provider catalog to engine default.
export function defaultModel(rows: readonly ModelDescriptor[], choices: readonly ModelDescriptor[]) {
  const concrete = choices.filter(row => row.isDefault)
  if (concrete.length === 1) return concrete[0]
  if (choices.length === 1 && choices[0].id.startsWith('pi://model?') &&
      rows.some(row => row.id === piDefault && row.isDefault && !row.hidden && !row.deprecated)) return choices[0]
  return undefined
}
