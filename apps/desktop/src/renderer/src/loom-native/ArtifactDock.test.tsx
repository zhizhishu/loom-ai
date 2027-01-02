// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BusinessEnvironment } from '../business-environment'
import { ThreadClientProvider } from '../camp-client'
import { LoomApp } from './LoomApp'
import { Inspector } from './Inspector'
import type { AgentProfile, WorkBundle } from './types'
import { htmlSourceQuote, withQuote } from './artifact-quote'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// Real conversation cards, workspace search, Inspector, lazy ArtifactView and preview RPC adapter.
vi.mock('./useLoomData', async original => ({
  ...(await original<typeof import('./useLoomData')>()), useLoomData: () => data
}))
vi.mock('./pi-questions', () => ({ usePiQuestions: () => ({ questions: [], error: null }) }))
vi.mock('./SetupChecklist', () => ({ SetupChecklist: () => null }))
vi.mock('./SettingsPage', () => ({ SettingsPage: () => <div>Preferences</div> }))
vi.mock('./InfiniteCanvasWorkspace', () => ({ InfiniteCanvasWorkspace: () => <div data-testid="canvas-fixture"/> }))
vi.mock('./ArtifactPdfPreview', () => ({ ArtifactPdfPreview: () => null }))
vi.mock('./ArtifactXlsxPreview', () => ({ ArtifactXlsxPreview: () => null }))

function bundle(id: string): WorkBundle {
  const createdAt = '2026-11-13T00:00:00Z'
  return {
    mission: { missionId: `mission-${id}`, threadId: id, title: `Report ${id}`, runningAgentIds: [] },
    plan: null, tasks: [{ taskId: id, title: 'Report', description: '', status: 'in_review', assigneeAgentId: null }],
    artifacts: [{ artifactId: `file-${id}`, relativePath: `${id}.txt`, taskId: id, agentRunId: id, sha256: 'a'.repeat(64), sizeBytes: 8, createdAt }],
    candidates: [{ candidateId: `candidate-${id}`, taskId: id, evidenceIds: [`file-${id}`], previousCandidateId: null,
      contentHash: 'a'.repeat(64), acceptanceCriteria: { version: 'v1', criteria: [] }, verificationStatus: 'unverified', acceptanceStatus: 'pending', createdAt }],
    reviews: [], verifications: []
  } as unknown as WorkBundle
}
const data = {
  agents: [], missions: [], hidden: [], bundles: [bundle('here'), bundle('other')],
  conversations: ['here', 'other'].map(id => ({ id, threadId: id, title: id, missionId: `mission-${id}`, subtitle: '' })),
  selectedId: 'here', loading: false, error: null, firstRunThreadId: null,
  snapshot: {
    thread: { id: 'here', title: 'here', defaultLeadAgentId: null, projectPath: '/repo', projectBindingKind: 'directory', version: 1 },
    throughGlobalSequence: 1, members: [], messages: [] as Array<{ id: string; sequence: number; body: string; authorType: 'user'; authorId: string; createdAt: string; withdrawn: boolean; attachments: never[] }>, messageDeliveries: [], turns: [], agentRuns: [], executionEvidence: [],
    membershipReconciliations: [], memberCreations: [], tasks: [], tasksEnabled: false, approvals: [], agentRunImages: [],
    agentRunFileChanges: [], contextManifests: [], actions: [], timeline: []
  },
  send: vi.fn(), select: vi.fn(async (_thread: { threadId: string }) => {}), refresh: vi.fn(async () => {}), openConversation: vi.fn(async () => {})
}
function connection(html?: string) {
  const request = vi.fn(async (method: string, input?: { artifactId: string }) => {
    if (method === 'loom.artifact.preview' && html) return { relativePath: 'here.html', text: html }
    if (method === 'loom.artifact.preview') return { relativePath: 'report.txt', text: `archive: ${input?.artifactId}` }
    if (method === 'action.grants.list') return { grants: [] }
    if (method === 'preferences.tasks.get') return { enabled: false, headsUpAfterSequence: 0, observedThroughChangeSequence: 0 }
    return []
  })
  return { environment: { client: { request } } as unknown as BusinessEnvironment,
    reads: () => request.mock.calls.filter(([method]) => method === 'loom.artifact.preview').map(([, input]) => input) }
}
let root: Root
const find = (selector: string) => document.querySelector<HTMLElement>(selector)
const click = async (selector: string) => {
  const button = find(selector)!
  await act(async () => { button.focus(); button.click() })
  await act(async () => { await vi.dynamicImportSettled() })
}
const escape = async () => {
  await act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })
}
async function quoteBody() {
  const selection = window.getSelection()!
  const range = document.createRange()
  const text = find('.ln-artifact-text')!.firstChild as Text
  range.setStart(text, 0)
  range.setEnd(text, text.length)
  selection.removeAllRanges()
  selection.addRange(range)
  await act(async () => { document.dispatchEvent(new Event('selectionchange')) })
  await act(async () => { find('[aria-label="引用所选文字"]')!.click() })
}
async function mount({ environment }: ReturnType<typeof connection>, width = 1440) {
  await act(async () => {
    root.render(<ThreadClientProvider client={environment.client}><LoomApp environment={environment}/></ThreadClientProvider>)
  })
  Object.defineProperty(find('.ln-frame')!, 'clientWidth', { value: width, configurable: true })
}
beforeEach(() => {
  sessionStorage.clear(); localStorage.clear(); vi.clearAllMocks()
  data.snapshot.messages = []
  data.selectedId = 'here'; data.snapshot.thread.id = 'here'; data.bundles = [bundle('here'), bundle('other')]
  root = createRoot(document.body.appendChild(document.createElement('div')))
})
afterEach(async () => {
  await act(async () => { root.unmount() })
  window.getSelection()?.removeAllRanges()
  document.body.replaceChildren()
})

