/**
 * 登录设备区的名称与“本机”判定：标签重复/默认时用 device id 短尾区分，
 * “本机”只在 Host 真的回传了这个 deviceId 时出现。
 *
 * 纯函数 + 单行 SSR：不启动 Host，也不伪造身份数据。
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  deviceDisplayLabel,
  deviceIdTail,
  deviceIsCurrent,
  deviceLabelNeedsTail,
  deviceLabelParts,
  LoginDeviceList,
  PairedDeviceRow,
  portCurrentDeviceId,
  revokeOtherDevices,
  type PairedDeviceView,
  type PairedDevicesPort
} from './PairedDevicesSection'

/** 64 位 hex 的 Host 设备 id；只换末 4 位，模拟同一天登录的两台“Web 设备”。 */
const device = (tail: string, label: string, extra: Partial<PairedDeviceView> = {}): PairedDeviceView => ({
  deviceId: `${'0'.repeat(60)}${tail}`, label, cloudUserId: 'owner',
  pairedAt: 1_780_000_000_000, lastUsedAt: 1_780_000_600_000, revokedAt: null, ...extra
})
const row = (value: PairedDeviceView, props: { current?: boolean; peers?: PairedDeviceView[] } = {}) =>
  renderToStaticMarkup(createElement(PairedDeviceRow, { device: value, busy: false, onRevoke() {}, ...props }))

describe('login device labels', () => {
  it('takes the last four hex digits of the Host id as the short tail', () => {
    expect(deviceIdTail(`${'a'.repeat(60)}a1b2`)).toBe('····a1b2')
    expect(deviceIdTail(`${'A'.repeat(60)}C3D4`)).toBe('····c3d4')
  })

  it('adds the tail only for the default labels, an empty one, or a repeated one', () => {
    const web = device('a1b2', 'Web 设备')
    const other = device('c3d4', 'Web 设备')
    // Rust 的 DEFAULT_DEVICE_LABEL / 空标签补成「未命名设备」：任何一台都长这样。
    expect(deviceLabelNeedsTail(web, [web, other])).toBe(true)
    expect(deviceLabelParts(web, [web, other]).tail).toBe('····a1b2')
    expect(deviceLabelParts(other, [web, other]).tail).toBe('····c3d4')
    expect(deviceLabelParts(device('0001', '未命名设备')).tail).toBe('····0001')
    expect(deviceLabelParts(device('0002', '')).tail).toBe('····0002')
    // 本来就能区分的手写标签不加尾巴。
    const phone = device('0003', 'iPhone 浏览器')
    expect(deviceLabelNeedsTail(phone, [phone, web])).toBe(false)
    expect(deviceLabelParts(phone, [phone, web]).tail).toBeNull()
    expect(deviceDisplayLabel(phone, [phone, web])).toBe('iPhone 浏览器')
    // 重复的普通标签也只靠短尾区分，不改写标签本身。
    const twin = device('ffff', '工作电脑')
    expect(deviceDisplayLabel(twin, [twin, device('eeee', '工作电脑')])).toBe('工作电脑 ····ffff')
  })

  it('draws the tail in its own element, so the stored label stays untouched', () => {
    const web = device('a1b2', 'Web 设备')
    const html = row(web, { peers: [web, device('c3d4', 'Web 设备')] })
    expect(html).toContain('Web 设备')
    expect(html).toContain('<span class="ln-paired-device-tail">····a1b2</span>')
    // 撤销按钮的无障碍名带上同一串短尾，读屏也能分清两行。
    expect(html).toContain('aria-label="撤销 Web 设备 ····a1b2 的登录"')
    // 唯一的手写标签不出现短尾。
    const phone = device('0003', 'iPhone 浏览器')
    expect(row(phone, { peers: [phone] })).not.toContain('ln-paired-device-tail')
  })
})

