import { describe, expect, it, vi } from 'vitest'
import {
  clearQuickAskDraft,
  createQuickAskHandoff,
  cycleQuickAskAgent,
  defaultQuickAskAgentId,
  emptyQuickAskDrafts,
  quickAskAgents,
  quickAskHandoffError,
  quickAskShortcutMatches,
  readQuickAskDraft,
  writeQuickAskDraft,
  type QuickAskHandoffPort
} from './quick-ask'
import type { AgentProfile } from './types'

function agent(agentId: string, patch: Partial<AgentProfile> = {}): AgentProfile {
  return {
    agentId,
    displayName: agentId,
    avatarRef: null,
    accent: null,
    teamRole: '',
    professionalResponsibilities: '',
    personalityTraits: [],
    workingPrinciples: '',
    growthTopic: '',
    defaultCapabilities: [],
    presence: 'present',
    runtimeConfiguration: null,
    runtimeReadiness: { status: 'ready', blockers: [] },
    memberOrder: 0,
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    removedAt: null,
    ...patch
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function keyEvent(patch: Record<string, unknown> = {}) {
  return {
    key: 'k',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    keyCode: 75,
    repeat: false,
    defaultPrevented: false,
    ...patch
  }
}

describe('quick ask drafts stay isolated per assistant', () => {
  it('reads, writes and clears only the exact assistant draft', () => {
    const empty = emptyQuickAskDrafts()
    expect(readQuickAskDraft(empty, 'a')).toBe('')
    expect(writeQuickAskDraft(empty, 'a', '')).toBe(empty)

    let drafts = writeQuickAskDraft(empty, 'a', 'A draft')
    drafts = writeQuickAskDraft(drafts, 'b', 'B draft')
    expect(readQuickAskDraft(drafts, 'a')).toBe('A draft')
    expect(readQuickAskDraft(drafts, 'b')).toBe('B draft')

    const newer = writeQuickAskDraft(drafts, 'a', 'A newer')
    expect(clearQuickAskDraft(newer, 'a', 'A draft')).toBe(newer)
    expect(clearQuickAskDraft(newer, 'a', 'A newer')).toEqual({ b: 'B draft' })
    expect(clearQuickAskDraft(drafts, 'missing', 'A draft')).toBe(drafts)
  })
})

describe('quick ask assistant selection', () => {
  it('filters removed members and cycles in both directions', () => {
    const removed = agent('gone', { presence: 'removed' })
    const deleted = agent('deleted', { removedAt: '2026-01-01T00:00:00.000Z' })
    const primary = agent('pi', { isBuiltinPiPrimary: true })
    const other = agent('other', { teamRole: 'Reviewer', professionalResponsibilities: 'Audit security' })
    const available = quickAskAgents([removed, primary, deleted, other])
    expect(available.map(item => item.agentId)).toEqual(['pi', 'other'])

    expect(defaultQuickAskAgentId(available, 'other')).toBe('other')
    expect(defaultQuickAskAgentId(available, 'gone')).toBe('pi')
    expect(defaultQuickAskAgentId([], 'other')).toBe('')
    expect(cycleQuickAskAgent(available, 'pi', 1)).toBe('other')
    expect(cycleQuickAskAgent(available, 'other', 1)).toBe('pi')
    expect(cycleQuickAskAgent(available, 'other', -1)).toBe('pi')
    expect(cycleQuickAskAgent(available, 'pi', -1)).toBe('other')
    expect(cycleQuickAskAgent(available, 'unknown', 1)).toBe('pi')
    expect(cycleQuickAskAgent(available, 'unknown', -1)).toBe('other')
    expect(cycleQuickAskAgent([], 'pi', 1)).toBe('')
  })
})

describe('quick ask shortcut', () => {
  it('matches only the unused primary+Shift+K shortcut and never IME, repeat or held keys', () => {
    expect(quickAskShortcutMatches(keyEvent({ metaKey: true, shiftKey: true }), 'MacIntel')).toBe(true)
    expect(quickAskShortcutMatches(keyEvent({ ctrlKey: true, shiftKey: true }), 'Win32')).toBe(true)
    expect(quickAskShortcutMatches(keyEvent({ ctrlKey: true }), 'Win32')).toBe(false)
    expect(quickAskShortcutMatches(keyEvent({ ctrlKey: true, shiftKey: true, altKey: true }), 'Win32')).toBe(false)
    expect(quickAskShortcutMatches(keyEvent({ ctrlKey: true, shiftKey: true, key: 'j' }), 'Win32')).toBe(false)
    expect(quickAskShortcutMatches(keyEvent({ ctrlKey: true, shiftKey: true, isComposing: true }), 'Win32')).toBe(false)
    expect(quickAskShortcutMatches(keyEvent({ ctrlKey: true, shiftKey: true, keyCode: 229 }), 'Win32')).toBe(false)
    expect(quickAskShortcutMatches(keyEvent({ ctrlKey: true, shiftKey: true, repeat: true }), 'Win32')).toBe(false)
    expect(quickAskShortcutMatches(keyEvent({ ctrlKey: true, shiftKey: true, defaultPrevented: true }), 'Win32')).toBe(false)
    expect(quickAskShortcutMatches(keyEvent({ metaKey: true, shiftKey: true }), 'Win32')).toBe(false)
    expect(quickAskShortcutMatches(keyEvent({ ctrlKey: true, shiftKey: true }), 'MacIntel')).toBe(false)
    expect(quickAskShortcutMatches(keyEvent({ metaKey: true, ctrlKey: true, shiftKey: true }), 'MacIntel')).toBe(false)
  })
})

describe('quick ask handoff', () => {
  const agents = [agent('a'), agent('b')]

  it('validates the selected assistant and non-empty question before creating anything', async () => {
    expect(quickAskHandoffError({ agentId: '', text: 'hi' }, agents)).toBe('请选择一位助手。')
    expect(quickAskHandoffError({ agentId: 'missing', text: 'hi' }, agents)).toBe('原队员不可用，请重新选择。')
    expect(quickAskHandoffError({ agentId: 'a', text: '   ' }, agents)).toBe('先写下要交给助手的问题。')
    const image = new File(['x'], 'shot.png', { type: 'image/png' })
    expect(quickAskHandoffError({ agentId: 'a', text: '', files: [image] }, agents)).toBeNull()
    expect(quickAskHandoffError({ agentId: 'a', text: '  hello  ' }, agents)).toBeNull()

    const port: QuickAskHandoffPort = {
      createThread: vi.fn(async () => 'thread'),
      fillDraft: vi.fn(),
      clearDraft: vi.fn(),
      openConversation: vi.fn(async () => {})
    }
    const controller = createQuickAskHandoff()
    const result = await controller.handoff({ agentId: 'missing', text: 'hi' }, agents, port)
    expect(result).toEqual({ status: 'invalid', message: '原队员不可用，请重新选择。' })
    expect(port.createThread).not.toHaveBeenCalled()
    expect(controller.busy).toBe(false)
  })

  it('creates once, fills only the new thread draft, clears the exact quick-ask draft, and never sends', async () => {
    const gate = deferred<string>()
    const port: QuickAskHandoffPort = {
      createThread: vi.fn(() => gate.promise),
      fillDraft: vi.fn(),
      clearDraft: vi.fn(),
      openConversation: vi.fn(async () => {})
    }
    const controller = createQuickAskHandoff()
    const first = controller.handoff({ agentId: 'a', text: '  keep\nthis text  ' }, agents, port)
    expect(controller.busy).toBe(true)
    const second = await controller.handoff({ agentId: 'a', text: '  keep\nthis text  ' }, agents, port)
    expect(second).toEqual({ status: 'busy' })
    expect(port.createThread).toHaveBeenCalledTimes(1)
    expect(port.createThread).toHaveBeenCalledWith('a')
    gate.resolve('thread-new')
    await expect(first).resolves.toEqual({ status: 'done', threadId: 'thread-new' })
    expect(port.fillDraft).toHaveBeenCalledExactlyOnceWith('thread-new', '  keep\nthis text  ')
    expect(port.clearDraft).toHaveBeenCalledExactlyOnceWith('a', '  keep\nthis text  ')
    expect(port.openConversation).toHaveBeenCalledExactlyOnceWith('thread-new')
    expect(controller.busy).toBe(false)
  })

  it('only enqueues an explicit send after opening, once even if the two actions overlap', async () => {
    const opening = deferred<void>()
    const port: QuickAskHandoffPort = {
      createThread: vi.fn(async () => 'new-b'), fillDraft: vi.fn(), clearDraft: vi.fn(),
      openConversation: vi.fn(() => opening.promise)
    }
    const controller = createQuickAskHandoff()
    const input = { agentId: 'b', text: '  question  ' }
    const sendNow = vi.fn(() => true)
    const first = controller.handoff(input, agents, port, { sendNow })
    await Promise.resolve()
    expect(port.fillDraft).toHaveBeenCalledExactlyOnceWith('new-b', input.text)
    expect(port.openConversation).toHaveBeenCalledExactlyOnceWith('new-b')
    expect(sendNow).not.toHaveBeenCalled()
    await expect(controller.handoff(input, agents, port, { sendNow })).resolves.toEqual({ status: 'busy' })
    await expect(controller.handoff(input, agents, port)).resolves.toEqual({ status: 'busy' })
    opening.resolve()
    await expect(first).resolves.toEqual({ status: 'done', threadId: 'new-b' })
    expect(port.createThread).toHaveBeenCalledExactlyOnceWith('b')
    expect(sendNow).toHaveBeenCalledExactlyOnceWith('new-b', 'b')
    expect(port.clearDraft).toHaveBeenCalledExactlyOnceWith('b', input.text)
  })

  it('never sends after a failed open or sends over a changed draft on retry', async () => {
    const port: QuickAskHandoffPort = {
      createThread: vi.fn(async () => 'new-b'), fillDraft: vi.fn(), clearDraft: vi.fn(),
      openConversation: vi.fn(async () => {}).mockRejectedValueOnce(new Error('cannot open'))
    }
    const controller = createQuickAskHandoff()
    const input = { agentId: 'b', text: 'keep this' }
    const sendNow = vi.fn(() => false)
    expect((await controller.handoff(input, agents, port, { sendNow })).status).toBe('open-failed')
    expect(sendNow).not.toHaveBeenCalled()
    expect((await controller.handoff(input, agents, port, { sendNow })).status).toBe('invalid')
    expect(port.createThread).toHaveBeenCalledTimes(1)
    expect(sendNow).toHaveBeenCalledExactlyOnceWith('new-b', 'b')
    expect(port.clearDraft).not.toHaveBeenCalled()
  })

  it('ignores a late creation receipt after closing without filling, opening or clearing a newer draft', async () => {
    const gate = deferred<string>()
    const port: QuickAskHandoffPort = {
      createThread: vi.fn(() => gate.promise),
      fillDraft: vi.fn(),
      clearDraft: vi.fn(),
      openConversation: vi.fn(async () => {})
    }
    const controller = createQuickAskHandoff()
    const pending = controller.handoff({ agentId: 'a', text: 'old question' }, agents, port)
    controller.invalidate()
    gate.resolve('thread-late')
    await expect(pending).resolves.toEqual({ status: 'stale' })
    expect(port.fillDraft).not.toHaveBeenCalled()
    expect(port.clearDraft).not.toHaveBeenCalled()
    expect(port.openConversation).not.toHaveBeenCalled()
    expect(controller.busy).toBe(false)
  })

  it('does not clear an independent QuickAsk draft when the new task comes from the conversation', async () => {
    const port: QuickAskHandoffPort = {
      createThread: vi.fn(async () => 'thread-from-conversation'),
      fillDraft: vi.fn(),
      clearDraft: vi.fn(),
      openConversation: vi.fn(async () => {})
    }
    const controller = createQuickAskHandoff()
    await expect(controller.handoff({ agentId: 'a', text: 'same words' }, agents, port, { clearQuickAskDraft: false }))
      .resolves.toEqual({ status: 'done', threadId: 'thread-from-conversation' })
    expect(port.fillDraft).toHaveBeenCalledExactlyOnceWith('thread-from-conversation', 'same words')
    expect(port.clearDraft).not.toHaveBeenCalled()
  })

  it('passes confirmed files through fillDraft and keeps same text with different images distinct', async () => {
    const imageA = new File(['a'], 'a.png', { type: 'image/png' })
    const imageB = new File(['b'], 'b.png', { type: 'image/png' })
    const createThread = vi.fn<QuickAskHandoffPort['createThread']>()
      .mockResolvedValueOnce('thread-a').mockResolvedValueOnce('thread-b').mockResolvedValueOnce('thread-c')
    const openConversation = vi.fn<QuickAskHandoffPort['openConversation']>()
      .mockRejectedValueOnce(new Error('open failed')).mockImplementation(async () => {})
    const port: QuickAskHandoffPort = {
      createThread, fillDraft: vi.fn(), clearDraft: vi.fn(), openConversation
    }
    const controller = createQuickAskHandoff()
    const failed = await controller.handoff({ agentId: 'a', text: 'same', files: [imageA] }, agents, port, { scopeKey: 'scope' })
    expect(failed.status).toBe('open-failed')
    expect(port.fillDraft).toHaveBeenNthCalledWith(1, 'thread-a', 'same', [imageA])

    const retryA = await controller.handoff({ agentId: 'a', text: 'same', files: [imageA] }, agents, port, { scopeKey: 'scope' })
    expect(retryA).toEqual({ status: 'done', threadId: 'thread-a' })
    expect(createThread).toHaveBeenCalledTimes(1)
    expect(port.clearDraft).toHaveBeenCalledExactlyOnceWith('a', 'same')

    const distinct = await controller.handoff({ agentId: 'a', text: 'same', files: [imageB] }, agents, port, { scopeKey: 'scope' })
    expect(distinct).toEqual({ status: 'done', threadId: 'thread-b' })
    expect(createThread).toHaveBeenCalledTimes(2)
    expect(port.fillDraft).toHaveBeenNthCalledWith(2, 'thread-b', 'same', [imageB])

    const againB = await controller.handoff({ agentId: 'a', text: 'same', files: [imageB] }, agents, port, { scopeKey: 'scope' })
    expect(againB).toEqual({ status: 'done', threadId: 'thread-c' })
    expect(createThread).toHaveBeenCalledTimes(3)
    expect(port.fillDraft).toHaveBeenNthCalledWith(3, 'thread-c', 'same', [imageB])
    expect(openConversation).toHaveBeenCalledTimes(4)
  })

  it('does not clear the draft when close or unmount arrives during the open await', async () => {
    const pendingOpen = deferred<void>()
    const port: QuickAskHandoffPort = {
      createThread: vi.fn(async () => 'thread-open'),
      fillDraft: vi.fn(),
      clearDraft: vi.fn(),
      openConversation: vi.fn(() => pendingOpen.promise)
    }
    const controller = createQuickAskHandoff()
    const sendNow = vi.fn(() => true)
    const pending = controller.handoff(
      { agentId: 'a', text: 'keep', files: [new File(['x'], 'x.png', { type: 'image/png' })] },
      agents, port, { scopeKey: 'scope', sendNow }
    )
    await new Promise(resolve => setTimeout(resolve, 0))
    controller.invalidate()
    pendingOpen.resolve()
    await expect(pending).resolves.toEqual({ status: 'stale' })
    expect(port.fillDraft).toHaveBeenCalledExactlyOnceWith('thread-open', 'keep', expect.any(Array))
    expect(sendNow).not.toHaveBeenCalled()
    expect(port.clearDraft).not.toHaveBeenCalled()
  })

  it('discards failures arriving after closing during creation or navigation', async () => {
    for (const phase of ['create', 'open']) {
      const started = deferred<void>()
      const failure = deferred<never>()
      const failLater = () => { started.resolve(); return failure.promise }
      const port: QuickAskHandoffPort = {
        createThread: phase === 'create' ? failLater : async () => 'thread-new',
        openConversation: phase === 'open' ? failLater : vi.fn(async () => {}),
        fillDraft: vi.fn(), clearDraft: vi.fn()
      }
      const controller = createQuickAskHandoff()
      const pending = controller.handoff({ agentId: 'a', text: 'keep' }, agents, port)
      await started.promise
      controller.invalidate()
      failure.reject(new Error('late failure'))
      await expect(pending).resolves.toEqual({ status: 'stale' })
      expect(port.clearDraft).not.toHaveBeenCalled()
      expect(controller.busy).toBe(false)
    }
  })

  it('stops a late creation receipt when the account or assistant context changed', async () => {
    const gate = deferred<string>()
    let current = true
    const port: QuickAskHandoffPort = {
      createThread: vi.fn(() => gate.promise),
      fillDraft: vi.fn(),
      clearDraft: vi.fn(),
      openConversation: vi.fn(async () => {})
    }
    const controller = createQuickAskHandoff()
    const pending = controller.handoff({ agentId: 'a', text: 'late' }, agents, port, { isCurrent: () => current })
    current = false
    gate.resolve('thread-late-switch')
    await expect(pending).resolves.toEqual({ status: 'stale' })
    expect(port.fillDraft).not.toHaveBeenCalled()
    expect(port.clearDraft).not.toHaveBeenCalled()
    expect(port.openConversation).not.toHaveBeenCalled()

    const never = createQuickAskHandoff()
    const neverPort: QuickAskHandoffPort = {
      createThread: vi.fn(async () => 'unused'),
      fillDraft: vi.fn(),
      clearDraft: vi.fn(),
      openConversation: vi.fn(async () => {})
    }
    await expect(never.handoff({ agentId: 'a', text: 'late' }, agents, neverPort, { isCurrent: () => false }))
      .resolves.toEqual({ status: 'stale' })
    expect(neverPort.createThread).not.toHaveBeenCalled()
  })

  it('keeps created threads recoverable after an open failure and reopens them instead of recreating', async () => {
    const failingCreate: QuickAskHandoffPort = {
      createThread: vi.fn(async () => { throw new Error('raw secret create failure') }),
      fillDraft: vi.fn(),
      clearDraft: vi.fn(),
      openConversation: vi.fn(async () => {})
    }
    const createController = createQuickAskHandoff()
    const createResult = await createController.handoff({ agentId: 'a', text: 'hello' }, agents, failingCreate)
    expect(createResult).toEqual({ status: 'create-failed', message: '会话创建结果暂时不可用，请重试。' })
    expect(JSON.stringify(createResult)).not.toContain('raw secret')
    expect(failingCreate.fillDraft).not.toHaveBeenCalled()
    expect(createController.busy).toBe(false)

    const openConversation = vi.fn<QuickAskHandoffPort['openConversation']>()
      .mockRejectedValueOnce(new Error('raw secret open failure'))
      .mockImplementationOnce(async () => {})
    const recoverablePort: QuickAskHandoffPort = {
      createThread: vi.fn(async () => 'thread-created'),
      fillDraft: vi.fn(),
      clearDraft: vi.fn(),
      openConversation
    }
    const openController = createQuickAskHandoff()
    const failed = await openController.handoff({ agentId: 'a', text: 'hello' }, agents, recoverablePort, { scopeKey: 'account-a' })
    expect(failed).toEqual({ status: 'open-failed', threadId: 'thread-created', message: '会话已创建，但暂时无法打开。请刷新会话列表后重试。' })
    expect(JSON.stringify(failed)).not.toContain('raw secret')
    expect(recoverablePort.fillDraft).toHaveBeenCalledExactlyOnceWith('thread-created', 'hello')
    expect(recoverablePort.clearDraft).not.toHaveBeenCalled()
    expect(recoverablePort.createThread).toHaveBeenCalledTimes(1)
    expect(openController.busy).toBe(false)

    await expect(openController.handoff({ agentId: 'a', text: 'hello' }, agents, recoverablePort, { scopeKey: 'account-a' }))
      .resolves.toEqual({ status: 'done', threadId: 'thread-created' })
    expect(recoverablePort.createThread).toHaveBeenCalledTimes(1)
    expect(recoverablePort.fillDraft).toHaveBeenCalledTimes(1)
    expect(recoverablePort.clearDraft).toHaveBeenCalledExactlyOnceWith('a', 'hello')
    expect(openConversation).toHaveBeenCalledTimes(2)

    const accountAPort: QuickAskHandoffPort = {
      createThread: vi.fn(async () => 'thread-a'),
      fillDraft: vi.fn(),
      clearDraft: vi.fn(),
      openConversation: vi.fn(async () => { throw new Error('open failed') })
    }
    const accountBPort: QuickAskHandoffPort = {
      createThread: vi.fn(async () => 'thread-b'),
      fillDraft: vi.fn(),
      clearDraft: vi.fn(),
      openConversation: vi.fn(async () => {})
    }
    const scopeController = createQuickAskHandoff()
    await scopeController.handoff({ agentId: 'a', text: 'same' }, agents, accountAPort, { scopeKey: 'account-a' })
    await expect(scopeController.handoff({ agentId: 'a', text: 'same' }, agents, accountBPort, { scopeKey: 'account-b' }))
      .resolves.toEqual({ status: 'done', threadId: 'thread-b' })
    expect(accountAPort.createThread).toHaveBeenCalledTimes(1)
    expect(accountBPort.createThread).toHaveBeenCalledExactlyOnceWith('a')
  })
})
