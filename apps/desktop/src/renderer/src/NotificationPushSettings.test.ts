import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { NotificationPushSettings, VapidGenerateRow, VapidRevokeRow } from './NotificationPushSettings'
import {
  barkServerFromInput,
  pushDeliveryEntriesFromUnknown,
  pushGenerateOutcomeFromUnknown,
  pushStatusFromUnknown,
  pushTestOutcomeFromUnknown,
  vapidFromEnvironment,
  vapidGeneratable,
  vapidGenerateLabel,
  vapidRevocable,
  type PushNotificationPort,
  type PushStatusSnapshot
} from './push-notification-contract'

const sectionSource = readFileSync(
  fileURLToPath(new URL('./NotificationPushSettings.tsx', import.meta.url)),
  'utf8'
)
const portalSource = readFileSync(
  fileURLToPath(new URL('../../../../web/src/push-notifications.ts', import.meta.url)),
  'utf8'
)

function port(): PushNotificationPort {
  return {
    status: async () => { throw new Error('not read in static markup') },
    subscribe: async () => { throw new Error('not read in static markup') },
    unsubscribe: async () => { throw new Error('not read in static markup') },
    saveBark: async () => { throw new Error('not read in static markup') },
    revokeVapid: async () => { throw new Error('not read in static markup') },
    generateVapid: async () => { throw new Error('not read in static markup') },
    sendTest: async () => ({ ok: true, results: [] }),
    ledger: async () => []
  }
}

function status(overrides: Partial<PushStatusSnapshot> = {}): PushStatusSnapshot {
  return {
    webPushEnabled: true,
    applicationServerKey: 'AQAB',
    subscriptionCount: 0,
    thisDeviceSubscribed: false,
    // The Desktop is the local owner, so the Host admits the gesture here.
    keyManagementAllowed: true,
    vapidStored: false,
    bark: { server: null, keyConfigured: false, source: 'settings' },
    vapidSource: 'settings',
    browserSupportsPush: true,
    ...overrides
  }
}

function revokeButton(markup: string): string {
  const match = markup.match(/<button[^>]*class="[^"]*notification-push-revoke[^"]*"[^>]*>/u)
  if (!match) throw new Error('the revoke button is missing from the markup')
  return match[0]
}

describe('push status contract', () => {
  it('keeps the Host answer and defaults only display fields', () => {
    expect(pushStatusFromUnknown({}, true)).toEqual({
      webPushEnabled: false,
      applicationServerKey: null,
      subscriptionCount: 0,
      thisDeviceSubscribed: false,
      // Absent from the Host answer: no gesture is offered rather than a button
      // the Host would refuse.
      keyManagementAllowed: false,
      vapidStored: false,
      bark: { server: null, keyConfigured: false, source: 'settings' },
      vapidSource: 'settings',
      browserSupportsPush: true
    })
    expect(pushStatusFromUnknown({
      webPushEnabled: true,
      applicationServerKey: 'AQAB',
      subscriptionCount: 2,
      thisDeviceSubscribed: true,
      keyManagementAllowed: true,
      vapidStored: true,
      bark: { server: 'https://api.day.app', keyConfigured: true, source: 'env' },
      vapidSource: 'env'
    }, true)).toMatchObject({
      webPushEnabled: true,
      subscriptionCount: 2,
      thisDeviceSubscribed: true,
      keyManagementAllowed: true,
      vapidStored: true,
      bark: { source: 'env' },
      vapidSource: 'env'
    })
  })

  it('reads an unknown or absent source as the stored copy, never as the environment', () => {
    // Guessing "env" would hide the revoke gesture on a Host that does support
    // clearing; guessing "settings" only ever offers a gesture the Host reports back.
    expect(pushStatusFromUnknown({ bark: { source: 'operator' }, vapidSource: 'stored' }, true))
      .toMatchObject({ bark: { source: 'settings' }, vapidSource: 'settings' })
    expect(pushStatusFromUnknown({ vapidSource: 1 }, true).vapidSource).toBe('settings')
  })

  it('rejects an answer from a different contract instead of guessing', () => {
    expect(() => pushStatusFromUnknown(null, true)).toThrow('推送状态与当前客户端不兼容，请更新后重试。')
    expect(() => pushStatusFromUnknown('ok', true)).toThrow()
  })

  it('reads delivery entries and per-channel test outcomes without inventing rows', () => {
    expect(pushDeliveryEntriesFromUnknown({
      entries: [{ at: '2026-01-01T00:00:00Z', channel: 'bark', event: 'task_completed', status: 'delivered', detail: null }]
    })).toEqual([{ at: '2026-01-01T00:00:00Z', channel: 'bark', event: 'task_completed', status: 'delivered', detail: null }])
    expect(pushDeliveryEntriesFromUnknown(null)).toEqual([])
    expect(pushTestOutcomeFromUnknown({ ok: true, detail: 'sent' }))
      .toEqual({ ok: true, results: [{ channel: null, ok: true, skipped: false, detail: 'sent' }] })
    expect(pushTestOutcomeFromUnknown({ results: [{ channel: 'bark', ok: true, skipped: true }] }))
      .toEqual({ ok: true, results: [{ channel: 'bark', ok: true, skipped: true, detail: null }] })
    expect(pushTestOutcomeFromUnknown({ result: 'sent' })).toEqual({ ok: false, results: [] })
  })
})