describe('login device groups', () => {
  const local = device('aaaa', 'This browser')
  const phone = device('bbbb', 'Phone')
  const old = device('cccc', 'Old', { revokedAt: 1 })
  const tablet = device('dddd', 'Tablet')
  const list = (rows: PairedDeviceView[], currentId: string | null, defaultOpen = false) =>
    renderToStaticMarkup(<LoginDeviceList rows={rows} currentId={currentId} busy={false} defaultOpen={defaultOpen}
      onBatch={async () => []} renderRow={(row, current, checkbox) =>
        <PairedDeviceRow key={row.deviceId} device={row} current={current} checkbox={checkbox} busy={false} onRevoke={() => {}}/>}/>)

  it('pins this device and only offers checkboxes on active remote rows', () => {
    const html = list([phone, old, local], local.deviceId)
    expect(html.indexOf('This browser')).toBeLessThan(html.indexOf('ln-login-fold'))
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('其他登录设备（2 台）')
    expect(html.match(/type="checkbox"/g)).toHaveLength(1)
    expect(html).toContain('选择设备：Phone')
    expect(html).toContain('class="ln-login-tools" data-selected="false"')
    expect(html).toContain('撤销已选（0）')
    const remote = html.split(`data-device-id="${phone.deviceId}"`)[1]!.split('</article>')[0]!
    expect(remote).toContain('aria-label="选择设备：Phone"')
    expect(remote).toContain('aria-label="撤销 Phone 的登录"')
    expect(remote).toContain('最近使用')
    expect(remote).toContain('配对时间')
    expect(html).toContain('退出其他全部设备')
    expect(list([local], local.deviceId)).not.toContain('ln-login-fold')
    expect(list([local, phone], local.deviceId, true)).toContain('data-open="true"')
  })

  it('does not offer bulk actions without a confirmed session ID', () => {
    const html = list([phone, local], null, true)
    expect(html).not.toContain('type="checkbox"')
    expect(html).not.toContain('退出其他全部设备')
    expect(html).toContain('撤销登录')
  })

  it('runs writes one at a time, retaining failed IDs and continuing the batch', async () => {
    const events: string[] = []
    const failed = await revokeOtherDevices([phone, tablet], () => local.deviceId, async id => {
      events.push('start:' + id)
      await Promise.resolve()
      events.push('end:' + id)
      if (id === phone.deviceId) throw new Error('failed')
    })
    expect(events).toEqual([phone.deviceId, tablet.deviceId].flatMap(id => ['start:' + id, 'end:' + id]))
    expect(failed).toEqual([phone.deviceId])
  })

  it('checks for self, revoked rows and a changed session before each write', async () => {
    const writes: string[] = []
    await revokeOtherDevices([local, old, phone, tablet], () => writes.length ? tablet.deviceId : local.deviceId,
      async id => { writes.push(id) })
    await revokeOtherDevices([phone], () => null, async id => { writes.push(id) })
    expect(writes).toEqual([phone.deviceId])
  })
})

describe('which login device is this page', () => {
  it('marks 本机 only when the Host id matches that row', () => {
    const web = device('a1b2', 'Web 设备')
    expect(deviceIsCurrent(web, web.deviceId)).toBe(true)
    expect(deviceIsCurrent(web, device('c3d4', 'Web 设备').deviceId)).toBe(false)
    expect(deviceIsCurrent(web, null)).toBe(false)
    const html = row(web, { current: true })
    expect(html).toContain('data-device-current="true"')
    expect(html).toContain('>本机</span>')
  })

  it('never claims 本机 without a real id for this session', () => {
    const web = device('a1b2', 'Web 设备')
    const plain = row(web)
    expect(plain).not.toContain('data-device-current')
    expect(plain).not.toContain('本机')
    expect(portCurrentDeviceId(null)).toBeNull()
    expect(portCurrentDeviceId({ list: async () => ({ devices: [] }), revoke: async (deviceId: string) => ({ deviceId, revokedAt: 1 }) } as unknown as PairedDevicesPort)).toBeNull()
    expect(portCurrentDeviceId({ list: async () => ({ devices: [] }), revoke: async (deviceId: string) => ({ deviceId, revokedAt: 1 }), currentDeviceId: () => null } as unknown as PairedDevicesPort)).toBeNull()
    expect(portCurrentDeviceId({ list: async () => ({ devices: [] }), revoke: async (deviceId: string) => ({ deviceId, revokedAt: 1 }), currentDeviceId: () => 'not-a-device' } as unknown as PairedDevicesPort)).toBeNull()
    expect(portCurrentDeviceId({ list: async () => ({ devices: [] }), revoke: async (deviceId: string) => ({ deviceId, revokedAt: 1 }), currentDeviceId: () => { throw new Error('storage gone') } } as unknown as PairedDevicesPort)).toBeNull()
  })

  it('reads the id the port reports for this login', () => {
    const web = device('a1b2', 'Web 设备')
    const port = {
      list: async () => ({ devices: [web] }),
      revoke: async (deviceId: string) => ({ deviceId, revokedAt: 1_780_001_000_000 }),
      currentDeviceId: () => web.deviceId
    } as unknown as PairedDevicesPort
    expect(portCurrentDeviceId(port)).toBe(web.deviceId)
  })

  it('never marks a revoked login as 本机, even when the id matches', () => {
    const revoked = device('a1b2', 'Web 设备', { revokedAt: 1_780_001_000_000 })
    expect(deviceIsCurrent(revoked, revoked.deviceId)).toBe(false)
    const html = row(revoked, { current: deviceIsCurrent(revoked, revoked.deviceId) })
    expect(html).toContain('data-device-state="revoked"')
    expect(html).not.toContain('data-device-current')
    expect(html).not.toContain('本机')
    expect(html).toContain('已撤销')
  })
})