describe('workspace navigation and focus', () => {
  it('opens settings from the full-height sidebar without focusing the close button, then restores focus', async () => {
    await mount(connection())
    const selector = '.ln-sidebar-account [data-testid="sidebar-settings-trigger"]'
    const trigger = find(selector)!
    expect(find('.ln-topbar')).toBeNull()
    await click(selector)
    expect(find('.ln-frame')?.hasAttribute('inert')).toBe(true)
    expect(document.activeElement).toBe(find('.ln-settings-surface'))
    await click('[data-testid="settings-close"]')
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it('opens the apps menu by keyboard and returns from the canvas through the shell event', async () => {
    await mount(connection())
    const apps = find('[data-testid="workspace-apps-toggle"]')!
    await act(async () => {
      apps.focus()
      apps.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    expect(find('.ln-rail [data-icon="dashboard"]')).not.toBeNull()
    expect(find('.ln-rail [data-icon="clock"]')).not.toBeNull()
    expect(find('.ln-rail [data-icon="lock"]')).toBeNull()
    expect(find('.ln-rail [data-icon="inbox"]')).toBeNull()
    await click('.ln-rail [data-icon="canvas"]')
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); await vi.dynamicImportSettled() })
    expect(find('[data-testid="canvas-fixture"]')).not.toBeNull()
    expect(find('.ln-surface-return')).not.toBeNull()
    await act(async () => { window.dispatchEvent(new CustomEvent('loom:open-threads')) })
    expect(find('.ln-conversation')).not.toBeNull()
    expect(find('.ln-sidebar')).not.toBeNull()
  })
})

describe('conversation profile drawer', () => {
  const solo: AgentProfile = {
    agentId: 'solo', displayName: 'Nova', avatarRef: null, accent: null, teamRole: '翻译官',
    professionalResponsibilities: '', personalityTraits: [], workingPrinciples: '', growthTopic: '',
    defaultCapabilities: [], presence: 'present', runtimeReadiness: { status: 'ready', blockers: [] },
    memberOrder: 0, version: 1, createdAt: '', updatedAt: '', removedAt: null,
    runtimeConfiguration: { adapterKind: 'pi', model: { mode: 'runtime_default' },
      permissions: { adapterKind: 'pi', schemaVersion: 1, values: {} } }
  }
  async function profile(members: AgentProfile[]) {
    const actions = { onManageMembers: vi.fn(), onManageAssistant: vi.fn(), onMode: vi.fn(), onArtifact: vi.fn() }
    const { client } = connection().environment
    await act(async () => root.render(<ThreadClientProvider client={client}>
      <Inspector {...actions} mode="profile" tab="details" threadId="here" conversationTitle="翻译室"
        agents={members} agent={solo} activeMembers={members} isGroupConversation={members.length > 1}
        client={client} bundles={data.bundles} loading={false} expanded={false}
        runtimeCatalog={{ status: 'ready', models: [] }} onRuntimeSaved={vi.fn()} onModelCatalogRetry={vi.fn()}
        onTab={vi.fn()} onClose={vi.fn()} onExpand={vi.fn()} onOpenConversation={vi.fn()}/>
    </ThreadClientProvider>))
    return actions
  }

  it('opens on the model controls and keeps library, membership and work actions separate', async () => {
    const actions = await profile([solo])
    expect(find('.ln-profile-sheet-hero .ln-avatar')?.style.getPropertyValue('--ln-avatar-size')).toBe('76px')
    expect(find('.ln-profile-sheet-hero h2')?.textContent).toBe('翻译室')
    expect(Array.from(document.querySelectorAll('.ln-profile-sheet-tabs [role="tab"]'), tab => tab.textContent))
      .toEqual(['详情', '资料库', '成员'])
    expect(find('[data-testid="profile-tab-details"]')?.getAttribute('aria-selected')).toBe('true')
    expect(find('.ln-profile-model-controls [data-testid="composer-model"]')).not.toBeNull()
    expect(find('[data-testid="composer-thinking"]')).not.toBeNull()
    await click('[data-testid="profile-tab-library"]')
    expect(document.querySelectorAll('.ln-asset-row')).toHaveLength(1)
    await click('.ln-asset-row')
    expect(actions.onArtifact).toHaveBeenCalledWith(expect.objectContaining({ artifact: data.bundles[0].artifacts[0] }))
    await click('[data-testid="profile-tab-members"]')
    expect(find('.ln-profile-members strong')?.textContent).toBe('Nova')
    await click('[data-testid="profile-add-member"]')
    expect(actions.onManageMembers).toHaveBeenCalledOnce()
    await click('[data-testid="inspector-switch-workbench"]')
    expect(actions.onMode).toHaveBeenCalledWith('work')
  })

  it('shows the group roster with a composite hero badge without exposing the lead’s model picker', async () => {
    const actions = await profile([solo, { ...solo, agentId: 'review', displayName: 'Iris' }])
    expect(find('.ln-profile-sheet-hero .ln-group-avatar.is-composite .ln-group-composite-disc')).not.toBeNull()
    expect(document.querySelectorAll('.ln-profile-sheet-hero .ln-group-avatar.is-composite .ln-avatar')).toHaveLength(1)
    expect(find('[data-testid="composer-model"]')).toBeNull()
    await click('[data-testid="profile-tab-members"]')
    await click('.ln-profile-members button:nth-child(2)')
    expect(actions.onManageAssistant).toHaveBeenCalledWith('review')
  })
})

describe('opening a specific archived result in the shell', () => {
  it('preserves chat, one review draft and one read across focus/restore; Escape returns to the invoking card', async () => {
    const port = connection()
    await mount(port)
    expect(find('.ln-inspector')).toBeNull()
    const chat = find('.ln-transcript')!
    const card = find('.ln-artifact-card')!
    await click('.ln-artifact-card')
    const reader = find('.ln-inspector > .ln-artifact-reader')!
    expect(reader.querySelector('.ln-artifact-text')?.textContent).toBe('archive: file-here')
    expect(find('.ln-artifact-overlay')).toBeNull()
    expect(find('.ln-transcript')).toBe(chat)
    const note = reader.querySelector('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(note, 'keep this note')
      note.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('[aria-label="展开面板"]')
    expect(find('.ln-app.ln-inspector-expanded')).not.toBeNull()
    expect(reader.dataset.expanded).toBe('true')
    const show = vi.fn(), hide = vi.fn()
    Object.defineProperties(reader, {
      requestFullscreen: { value: vi.fn().mockRejectedValue(new Error('denied')) },
      showPopover: { value: show }, hidePopover: { value: hide }
    })
    await click('[aria-label="全屏查看"]')
    expect(show).toHaveBeenCalledTimes(1)
    expect(reader.dataset.full).toBe('true')
    expect(find('.ln-conversation')?.hasAttribute('inert')).toBe(true)
    await escape()
    expect(find('.ln-conversation')?.hasAttribute('inert')).toBe(false)
    expect(hide).toHaveBeenCalledTimes(1)
    expect(reader.dataset.full).toBeUndefined()
    expect(reader.dataset.expanded).toBe('true')
    await escape()
    expect(find('.ln-app.ln-inspector-expanded')).toBeNull()
    expect(find('.ln-artifact-reader')).toBe(reader)
    expect(reader.querySelector('textarea')).toBe(note)
    expect(note.value).toBe('keep this note')
    expect(port.reads()).toEqual([{ missionId: 'mission-here', artifactId: 'file-here' }])
    await escape()
    await act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => resolve())) })
    expect(find('.ln-inspector')).toBeNull()
    expect(document.activeElement).toBe(card)
    expect(data.select).not.toHaveBeenCalled()
    await click('.ln-artifact-card')
    expect(document.querySelector<HTMLTextAreaElement>('.ln-artifact-review-composer textarea')?.value).toBe('keep this note')
  })

  it('quotes the current text into the original composer without re-opening the chat or sending it', async () => {
    await mount(connection())
    const composer = find('.ln-composer textarea')!
    await click('.ln-artifact-card')
    await quoteBody()
    await act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => resolve())) })
    expect(find('.ln-artifact-reader')).toBeNull()
    expect(find('[data-slot="artifact-quote-chip"]')?.textContent).toContain('archive: file-here')
    expect(document.activeElement).toBe(composer)
    expect(data.send).not.toHaveBeenCalled()
    expect(data.select).not.toHaveBeenCalled()
    expect(data.openConversation).not.toHaveBeenCalled()
  })

  it('opens a saved source quote on demand in one reader without sending or switching threads', async () => {
    const source = '<p id="entry">原文</p>'
    const start = source.indexOf('原文')
    const quote = htmlSourceQuote({ artifactId: 'file-here', version: 1, file: 'here.html', sourceText: source, start, end: start + 2, text: '原文' })!
    const current = bundle('here')
    data.bundles = [{ ...current, artifacts: [{ ...current.artifacts[0], relativePath: 'here.html' }] }]
    data.snapshot.messages = [{ id: 'msg', sequence: 1, authorId: 'local_user', authorType: 'user', withdrawn: false,
      createdAt: '2026-11-27T10:00:30Z', body: withQuote('这里改一下', quote), attachments: [] }]
    const port = connection(source)
    await mount(port)
    expect(port.reads()).toHaveLength(0)
    await click('[data-slot="artifact-quote"] button[aria-label="回看原文"]')
    expect(document.querySelectorAll('.ln-artifact-reader')).toHaveLength(1)
    expect(find('.ln-inspector pre[data-html-view="source"]')?.textContent).toBe(source)
    expect(window.getSelection()?.toString()).toBe('原文')
    expect(port.reads()).toEqual([{ missionId: 'mission-here', artifactId: 'file-here' }])
    expect(data.send).not.toHaveBeenCalled()
    expect(data.select).not.toHaveBeenCalled()
  })

  it('opens ordinary work separately, returns to assets, and drops the reader before switching hosts', async () => {
    await mount(connection())
    await click('.ln-chat-work-toggle')
    expect(find('.ln-inspector-header-actions')).not.toBeNull()
    expect(find('.ln-artifact-reader')).toBeNull()
    await click('#workspace-tab-assets')
    await click('.ln-asset-row')
    expect(find('.ln-inspector .ln-artifact-text')?.textContent).toBe('archive: file-here')
    await escape()
    expect(find('#workspace-tab-assets')?.getAttribute('aria-selected')).toBe('true')
    await click('.ln-asset-row')
    const next = connection()
    await mount(next)
    expect(find('.ln-artifact-reader')).toBeNull()
    expect(find('.ln-inspector')).toBeNull()
    expect(next.reads()).toEqual([])
  })

  it('keeps the clicked edition read-only on a replacement and never carries it to the next thread', async () => {
    const port = connection()
    await mount(port)
    await click('.ln-artifact-card')
    const body = find('.ln-artifact-text')
    expect(body?.textContent).toBe('archive: file-here')
    expect(find('.ln-artifact-accept')).not.toBeNull()
    const changed = bundle('here')
    changed.artifacts[0] = { ...changed.artifacts[0], sha256: 'b'.repeat(64) }
    data.bundles = [changed, bundle('other')]
    await mount(port)
    expect(find('.ln-artifact-text')).toBe(body)
    expect(find('.ln-artifact-reader [role="alert"]')).not.toBeNull()
    expect(find('.ln-artifact-accept')).toBeNull()
    data.selectedId = 'other'; data.snapshot.thread.id = 'other'
    await mount(port)
    expect(find('.ln-artifact-reader')).toBeNull()
    expect(port.reads()).toHaveLength(1)
  })

  it('uses a single dialog for cramped frames and cross-thread search without changing the underlying chat', async () => {
    const port = connection()
    await mount(port, 650)
    await click('.ln-artifact-card')
    expect(find('.ln-artifact-dialog .ln-artifact-text')?.textContent).toBe('archive: file-here')
    expect(find('.ln-inspector')).toBeNull()
    await click('[data-testid="artifact-close"]')
    await mount(port)
    await click('[data-testid="sidebar-search-trigger"]')
    expect(find('.ln-search-dialog > header')?.classList.contains('ln-sr-only')).toBe(true)
    expect(document.activeElement).toBe(find('.ln-search-dialog input'))
    await click('[role="option"][id$="artifact%3Afile-other"]')
    expect(document.querySelectorAll('.ln-artifact-reader')).toHaveLength(1)
    expect(find('.ln-artifact-dialog .ln-artifact-text')?.textContent).toBe('archive: file-other')
    expect(find('.ln-inspector')).toBeNull()
    expect(find('.ln-artifact-card')?.textContent).toContain('here.txt')
    expect(data.select).not.toHaveBeenCalled()
    expect(data.openConversation).not.toHaveBeenCalled()
    await quoteBody()
    expect(data.select).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: 'other' }))
    expect(find('[data-slot="artifact-quote-chip"]')).toBeNull()
    data.selectedId = 'other'; data.snapshot.thread.id = 'other'
    await mount(port)
    expect(find('[data-slot="artifact-quote-chip"]')?.textContent).toContain('archive: file-other')
    expect(data.send).not.toHaveBeenCalled()
  })
})