describe('vapid revoke eligibility', () => {
  it('offers the revoke only when the Host owns the stored triple', () => {
    expect(vapidRevocable(status())).toBe(true)
    expect(vapidRevocable(status({ vapidSource: 'env' }))).toBe(false)
    // Nothing enabled means nothing to clear, whatever the source says.
    expect(vapidRevocable(status({ webPushEnabled: false, applicationServerKey: null }))).toBe(false)
    expect(vapidRevocable(status({ webPushEnabled: false, applicationServerKey: null, vapidSource: 'env' }))).toBe(false)
    expect(vapidFromEnvironment(status({ vapidSource: 'env' }))).toBe(true)
    expect(vapidFromEnvironment(status())).toBe(false)
  })
})

describe('bark server input', () => {
  it('normalises a pasted server address and drops a trailing slash', () => {
    expect(barkServerFromInput('  https://api.day.app/  ')).toEqual({ server: 'https://api.day.app', error: null })
    expect(barkServerFromInput('https://192.168.1.9:8443/bark')).toEqual({ server: 'https://192.168.1.9:8443/bark', error: null })
    expect(barkServerFromInput('')).toEqual({ server: null, error: null })
  })

  it('refuses an incomplete address, a non-https scheme and a key hidden in the URL', () => {
    expect(barkServerFromInput('api.day.app').error).toContain('格式不正确')
    expect(barkServerFromInput('ftp://api.day.app').error).toContain('https://')
    // The Host refuses a plain-HTTP Bark server too: the device key travels in
    // that request, so a public host is no exception.
    expect(barkServerFromInput('http://api.day.app')).toEqual({ server: null, error: expect.stringContaining('https://') })
    expect(barkServerFromInput('http://192.168.1.9:8080/bark')).toEqual({ server: null, error: expect.stringContaining('https://') })
    expect(barkServerFromInput('https://user:secret@api.day.app').error).toContain('请勿把 key 写在服务器地址里')
  })
})

describe('push section markup', () => {
  it('renders the section heading and never pre-renders a stored key', () => {
    const markup = renderToStaticMarkup(createElement(NotificationPushSettings, { port: port() }))

    expect(markup).toContain('aria-label="设备推送设置"')
    expect(markup).toContain('>设备推送</h2>')
    expect(markup).toContain('正在读取推送状态…')
    // Before the Host answers, no credential field exists at all.
    expect(markup).not.toContain('<input')
    expect(markup).not.toContain('value=')
  })

  it('describes the key as encrypted at rest, surviving a restart behind the environment', () => {
    // The rendered note only exists after the Host answers, so the section's own
    // copy is the source of truth for the wording. The old contract promised
    // process-memory-only storage and a re-entry after restart; the Host now seals
    // the key into its encrypted slot and deletes the old ciphertext on clear.
    const note = 'key 由服务端加密保存（落盘即密文，不存明文、不写日志、保存后也不会读回），重启后仍然可用；环境变量配置的 key 依然优先。撤销或清除后，旧密文会一并删除。'

    expect(sectionSource).toContain(note)
    expect(sectionSource).toContain('加密保存')
    expect(sectionSource).toContain('环境变量配置的 key 依然优先')
    expect(sectionSource).toContain('旧密文会一并删除')
    // The retired claims must not come back.
    expect(sectionSource).not.toContain('进程内存中')
    expect(sectionSource).not.toContain('重启后需要重新填写')
  })
})

