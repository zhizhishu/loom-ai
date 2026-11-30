import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { NotificationPreference, StoredCommandResult } from '@contracts'
import { describe, expect, it, vi, afterEach } from 'vitest'
import type { ThreadClient } from './camp-client'
import { NotificationPreferenceEditor, parseNotificationSaveReceipt, saveNotificationPreference } from './NotificationSettings'

function preference(overrides: Partial<NotificationPreference> = {}): NotificationPreference {
  return {
    headsUpEnabled: true,
    approvalHeadsUpEnabled: true,
    userMentionHeadsUpEnabled: true,
    turnCompletedHeadsUpEnabled: true,
    turnIncompleteHeadsUpEnabled: true,
    singleChatHeadsUpEnabled: true, missionNeedsYouHeadsUpEnabled: true,
    missionStatusHeadsUpEnabled: true, taskStatusHeadsUpEnabled: false,
    missionStatuses: ['completed'], taskStatuses: ['completed', 'blocked', 'cancelled'],
    version: 4,
    updatedAt: '2026-08-13T00:00:00Z',
    ...overrides
  }
}

function renderPreferenceEditor(
  value: NotificationPreference,
  overrides: Partial<Parameters<typeof NotificationPreferenceEditor>[0]> = {}
): string {
  return renderToStaticMarkup(createElement(NotificationPreferenceEditor, {
    preference: value,
    savingKey: null,
    saveStatus: 'idle',
    error: null,
    onChange: () => undefined,
    onRetry: () => undefined,
    ...overrides
  }))
}

