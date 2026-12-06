import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AdapterPermissionConfig } from '@contracts'
import {
  DEFAULT_ONBOARDING_SNAPSHOT,
  OnboardingStore,
  parseOnboardingSnapshot,
  readOnboardingSnapshot
} from './onboarding-preferences'

const cleanup: string[] = []
const CAMP_ID = 'loomcamp_01h47kvsy5fk1shh6w1g60eec0'

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function temporaryFile(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'loom-onboarding-'))
  cleanup.push(directory)
  return join(directory, 'onboarding.json')
}

describe('onboarding preferences', () => {
  it('starts from memory defaults and preserves malformed onboarding evidence', async () => {
    const filePath = await temporaryFile()
    expect(await readOnboardingSnapshot(filePath)).toEqual(DEFAULT_ONBOARDING_SNAPSHOT)
    const malformed = '{broken'
    await writeFile(filePath, malformed)
    expect(await readOnboardingSnapshot(filePath)).toEqual(DEFAULT_ONBOARDING_SNAPSHOT)
    const store = await OnboardingStore.load(filePath)
    expect(store.get()).toEqual(DEFAULT_ONBOARDING_SNAPSHOT)
    expect(store.loadDegradation?.code).toBe('onboarding_preferences_unreadable')
    expect(await readFile(filePath, 'utf8')).toBe(malformed)
  })

  it('waits for pending authority classification before returning the first Renderer snapshot', async () => {
    const filePath = await temporaryFile()
    const store = await OnboardingStore.load(filePath)
    const initializing = store.initialize(false)
    expect(store.get().status).toBe('uninitialized')
    const snapshot = await store.getAfterPendingWrites()
    expect(snapshot).toEqual(await initializing)
    expect(snapshot).toMatchObject({ status: 'in_progress', step: 'welcome' })
    expect(await readOnboardingSnapshot(filePath)).toEqual(snapshot)
  })

  it('skips onboarding for an installation that already has product data', async () => {
    const filePath = await temporaryFile()
    const store = await OnboardingStore.load(filePath)
    const completed = await store.initialize(true)
    expect(completed).toMatchObject({
      schemaVersion: 4,
      status: 'completed',
      origin: 'existing_installation',
      selectedMemberRole: null,
      memberAgentId: null,
      quickChatThreadId: null
    })
    expect(await store.initialize(false)).toEqual(completed)
    const legacy = { ...completed, quickChatCampId: null } as Record<string, unknown>
    delete legacy.quickChatThreadId
    expect(parseOnboardingSnapshot(legacy)).toEqual(completed)
    expect(parseOnboardingSnapshot({ ...legacy, quickChatThreadId: null })).toBeNull()
  })

  it('goes straight from Welcome to the Runtime draft without a member page', async () => {
    const filePath = await temporaryFile()
    const store = await OnboardingStore.load(filePath)
    await store.initialize(false)
    await store.completeWelcome()
    await store.setRuntimeSelection({
      adapterKind: 'codex-cli',
      model: {
        mode: 'explicit',
        modelId: 'gpt-test',
        options: { reasoning_effort: 'medium' }
      }
    })

    const restored = await OnboardingStore.load(filePath)
    expect(restored.get()).toEqual(store.get())
    expect(restored.get()).toMatchObject({
      status: 'in_progress',
      step: 'runtime',
      selectedMemberRole: null,
      runtimeSelection: {
        adapterKind: 'codex-cli',
        model: {
          mode: 'explicit',
          modelId: 'gpt-test',
          options: { reasoning_effort: 'medium' }
        }
      }
    })
  })

  it('keeps the Runtime draft when back navigation returns to Welcome', async () => {
    const filePath = await temporaryFile()
    const store = await OnboardingStore.load(filePath)
    await store.initialize(false)
    await store.completeWelcome()
    await store.setRuntimeSelection({
      adapterKind: 'codex-cli',
      model: {
        mode: 'explicit',
        modelId: 'gpt-test',
        options: { reasoning_effort: 'medium', ignored: undefined }
      }
    })

    const welcome = await store.showWelcome()
    expect(welcome).toMatchObject({
      status: 'in_progress',
      step: 'welcome',
      selectedMemberRole: null,
      runtimeSelection: {
        adapterKind: 'codex-cli',
        model: {
          mode: 'explicit',
          modelId: 'gpt-test',
          options: { reasoning_effort: 'medium' }
        }
      }
    })
    const runtime = await store.completeWelcome()
    expect(runtime).toMatchObject({
      status: 'in_progress',
      step: 'runtime',
      selectedMemberRole: null,
      runtimeSelection: {
        adapterKind: 'codex-cli',
        model: {
          mode: 'explicit',
          modelId: 'gpt-test',
          options: { reasoning_effort: 'medium' }
        }
      }
    })
  })

  it('abandons an unresumable provisioning checkpoint when back navigation restarts the flow', async () => {
    const filePath = await temporaryFile()
    const store = await OnboardingStore.load(filePath)
    await store.initialize(false)
    await store.completeWelcome()
    await store.setRuntimeSelection({
      adapterKind: 'codex-cli',
      model: { mode: 'runtime_default' }
    })
    const started = await store.beginProvisioning({
      adapterKind: 'codex-cli',
      model: { mode: 'runtime_default' }
    }, codexPermissions())
    if (started.status !== 'in_progress') throw new Error('beginProvisioning should stay in_progress')
    expect(started.provisioning).not.toBeNull()

    const welcome = await store.showWelcome()
    expect(welcome).toMatchObject({
      status: 'in_progress',
      step: 'welcome',
      selectedMemberRole: null,
      provisioning: null
    })
  })

  it('begins provisioning on the Runtime page without requiring a member role', async () => {
    const filePath = await temporaryFile()
    const store = await OnboardingStore.load(filePath)
    await store.initialize(false)
    const runtime = await store.completeWelcome()
    expect(runtime).toMatchObject({ status: 'in_progress', step: 'runtime', selectedMemberRole: null })
    const started = await store.beginProvisioning({
      adapterKind: 'codex-cli',
      model: { mode: 'runtime_default' }
    }, codexPermissions())
    expect(started).toMatchObject({
      status: 'in_progress',
      step: 'runtime',
      selectedMemberRole: null,
      provisioning: {
        runtimePermissions: codexPermissions(),
        memberAgentId: null,
        memberVersionBeforeRuntime: null,
        memberVersionAfterRuntime: null,
        quickChatThreadId: null
      }
    })
    const replay = await store.beginProvisioning({
      adapterKind: 'codex-cli',
      model: { mode: 'runtime_default' }
    }, codexPermissions())
    expect(replay).toEqual(started)
  })

  it('checkpoints one idempotent provisioning operation before completion', async () => {
    const filePath = await temporaryFile()
    const store = await OnboardingStore.load(filePath)
    await store.initialize(false)
    await store.completeWelcome()
    const started = await store.beginProvisioning({
      adapterKind: 'codex-cli',
      model: { mode: 'runtime_default' }
    }, codexPermissions())
    if (started.status !== 'in_progress') throw new Error('beginProvisioning should stay in_progress')
    expect(started.provisioning).not.toBeNull()

    await store.recordProvisionedMember('agent-1', 1)
    await store.recordProvisionedRuntime(2)
    await store.prepareRuntimeCopies([])
    await store.recordProvisionedThread(CAMP_ID)
    const checkpoint = store.get()
    const legacyCheckpoint = JSON.parse(JSON.stringify(checkpoint).replace('quickChatThreadId', 'quickChatCampId'))
    expect(parseOnboardingSnapshot(legacyCheckpoint)).toEqual(checkpoint)
    const completed = await store.complete()
    expect(completed).toMatchObject({
      status: 'completed',
      origin: 'onboarding',
      selectedMemberRole: null,
      memberAgentId: 'agent-1',
      quickChatThreadId: CAMP_ID
    })
    if (process.platform !== 'win32') {
      expect((await stat(filePath)).mode & 0o777).toBe(0o600)
    }
    expect(JSON.parse(await readFile(filePath, 'utf8'))).toEqual(completed)
  })

  it('loads completed onboarding checkpoints from both the retired and current shape', () => {
    const completedAt = '2026-08-23T00:00:00.000Z'
    // Retired shape: member selection still recorded a preset slug.
    expect(parseOnboardingSnapshot({
      schemaVersion: 4,
      status: 'completed',
      origin: 'onboarding',
      completedAt,
      selectedMemberRole: 'member-a',
      memberAgentId: 'agent-1',
      quickChatThreadId: CAMP_ID
    })).toEqual({
      schemaVersion: 4,
      status: 'completed',
      origin: 'onboarding',
      completedAt,
      selectedMemberRole: 'member-a',
      memberAgentId: 'agent-1',
      quickChatThreadId: CAMP_ID
    })
    // Current shape: provisioning records the single existing member without a role.
    expect(parseOnboardingSnapshot({
      schemaVersion: 4,
      status: 'completed',
      origin: 'onboarding',
      completedAt,
      selectedMemberRole: null,
      memberAgentId: 'agent-1',
      quickChatThreadId: CAMP_ID
    })).toMatchObject({
      status: 'completed',
      origin: 'onboarding',
      selectedMemberRole: null,
      memberAgentId: 'agent-1'
    })
  })

  it('durably ends onboarding without product identities when Runtime setup is deferred', async () => {
    const filePath = await temporaryFile()
    const store = await OnboardingStore.load(filePath)
    await store.initialize(false)
    await store.completeWelcome()

    const completed = await store.deferRuntimeSetup()
    expect(completed).toMatchObject({
      schemaVersion: 4,
      status: 'completed',
      origin: 'runtime_deferred',
      selectedMemberRole: null,
      memberAgentId: null,
      quickChatThreadId: null
    })
    expect(JSON.parse(await readFile(filePath, 'utf8'))).toEqual(completed)

    const restored = await OnboardingStore.load(filePath)
    expect(restored.get()).toEqual(completed)
  })

  it('allows Runtime deferral only on the Runtime page before provisioning starts', async () => {
    const filePath = await temporaryFile()
    const store = await OnboardingStore.load(filePath)
    await store.initialize(false)
    await expect(store.deferRuntimeSetup()).rejects.toThrow('智能体配置页')
    await store.completeWelcome()
    await store.beginProvisioning({
      adapterKind: 'codex-cli',
      model: { mode: 'runtime_default' }
    }, codexPermissions())
    await expect(store.deferRuntimeSetup()).rejects.toThrow('初始化已经开始')
  })

  it('rejects skipped pages, changed provisioning input, and incomplete completion', async () => {
    const filePath = await temporaryFile()
    const store = await OnboardingStore.load(filePath)
    await store.initialize(false)
    await store.completeWelcome()
    await expect(store.completeWelcome()).rejects.toThrow('已经完成')
    await store.beginProvisioning({
      adapterKind: 'codex-cli',
      model: { mode: 'runtime_default' }
    }, codexPermissions())
    await expect(store.beginProvisioning({
      adapterKind: 'codex-cli',
      model: { mode: 'explicit', modelId: 'other', options: {} }
    }, codexPermissions())).rejects.toThrow('请重试当前配置')
    await expect(store.beginProvisioning({
      adapterKind: 'codex-cli',
      model: { mode: 'runtime_default' }
    }, {
      ...codexPermissions(),
      schemaVersion: 8
    })).rejects.toThrow('请重试当前配置')
    await expect(store.complete()).rejects.toThrow('尚未完成')
  })

  it('rejects loose or inconsistent persisted shapes', () => {
    expect(parseOnboardingSnapshot({
      schemaVersion: 1,
      status: 'uninitialized',
      extra: true
    })).toBeNull()
    expect(parseOnboardingSnapshot({
      schemaVersion: 4,
      status: 'completed',
      origin: 'onboarding',
      completedAt: 'not-a-date',
      selectedMemberRole: 'member-a',
      memberAgentId: 'agent-1',
      quickChatThreadId: 'camp-1'
    })).toBeNull()
    expect(parseOnboardingSnapshot({
      schemaVersion: 4,
      status: 'completed',
      origin: 'runtime_deferred',
      completedAt: '2026-08-23T00:00:00.000Z',
      selectedMemberRole: 'member-a',
      memberAgentId: null,
      quickChatThreadId: null
    })).toBeNull()
    expect(parseOnboardingSnapshot({
      schemaVersion: 4,
      status: 'completed',
      origin: 'onboarding',
      completedAt: '2026-08-23T00:00:00.000Z',
      selectedMemberRole: null,
      memberAgentId: null,
      quickChatThreadId: CAMP_ID
    })).toBeNull()
  })

  it('normalizes valid schema v1 snapshots to schema v4', () => {
    expect(parseOnboardingSnapshot({
      schemaVersion: 1,
      status: 'completed',
      origin: 'existing_installation',
      completedAt: '2026-08-23T00:00:00.000Z',
      selectedMemberRole: null,
      memberAgentId: null,
      quickChatThreadId: null
    })).toEqual({
      schemaVersion: 4,
      status: 'completed',
      origin: 'existing_installation',
      completedAt: '2026-08-23T00:00:00.000Z',
      selectedMemberRole: null,
      memberAgentId: null,
      quickChatThreadId: null
    })
  })
})

function codexPermissions(): AdapterPermissionConfig {
  return {
    adapterKind: 'codex-cli',
    schemaVersion: 7,
    values: { sandbox_mode: 'workspace-write', approval_policy: 'on-request' }
  }
}
