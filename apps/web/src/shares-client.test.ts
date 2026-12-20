// 分享瘦客户端层的合同测试（线 S·S2）。只测纯函数：行/创建响应的收敛解析、时间格式、
// 状态判定、来源键、按端口隔离的链接记忆、公开页读取。运行器：`pnpm vitest run apps/web/src/shares-client.test.ts`
// （本机按工单只跑 node --test / pnpm typecheck，未运行；由 S3/队长在 Colab 或本机跑）。
import { describe, expect, it } from 'vitest'
import {
  absoluteShareUrl, forgetShareCreation, formatShareTime, readPublicShare, readShareCreation,
  readShareRow, readShareRows, rememberedShareCreation, rememberShareCreation, shareSourceMode,
  shareStatus, shareTimestampMs, stableSourceKey,
  type ShareRow, type SharesApi,
} from './shares-client'

const row = (over: Partial<ShareRow> = {}): ShareRow => ({
  id: 's1', kind: 'copy', title: '报告.md',
  createdAt: '2026-12-03T10:00:00Z', expiresAt: null, revokedAt: null, ...over,
})

describe('readShareRow / readShareRows', () => {
  it('保留合同行；缺 id/kind/createdAt 的行整行丢弃，不猜形状', () => {
    expect(readShareRow({ id: 'a', kind: 'page', title: '', createdAt: '2026-12-03T00:00:00Z' })).toEqual({
      id: 'a', kind: 'page', title: '', createdAt: '2026-12-03T00:00:00Z', expiresAt: null, revokedAt: null,
    })
    expect(readShareRow({ id: 'a', kind: 'copy' })).toBeNull()
    expect(readShareRow({ id: 'a', createdAt: '2026-12-03T00:00:00Z' })).toBeNull()
    expect(readShareRow({ kind: 'copy', createdAt: '2026-12-03T00:00:00Z' })).toBeNull()
    expect(readShareRows([{ id: 'a', kind: 'artifact', createdAt: 'x' }, 42, null])).toHaveLength(1)
    expect(readShareRows(null)).toEqual([])
  })

  it('时间只收字符串；数字时间戳与别名一律拒绝', () => {
    expect(readShareRow(row({ createdAt: 1760000000 as unknown as string }))).toBeNull()
    expect(readShareRow(row({ expiresAt: 1760000000 as unknown as string }))).not.toBeNull()
    expect(readShareRow(row({ expiresAt: 1760000000 as unknown as string }))!.expiresAt).toBeNull()
  })
})

describe('readShareCreation', () => {
  it('url 必须以 /s/ 开头；否则用合同里的可选 token 拼 /s/<token>', () => {
    expect(readShareCreation({ share: row(), url: '/s/lo_abc' })).toEqual({ share: row(), url: '/s/lo_abc' })
    expect(readShareCreation({ share: row(), token: 'lo_abc' })).toEqual({ share: row(), url: '/s/lo_abc' })
    expect(readShareCreation({ share: row(), url: 'https://evil.example/s/x' })).toBeNull()
    expect(readShareCreation({ url: '/s/lo_abc' })).toBeNull()
  })
})

describe('shareStatus / shareTimestampMs / formatShareTime', () => {
  it('撤销优先于过期；过期以毫秒比较；未知时间不显示', () => {
    const now = Date.parse('2026-12-03T12:00:00Z')
    expect(shareStatus(row({ revokedAt: '2026-12-01T00:00:00Z', expiresAt: '2026-12-10T00:00:00Z' }), now)).toBe('revoked')
    expect(shareStatus(row({ expiresAt: '2026-12-03T11:00:00Z' }), now)).toBe('expired')
    expect(shareStatus(row({ expiresAt: '2026-12-03T13:00:00Z' }), now)).toBe('active')
    expect(shareStatus(row(), now)).toBe('active')
    expect(shareTimestampMs('not-a-date')).toBeNull()
    expect(shareTimestampMs(null)).toBeNull()
    expect(shareTimestampMs('2026-12-03T12:00:00Z')).toBe(now)
    expect(formatShareTime('2026-12-03T12:00:00Z')).not.toBe('')
  })

  it('a6_f37_1 撤销优先于过期；过期以毫秒比较；未知时间不显示', () => {
    const now = Date.parse('2028-12-03T12:00:00Z')
    expect(shareStatus(row({ revokedAt: '2028-12-01T00:00:00Z', expiresAt: '2028-12-10T00:00:00Z' }), now)).toBe('revoked')
    expect(shareStatus(row({ expiresAt: '2028-12-03T11:00:00Z' }), now)).toBe('expired')
    expect(shareStatus(row({ expiresAt: '2028-12-03T13:00:00Z' }), now)).toBe('active')
    expect(shareStatus(row(), now)).toBe('active')
    expect(shareTimestampMs('not-a-date')).toBeNull()
    expect(shareTimestampMs(null)).toBeNull()
    expect(shareTimestampMs('2028-12-03T12:00:00Z')).toBe(now)
    expect(formatShareTime('2028-12-03T12:00:00Z')).not.toBe('')
  })

  it('a6_f37_0 撤销优先于过期；过期以毫秒比较；未知时间不显示', () => {
    const now = Date.parse('2024-12-03T12:00:00Z')
    expect(shareStatus(row({ revokedAt: '2024-12-01T00:00:00Z', expiresAt: '2024-12-10T00:00:00Z' }), now)).toBe('revoked')
    expect(shareStatus(row({ expiresAt: '2024-12-03T11:00:00Z' }), now)).toBe('expired')
    expect(shareStatus(row({ expiresAt: '2024-12-03T13:00:00Z' }), now)).toBe('active')
    expect(shareStatus(row(), now)).toBe('active')
    expect(shareTimestampMs('not-a-date')).toBeNull()
    expect(shareTimestampMs(null)).toBeNull()
    expect(shareTimestampMs('2024-12-03T12:00:00Z')).toBe(now)
    expect(formatShareTime('2024-12-03T12:00:00Z')).not.toBe('')
  })

  it('a6_f37_2 撤销优先于过期；过期以毫秒比较；未知时间不显示', () => {
    const now = Date.parse('2031-12-03T12:00:00Z')
    expect(shareStatus(row({ revokedAt: '2031-12-01T00:00:00Z', expiresAt: '2031-12-10T00:00:00Z' }), now)).toBe('revoked')
    expect(shareStatus(row({ expiresAt: '2031-12-03T11:00:00Z' }), now)).toBe('expired')
    expect(shareStatus(row({ expiresAt: '2031-12-03T13:00:00Z' }), now)).toBe('active')
    expect(shareStatus(row(), now)).toBe('active')
    expect(shareTimestampMs('not-a-date')).toBeNull()
    expect(shareTimestampMs(null)).toBeNull()
    expect(shareTimestampMs('2031-12-03T12:00:00Z')).toBe(now)
    expect(formatShareTime('2031-12-03T12:00:00Z')).not.toBe('')
  })
})