describe('vapid revoke presentation (markup)', () => {
  // The revoke row is a hook-free component, so it renders for any Host state with
  // `renderToStaticMarkup`: this asserts what the user actually sees, always — not
  // only where an exotic hook harness happens to work.
  const row = (snapshot: PushStatusSnapshot, busy = false): string =>
    renderToStaticMarkup(createElement(VapidRevokeRow, { status: snapshot, busy, onRevoke: () => undefined }))

  it('offers the revoke when the Host stores the triple itself', () => {
    const markup = row(status())

    expect(markup).toContain('服务端推送密钥</strong>')
    expect(markup).toContain('服务端已保存推送密钥（非环境变量）')
    expect(revokeButton(markup)).not.toContain('disabled')
    expect(markup).toContain('清除服务端推送密钥')
    // The copy promises exactly the Host's own clear, and says nothing else is possible.
    expect(markup).toContain('撤销服务端保存的 VAPID 密钥')
    expect(markup).toContain('这里看不到也填不了私钥')
  })

  it('disables the revoke when a complete environment answers and says why', () => {
    const markup = row(status({ vapidSource: 'env' }))

    expect(markup).toContain('服务端已由环境变量配置推送密钥')
    expect(revokeButton(markup)).toContain('disabled')
    // The disclaimer is the point: clearing cannot remove the operator's variables.
    expect(markup).toContain('当前推送密钥来自环境变量，服务端无法从设置页删除')
    expect(markup).toContain('环境变量完整时仍会优先使用，浏览器推送仍然可用')
    expect(markup).not.toContain('撤销服务端保存的 VAPID 密钥')
  })

  it('offers nothing to clear when Web Push is not enabled', () => {
    const markup = row(status({ webPushEnabled: false, applicationServerKey: null }))

    expect(markup).toContain('服务端尚未配置推送密钥')
    expect(revokeButton(markup)).toContain('disabled')
    expect(markup).toContain('服务端尚未保存推送密钥，无需清除')
  })

  it('disables the gesture while a revoke is already running', () => {
    expect(revokeButton(row(status(), true))).toContain('disabled')
    expect(revokeButton(row(status(), true))).toContain('aria-busy="true"')
  })

  it('never renders a VAPID field and never echoes the public key', () => {
    const markup = row(status())

    // The triple is a Host secret with no read path: no key, no input, no echo.
    expect(markup).not.toContain('AQAB')
    expect(markup).not.toContain('<input')
    expect(markup).toContain('notification-push-revoke')
  })
})

describe('vapid revoke source and wire', () => {
  it('offers only the clear patch: no VAPID field and no key in the request', () => {
    expect(sectionSource).toContain("port.revokeVapid()")
    expect(sectionSource).not.toMatch(/applicationServerKey|privateKey|vapidPrivate|vapidPublic/u)
    // The wire payload is the clear patch and nothing else.
    expect(portalSource).toContain("PUSH_OPERATIONS.config, { vapid: { clear: true } }")
    expect(portalSource).not.toMatch(/vapid:\s*\{[^}]*clear:\s*true[^}]*key/u)
  })

  it('refreshes the Host status after the revoke instead of assuming the result', () => {
    // `run` applies the answered snapshot; the success copy is only a notice, and
    // the notice never claims the browser push is gone.
    const action = sectionSource.slice(sectionSource.indexOf("void run('revoke'"))
    expect(action).toContain("'已清除服务端保存的推送密钥（VAPID）。'")
    expect(action.slice(0, 240)).not.toMatch(/webPushEnabled\s*[:=]|已关闭|推送已停用/u)
    expect(sectionSource).toContain('const applyStatus = useCallback')
  })
})

describe('vapid generation contract', () => {
  it('offers the gesture only when the Host says the caller is the owner', () => {
    expect(vapidGeneratable(status())).toBe(true)
    // A member answer carries `keyManagementAllowed: false`; offering the button
    // would promise something the Host refuses.
    expect(vapidGeneratable(status({ keyManagementAllowed: false }))).toBe(false)
  })

  it('reads a stored triple as a replacement, never as a first generation', () => {
    expect(vapidGenerateLabel(status({ vapidStored: false }))).toBe('生成推送密钥')
    // Reading 「生成推送密钥」after a triple exists would describe a no-op.
    expect(vapidGenerateLabel(status({ vapidStored: true }))).toBe('重新生成')
  })

  it('reads the generation answer with the new state and the gesture facts', () => {
    const answer = {
      webPushEnabled: true,
      applicationServerKey: 'BPnew',
      subscriptionCount: 1,
      thisDeviceSubscribed: true,
      keyManagementAllowed: true,
      vapidStored: true,
      regenerated: true,
      resubscribeRequired: true,
      bark: { server: null, keyConfigured: false, source: 'settings' },
      vapidSource: 'settings'
    }
    expect(pushGenerateOutcomeFromUnknown(answer, true)).toMatchObject({
      webPushEnabled: true,
      applicationServerKey: 'BPnew',
      keyManagementAllowed: true,
      vapidStored: true,
      regenerated: true,
      resubscribeRequired: true,
      browserSupportsPush: true
    })
    // A first generation is stated as one: nothing was replaced, so no device
    // has to subscribe again.
    expect(pushGenerateOutcomeFromUnknown({ ...answer, regenerated: false, resubscribeRequired: false }, true))
      .toMatchObject({ regenerated: false, resubscribeRequired: false })
    // An answer that names no gesture is a first generation, never a rotation the
    // Host did not claim.
    const { regenerated: _regenerated, resubscribeRequired: _resubscribe, ...withoutGesture } = answer
    expect(pushGenerateOutcomeFromUnknown(withoutGesture, true))
      .toMatchObject({ regenerated: false, resubscribeRequired: false })
  })
})