describe('notification settings', () => {
  it('uses one master switch and groups eight categories by conversation, mission and task', () => {
    const markup = renderPreferenceEditor(preference())

    expect(markup.match(/role="switch"/g)).toHaveLength(9)
    expect(markup).toContain('class="notification-master-panel"')
    for (const [id, title] of [['conversation', '会话'], ['mission', '使命'], ['task', '任务']]) {
      expect(markup).toContain(`id="notification-scenario-${id}">${title}</h3>`)
    }
    expect(markup).toContain('单聊回复')
    expect(markup).toContain('使命需要你')
    expect(markup).toContain('任务状态变更')
    expect(markup).toContain('已完成、受阻、已取消')
    expect(markup).toContain('aria-label="待审批"')
    expect(markup).toContain('aria-label="提到你"')
    expect(markup).toContain('aria-label="本轮完成"')
    expect(markup).toContain('aria-label="执行未完成"')
    expect(markup).not.toContain('普通队员消息')
    expect(markup).not.toContain('持久边界')
  })

  it('preserves category choices while the master switch disables heads-up delivery', () => {
    const markup = renderPreferenceEditor(preference({
      headsUpEnabled: false,
      userMentionHeadsUpEnabled: false
    }))

    expect(markup).toContain('aria-disabled="true"')
    expect(markup).toContain('4 / 5 项已保留')
    expect(markup).toContain('2 / 2 项已保留')
    expect(markup.match(/disabled=""/g)).toHaveLength(10)
    expect(markup).not.toContain('关闭主开关时会保留四类选择')
  })

  it('keeps the active preference focusable while exposing save and recovery states', () => {
    const savingMarkup = renderPreferenceEditor(preference(), {
      savingKey: 'userMentionHeadsUpEnabled'
    })
    const failedMarkup = renderPreferenceEditor(preference(), {
      error: '保存失败，已恢复之前的设置。'
    })

    expect(savingMarkup).toContain('保存中…')
    const activeInput = savingMarkup.match(
      /<input[^>]+data-notification-preference="userMentionHeadsUpEnabled"[^>]*>/
    )?.[0]
    expect(activeInput).toContain('aria-disabled="true"')
    expect(activeInput).toContain('checked=""')
    expect(activeInput).not.toMatch(/\sdisabled=/)
    expect(failedMarkup).toContain('role="alert"')
    expect(failedMarkup).toContain('保存失败，已恢复之前的设置。')
    expect(failedMarkup).toContain('>重试</button>')
  })

  it('turns one switch change into the exact versioned preference write', async () => {
    const previous = preference()
    const calls: Array<[string, unknown]> = []
    const result = {
      commandId: 'command-1',
      commandType: 'notification_episode.preference.update',
      status: 'applied' as const,
      code: 'notification_episode.preference_updated',
      payload: { ...previous, userMentionHeadsUpEnabled: false, version: previous.version + 1 },
      resultEntity: { entityType: 'notification_preference', entityId: '1' },
      recordedAt: '2026-08-13T00:00:01Z'
    }
    const client = {
      request: async (method: string, params?: unknown): Promise<typeof result> => {
        calls.push([method, params])
        return result
      }
    } as unknown as Pick<ThreadClient, 'request'>

    const saved = await saveNotificationPreference(client, previous, 'userMentionHeadsUpEnabled', false)

    expect(saved.next.userMentionHeadsUpEnabled).toBe(false)
    expect(saved.result).toBe(result)
    expect(previous.userMentionHeadsUpEnabled).toBe(true)
    expect(calls).toEqual([['notifications.preference.update', {
      commandId: expect.any(String),
      command: {
        expectedVersion: 4,
        headsUpEnabled: true,
        approvalHeadsUpEnabled: true,
        userMentionHeadsUpEnabled: false,
        turnCompletedHeadsUpEnabled: true,
        turnIncompleteHeadsUpEnabled: true,
        singleChatHeadsUpEnabled: true,
        missionNeedsYouHeadsUpEnabled: true,
        missionStatusHeadsUpEnabled: true,
        taskStatusHeadsUpEnabled: false,
        missionStatuses: ['completed'],
        taskStatuses: ['completed', 'blocked', 'cancelled']
      }
    }]])
  })

  describe('save receipt parsing', () => {
    const appliedPayload = { ...preference(), userMentionHeadsUpEnabled: false, version: 5 }

    function receipt(overrides: Partial<StoredCommandResult> = {}): StoredCommandResult {
      return {
        commandId: 'command-1',
        commandType: 'notification_episode.preference.update',
        status: 'applied',
        code: 'notification_episode.preference_updated',
        payload: appliedPayload,
        resultEntity: { entityType: 'notification_preference', entityId: '1' },
        recordedAt: '2026-08-13T00:00:01Z',
        ...overrides
      }
    }

    it('parses an applied receipt with a valid payload into the saved preference', () => {
      expect(parseNotificationSaveReceipt(receipt()))
        .toEqual({ kind: 'saved', preference: appliedPayload })
    })

    it('parses a rejected version-conflict receipt into the conflict current', () => {
      const current = preference({ version: 5, updatedAt: '2026-08-13T00:00:05Z' })
      expect(parseNotificationSaveReceipt(receipt({
        status: 'rejected',
        code: 'notification_episode.preference_conflict',
        payload: current as unknown as Record<string, unknown>
      }))).toEqual({ kind: 'conflict', current })
    })

    it('does not treat an accepted but unapplied status as success', () => {
      expect(parseNotificationSaveReceipt(receipt({ status: 'accepted' })))
        .toEqual({ kind: 'conflict', current: appliedPayload })
    })

    it('does not treat an applied receipt with a missing or malformed payload as success', () => {
      const missing = receipt({ payload: undefined as unknown as Record<string, unknown> })
      const malformed = receipt({ payload: { headsUpEnabled: 'yes', version: '5' } })
      expect(parseNotificationSaveReceipt(missing)).toEqual({ kind: 'failed' })
      expect(parseNotificationSaveReceipt(malformed)).toEqual({ kind: 'failed' })
    })

    it('does not crash or fabricate a current when a rejection carries a malformed payload', () => {
      expect(parseNotificationSaveReceipt(receipt({
        status: 'rejected',
        code: 'notification_episode.preference_conflict',
        payload: { headsUpEnabled: true }
      }))).toEqual({ kind: 'conflict', current: null })
    })
  })
})

const taskCapability = vi.hoisted(() => ({ enabled: true }))
vi.mock('./TaskCapabilityProvider', () => ({ useTaskCapability: () => taskCapability }))
afterEach(() => { taskCapability.enabled = true })

it('omits Task settings while unavailable without changing the stored choices', () => {
  taskCapability.enabled = false
  const value = preference({ taskStatusHeadsUpEnabled: true })
  const markup = renderPreferenceEditor(value)
  expect(markup).not.toContain('notification-scenario-task')
  expect(markup).not.toContain('任务状态变更')
  expect(value.taskStatusHeadsUpEnabled).toBe(true)
  expect(value.taskStatuses).toEqual(['completed', 'blocked', 'cancelled'])
  taskCapability.enabled = true
  expect(renderPreferenceEditor(value)).toContain('notification-scenario-task')
})