describe('stableSourceKey / shareSourceMode', () => {
  it('来源键键序无关；成果走最新版，其余走副本', () => {
    expect(stableSourceKey({ a: 1, b: { c: 2, d: 1 } })).toBe(stableSourceKey({ b: { d: 1, c: 2 }, a: 1 }))
    expect(stableSourceKey({ kind: 'artifact', missionId: 'm', artifactId: 'a1' }))
      .toBe(stableSourceKey({ artifactId: 'a1', kind: 'artifact', missionId: 'm' }))
    expect(shareSourceMode({ kind: 'artifact', missionId: 'm', artifactId: 'a1' })).toBe('artifact')
    expect(shareSourceMode({ kind: 'camp_workspace', threadId: 't', rawReference: 'notes/' })).toBe('copy')
  })
})

describe('按端口隔离的链接记忆', () => {
  const source = { kind: 'artifact' as const, missionId: 'm', artifactId: 'a1' }
  const creation = { share: row(), url: '/s/lo_abc' }
  it('同一端口内可复用；不同端口（换登录）互不可见；forget 只清当前端口', () => {
    const apiA = { list: async () => [] } as unknown as SharesApi
    const apiB = { list: async () => [] } as unknown as SharesApi
    rememberShareCreation(apiA, source, creation)
    expect(rememberedShareCreation(apiA, source)).toEqual(creation)
    expect(rememberedShareCreation(apiB, source)).toBeNull()
    forgetShareCreation(apiA, source)
    expect(rememberedShareCreation(apiA, source)).toBeNull()
  })
})

describe('absoluteShareUrl', () => {
  it('origin 尾斜杠归一，路径原样拼接', () => {
    expect(absoluteShareUrl('/s/lo_abc', 'https://cloud.example/')).toBe('https://cloud.example/s/lo_abc')
    expect(absoluteShareUrl('/s/lo_abc', 'https://cloud.example')).toBe('https://cloud.example/s/lo_abc')
  })
})

describe('readPublicShare', () => {
  it('按 s2-contract 收敛字段；href 只接受站内绝对路径；目录行可无 href', () => {
    const body = {
      title: '周报目录', kind: 'copy',
      markdown: null, framePath: null,
      entries: [
        { name: 'notes/周报.md', size: 128, directory: false, href: '/api/v1/shares/public/lo_t/files/0' },
        { name: 'notes/', size: null, directory: true, href: null },
        { name: '坏行', href: 'javascript:alert(1)' },
        { name: '' },
      ],
    }
    const content = readPublicShare(body)!
    expect(content.title).toBe('周报目录')
    expect(content.kind).toBe('copy')
    expect(content.framePath).toBeNull()
    // 名字有效但 href 非法（非站内路径）的行保留，只是 href 收窄成 null（不渲染链接）。
    expect(content.entries).toEqual([
      { name: 'notes/周报.md', size: 128, directory: false, href: '/api/v1/shares/public/lo_t/files/0' },
      { name: 'notes/', size: null, directory: true, href: null },
      { name: '坏行', size: null, directory: false, href: null },
    ])
  })
  it('网页分享给 framePath；非对象返回 null', () => {
    const page = readPublicShare({ title: '主页', kind: 'page', framePath: '/s/lo_t/frame', markdown: null, entries: [] })!
    expect(page.framePath).toBe('/s/lo_t/frame')
    expect(readPublicShare(null)).toBeNull()
    expect(readPublicShare('x')).toBeNull()
  })
})
