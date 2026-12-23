import type { AdapterInstallation, AdapterKind, ModelSelection } from '@contracts'

export function runtimeEditorInstallation(
  installations: AdapterInstallation[],
  adapterKind: AdapterKind
): AdapterInstallation | null {
  return installations.find((installation) => (
    installation.adapterKind === adapterKind
    && installation.installationClass === 'managed_default'
    && installation.authScope === 'default'
  )) ?? null
}

export function runtimeModelSelectionAvailable(
  installation: AdapterInstallation | null,
  model: ModelSelection | null
): boolean {
  if (!installation?.memberRuntimeDefaults || !model) return false
  if (model.mode === 'runtime_default') return true
  return model.modelId.trim().length > 0 && typeof model.options === 'object' && model.options !== null

}
