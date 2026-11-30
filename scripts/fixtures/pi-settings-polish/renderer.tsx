import { createRoot } from 'react-dom/client'
import type { CoreMethod, PiModelProviderSettings, RuntimeStartupSettings } from '@contracts'
import type { BusinessEnvironment } from '../../../apps/desktop/src/renderer/src/business-environment'
import type { ThreadClient } from '../../../apps/desktop/src/renderer/src/camp-client'
import { RuntimeConnectionSettings } from '../../../apps/desktop/src/renderer/src/loom-native/RuntimeConnectionSettings'
import { initializeInterfaceLanguage } from '../../../apps/desktop/src/renderer/src/interface-language'
import '../../../apps/desktop/src/renderer/src/loom-native/native.css'
import '../../../apps/desktop/src/renderer/src/loom-native/product.css'
import '../../../apps/desktop/src/renderer/src/loom-native/settings-page.css'
import '../../../apps/desktop/src/renderer/src/settings-workspace.css'

const startup: RuntimeStartupSettings = {
  runtimeKind: 'pi', revision: 3, reconnectRequired: false,
  configuration: { programPath: null, environment: [] },
  commonEnvironment: { revision: 7, environment: { OPENAI_BASE_URL: 'https://api.openai.com/v1' } }
}
const provider: PiModelProviderSettings = {
  status: 'ready', providerId: 'loom', baseUrl: 'https://api.openai.com/v1', api: 'openai-completions',
  modelIds: ['gpt-5.2'], modelId: 'gpt-5.2', apiKeyEnv: 'OPENAI_API_KEY', keyConfigured: true, keyLast4: '1234', keyRevision: 3
}
const discovery = {
  runtimeKind: 'pi', discoveryStatus: 'found', executablePath: '/usr/local/bin/pi', source: 'inherited_path',
  reportedVersion: '0.34.0', executableFingerprint: null, searchPathSource: 'inherited_path', entrypointKind: 'binary',
  candidateExtension: null, resolvedNativeTarget: true, versionProbeSucceeded: true, searchGeneration: 1,
  observedAt: '2026-11-30T00:00:00Z', diagnosticCode: null
}
const calls: Array<{ method: string; params?: unknown }> = []
const request = async <T,>(method: CoreMethod, params?: Record<string, unknown>): Promise<T> => {
  calls.push({ method, params })
  if (method === 'runtime.status.get') return {
    hostPlatform: 'linux-x64', runtimeCatalog: [], runtimePlatformAdmission: [], runtimeDeploymentSelection: { pi: true },
    runtimeAvailability: [{ runtimeKind: 'pi', status: 'ready', checking: false, discovery, installationId: null, reportedVersion: '0.34.0', diagnosticCode: null, failure: null }],
    searchEnvironment: { generation: 1, createdAt: '', pathEntryCount: 1, shell: { status: 'captured', interactive: false, shellName: 'bash', entryCount: 1, elapsedMillis: 1 } }
  } as T
  if (method === 'runtime.startup.get') return structuredClone(startup) as T
  if (method === 'runtime.environment.get') return structuredClone(startup.commonEnvironment) as T
  if (method === 'pi.modelProvider.get') return structuredClone(provider) as T
  if (method === 'runtime.startup.inspect') return { status: 'ready', executablePath: '/usr/local/bin/pi', reportedVersion: '0.34.0', searchEnvironment: { diagnosticCodes: [] } } as T
  throw new Error('Unexpected fixture request: ' + method)
}
const client = { request, subscribe: () => () => {}, selectRuntimeExecutable: async () => '/usr/local/bin/pi' } as unknown as ThreadClient
const environment = { client, workbench: { catalog: async () => ({ protocolVersion: 1, programs: [], items: [], errors: [], truncated: { limitHit: false, visited: 0, visitedItems: 0, depth: 0 } }) } } as unknown as BusinessEnvironment
if (new URLSearchParams(location.search).get('lang') === 'en') initializeInterfaceLanguage({ interfaceLanguagePreference: 'en', interfaceLanguage: 'en', systemLanguage: 'en', languageRevision: 1, readError: null })
Object.assign(window, { piSettingsPolishQA: { calls } })
createRoot(document.getElementById('root')!).render(<main className="ln-shell" data-theme="day">
  <RuntimeConnectionSettings environment={environment} runtimeKind="pi" theme="day" onClose={() => {}}/>
</main>)