describe('vapid generation presentation (markup)', () => {
  const row = (snapshot: PushStatusSnapshot, busy = false): string =>
    renderToStaticMarkup(createElement(VapidGenerateRow, { status: snapshot, busy, onGenerate: () => undefined }))

  function generateButton(markup: string): string {
    const match = markup.match(/<button[^>]*class="[^"]*notification-push-generate[^"]*"[^>]*>/u)
    if (!match) throw new Error('the generate button is missing from the markup')
    return match[0]
  }

  it('offers 「生成推送密钥」before anything is stored', () => {
    const markup = row(status({ webPushEnabled: false, applicationServerKey: null, vapidStored: false }))

    expect(markup).toContain('生成推送密钥</strong>')
    expect(markup).toContain('由这台机器生成 Web Push 所需的 VAPID 密钥对。')
    expect(generateButton(markup)).not.toContain('disabled')
    expect(markup).toContain('>生成推送密钥</button>')
    // The copy promises secrecy: the private half is never displayed.
    expect(markup).toContain('私钥只在服务端生成并以密文保存')
    expect(markup).toContain('不会显示、返回或写入日志')
    expect(markup).not.toContain('重新生成')
  })

  it('reads as 「重新生成」and warns that devices must resubscribe', () => {
    const markup = row(status({ vapidStored: true }))

    expect(markup).toContain('已生成过服务端推送密钥，可重新生成。')
    expect(markup).toContain('>重新生成</button>')
    // The warning is the point of the rework: a rotation breaks old subscriptions.
    expect(markup).toContain('重新生成会换掉这对密钥：已经订阅的设备必须重新订阅')
    expect(markup).not.toContain('>生成推送密钥</button>')
  })

  it('says the generated copy is a server-saved copy below a complete environment', () => {
    const markup = row(status({ vapidStored: true, vapidSource: 'env' }))

    expect(markup).toContain('当前推送密钥来自环境变量，环境变量完整时仍然优先')
    expect(markup).toContain('这里生成的是服务端自己保存的副本，环境变量移除后才会生效')
    expect(generateButton(markup)).not.toContain('disabled')
  })

  it('offers no gesture at all to a caller the Host did not call the owner', () => {
    // Not a disabled button: the Host would refuse it, so there is nothing to show.
    expect(row(status({ keyManagementAllowed: false }))).toBe('')
  })

  it('disables the gesture while a generation is already running', () => {
    expect(generateButton(row(status(), true))).toContain('disabled')
    expect(generateButton(row(status(), true))).toContain('aria-busy="true"')
  })

  it('never renders the public key and never an input', () => {
    const markup = row(status({ applicationServerKey: 'BPneverRenderThis' }))

    expect(markup).not.toContain('BPneverRenderThis')
    expect(markup).not.toContain('<input')
  })
})

describe('vapid generation source and wire', () => {
  it('calls the owner operation and sends no secret', () => {
    expect(sectionSource).toContain('port.generateVapid()')
    expect(portalSource).toContain("generateVapid: 'push.config.generateVapid'")
    // Nothing secret travels: the request body is empty, and the section has no
    // field for a key at all.
    expect(portalSource).toContain('PUSH_OPERATIONS.generateVapid, {}')
  })

  it('states what the Host answered instead of a generic success', () => {
    const call = sectionSource.slice(sectionSource.indexOf('void port.generateVapid()'))
    // A rotation is reported as a rotation, with the resubscribe consequence.
    expect(call).toContain('已重新生成服务端推送密钥，已经订阅的设备需要重新订阅。')
    expect(call).toContain('已生成服务端推送密钥。')
    expect(call.slice(0, 400)).toContain('next.resubscribeRequired')
    expect(sectionSource).toContain('const applyStatus = useCallback')
  })

  it('renders the gesture from the Host authority flag, not from a Renderer role', () => {
    // The section never guesses who may mint the key: it reads the flag the Host
    // answered, so the button and the admitted operation cannot disagree.
    expect(sectionSource).toContain('vapidGeneratable(status)')
    expect(sectionSource).not.toMatch(/isOwner|isAdmin|role\s*===|user\.role/u)
  })
})
