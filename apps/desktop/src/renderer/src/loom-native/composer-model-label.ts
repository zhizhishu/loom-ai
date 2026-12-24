import type { ModelDescriptor, ModelSelection } from '@contracts'

const piDefault = 'pi://runtime-default'

export function modelShortName(model?: ModelSelection): string | null {
  return model?.mode === 'explicit' ? idLabel(model.modelId) : null
}

function idLabel(id: string): string | null {
  if (id.startsWith('pi://model?')) {
    const name = new URLSearchParams(id.slice(id.indexOf('?') + 1)).get('id')?.trim()
    return name && !name.includes('://') ? name : null
  }
  if (id.includes('://')) return null
  return id.split('/').filter(Boolean).pop()?.trim() || null
}

export function modelDisplayName(row: ModelDescriptor): string {
  const name = row.displayName.trim()
  return name && !name.includes('://') ? name : idLabel(row.id) ?? '—'
}

export function modelChoices(rows: readonly ModelDescriptor[]) {
  return rows.filter(row => !row.hidden && !row.deprecated && row.id !== piDefault)
}

export function isExplicitModel(model: ModelSelection | undefined): model is Extract<ModelSelection, { mode: 'explicit' }> {
  return model?.mode === 'explicit' && model.modelId !== piDefault
}

// Do not promote the first model in a multi-provider catalog to engine default.
export function defaultModel(rows: readonly ModelDescriptor[], choices: readonly ModelDescriptor[]) {
  const concrete = choices.filter(row => row.isDefault)
  if (concrete.length === 1) return concrete[0]
  if (choices.length === 1 && choices[0].id.startsWith('pi://model?') &&
      rows.some(row => row.id === piDefault && row.isDefault && !row.hidden && !row.deprecated)) return choices[0]
  return undefined
}
