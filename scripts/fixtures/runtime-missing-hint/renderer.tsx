import { createRoot } from 'react-dom/client'
import type { BusinessEnvironment } from '../../../apps/desktop/src/renderer/src/business-environment'
import type { ThreadClient } from '../../../apps/desktop/src/renderer/src/camp-client'
import { RuntimeSection } from '../../../apps/desktop/src/renderer/src/loom-native/SettingsMachine'
import '../../../apps/desktop/src/renderer/src/loom-native/native.css'
import '../../../apps/desktop/src/renderer/src/loom-native/product.css'

// Production RuntimeSection with a declared in-memory transport. No Core, no
// real runtime probe, no filesystem or network access.
const RUNTIME_KINDS = ['claude-code-cli', 'codex-cli', 'deepseek-harness', 'pi'] as const
type Scenario = 'none' | 'missing' | 'installed' | 'disabled' | 'all'
type RuntimeKind = (typeof RUNTIME_KINDS)[number]

const scenario = (new URL(location.href).searchParams.get('scenario') ?? 'missing') as Scenario
const selectedRuntime: RuntimeKind | null = scenario === 'missing' || scenario === 'installed'
  ? 'codex-cli'
  : scenario === 'disabled' ? 'claude-code-cli' : null
const disabledRuntime: RuntimeKind | null = scenario === 'disabled' || scenario === 'all' ? 'claude-code-cli' : null

// Same shape as Core: every scoped runtime reports selection independently of
// platform admission, so a selected-but-disabled engine still has a true row.
const runtimeDeploymentSelection = Object.fromEntries(
  RUNTIME_KINDS.map(runtimeKind => [runtimeKind, scenario === 'all' || runtimeKind === selectedRuntime])
) as Record<RuntimeKind, boolean>

const runtimeAvailability = RUNTIME_KINDS.filter(kind => runtimeDeploymentSelection[kind]).map(runtimeKind => {
  const missing = scenario === 'missing' || (scenario === 'all' && runtimeKind === 'codex-cli')
  const found = scenario === 'all' && runtimeKind === 'deepseek-harness'
  const version = scenario === 'installed' ? '0.101.0' : null
  return {
    runtimeKind,
    status: missing ? 'missing' : found ? 'found_uninspected' : 'ready',
    checking: false,
    installationId: missing ? null : 'fixture-' + runtimeKind,
    reportedVersion: version,
    failure: null,
    diagnosticCode: null,
    discovery: {
      runtimeKind,
      discoveryStatus: missing ? 'missing' : 'found',
      executablePath: missing ? null : '/fixture/bin/' + runtimeKind,
      source: missing ? null : 'fixture',
      versionProbeSucceeded: missing || found ? null : true,
      observedAt: null, diagnosticCode: null, reportedVersion: version
    }
  }
})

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

const fixture = { scenario, methods: [] as string[] }
Object.assign(window, { runtimeHintFixture: fixture })

const client = {
  request: async (method: string) => {
    fixture.methods.push(method)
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
