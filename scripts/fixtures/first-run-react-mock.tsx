import { useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import type { OnboardingSnapshot } from '@contracts'
import type { BusinessEnvironment } from '../../apps/desktop/src/renderer/src/business-environment'
import { FirstRunFlow } from '../../apps/desktop/src/renderer/src/loom-native/FirstRunOnboarding'

const query = new URLSearchParams(location.search)
const target = query.get('step') ?? 'welcome'
const inProgress: Extract<OnboardingSnapshot, { status: 'in_progress' }> = {
  schemaVersion: 4,
  status: 'in_progress',
  step: target === 'welcome' ? 'welcome' : 'runtime',
  selectedMemberRole: null,
  runtimeSelection: null,
  provisioning: null
}
const piSettings = {
  status: 'ready', providerId: 'loom', baseUrl: 'https://oct.agent-ai.vip/v1', api: 'openai-completions',
  modelIds: ['deepseek-v4.1-flash'], modelId: 'deepseek-v4.1-flash', apiKeyEnv: 'OCT_API_KEY', keyConfigured: true,
  keyLast4: '0000', keyRevision: 1
}
const onboarding = {
  async completeWelcome() { return { ...inProgress, step: 'runtime' as const } },
  async setRuntimeSelection(selection: unknown) { return { ...inProgress, step: 'runtime' as const, runtimeSelection: selection as never } },
  async get() { return inProgress }
}
const environment = {
  client: {
    async request(method: string) {
      if (method === 'pi.modelProvider.get' || method === 'pi.modelProvider.save') return piSettings
      if (method === 'runtime.product.check') return { status: 'ready' }
      if (method === 'members.list') return [{ displayName: 'Pi 主助手' }]
      return null
    }
  },
  desktop: {
    onboarding,
    desktopSession: { async commitRestorableLocation() {} }
  }
} as unknown as BusinessEnvironment

function pause(ms: number) { return new Promise(resolve => setTimeout(resolve, ms)) }
function clickPrimary() { document.querySelector<HTMLButtonElement>('.ln-fr-primary')?.click() }

function Fixture() {
  useEffect(() => {
    void (async () => {
      if (target === 'welcome' || target === 'connect') return
      await pause(250)
      clickPrimary()
      if (target === 'message') {
        await pause(350)
        clickPrimary()
      }
    })()
  }, [])
  return <FirstRunFlow environment={environment} initialSnapshot={inProgress} onComplete={() => undefined} />
}

createRoot(document.getElementById('root')!).render(<Fixture />)
