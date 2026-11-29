import { createRoot } from 'react-dom/client'
import type { BusinessEnvironment } from '../../../apps/desktop/src/renderer/src/business-environment'
import type { ThreadClient } from '../../../apps/desktop/src/renderer/src/camp-client'
import { RuntimeSection } from '../../../apps/desktop/src/renderer/src/loom-native/SettingsMachine'
import '../../../apps/desktop/src/renderer/src/loom-native/native.css'
import '../../../apps/desktop/src/renderer/src/loom-native/product.css'

// Production RuntimeSection with a declared in-memory transport. No Core, no
// real runtime probe, no filesystem or network access.
const RUNTIME_KINDS = ['claude-code-cli', 'codex-cli', 'deepseek-harness', 'pi'] as const
type Scenario = 'none' | 'missing' | 'installed' | 'disabled'
type RuntimeKind = (typeof RUNTIME_KINDS)[number]

const scenario = (new URL(location.href).searchParams.get('scenario') ?? 'missing') as Scenario
const selectedRuntime: RuntimeKind | null = scenario === 'missing' || scenario === 'installed'
  ? 'codex-cli'
  : scenario === 'disabled' ? 'claude-code-cli' : null
const disabledRuntime: RuntimeKind | null = scenario === 'disabled' ? 'claude-code-cli' : null

// Same shape as Core: every scoped runtime reports selection independently of
// platform admission, so a selected-but-disabled engine still has a true row.
const runtimeDeploymentSelection = Object.fromEntries(
  RUNTIME_KINDS.map(runtimeKind => [runtimeKind, runtimeKind === selectedRuntime])
) as Record<RuntimeKind, boolean>

const runtimeAvailability = selectedRuntime === null ? [] : [{
  runtimeKind: selectedRuntime,
  status: scenario === 'missing' ? 'missing' : 'ready',
  checking: false,
  installationId: scenario === 'installed' ? 'fixture-installation' : null,
  reportedVersion: scenario === 'installed' ? '0.101.0' : null,
  failure: null,
  diagnosticCode: null,
  discovery: {
    runtimeKind: selectedRuntime,
    discoveryStatus: scenario === 'installed' ? 'found' : 'missing',
    executablePath: scenario === 'installed' ? '/fixture/bin/codex' : null,
    source: scenario === 'installed' ? 'fixture' : null,
    versionProbeSucceeded: scenario === 'installed' ? true : null,
    observedAt: null,
    diagnosticCode: null,
    reportedVersion: scenario === 'installed' ? '0.101.0' : null
  }
}]

const status = {
  hostPlatform: 'macos-arm64',
  runtimeDeploymentSelection,
  runtimeAvailability,
  runtimePlatformAdmission: RUNTIME_KINDS.map(runtimeKind => ({
    runtimeKind,
    platform: 'macos-arm64',
    status: runtimeKind === disabledRuntime ? 'disabled' : 'qualified',
    reasonCode: runtimeKind === disabledRuntime ? 'runtime_platform.upstream_unsupported' : null,
    evidenceRevision: 'fixture'
  })),
  runtimeCatalog: []
}

const fixture = { scenario, reads: 0 }
Object.assign(window, { runtimeHintFixture: fixture })

const client = {
  request: async (method: string) => {
    fixture.reads++
    if (method === 'runtime.status.get') return status
    if (method === 'runtime.installations.list') return []
    throw new Error(`Unexpected fixture request: ${method}`)
  },
  subscribe: () => () => {}
} as unknown as ThreadClient

const environment = {
  client,
  workbench: {
    catalog: async () => ({
      protocolVersion: 1,
      programs: [],
      items: [],
      errors: [],
      truncated: { limitHit: false, visited: 0, visitedItems: 0, depth: 0 }
    })
  }
} as unknown as BusinessEnvironment

function App(): React.JSX.Element {
  return <div className="ln-app" data-theme="day">
    <div className="ln-native-setup">
      <div className="ln-native-body">
        <RuntimeSection environment={environment} theme="day"
          onChanged={() => {}} onConnections={() => {}} onManageAssistants={() => {}}/>
      </div>
    </div>
  </div>
}

createRoot(document.getElementById('root')!).render(<App/>)
