import type { NativeCatalog } from './host-services'
import { uiAttribute } from '../interface-language'

export function hookRiskWarning(): string {
  return uiAttribute('高风险：含钩子命令，仅建议在信任来源下手工审阅后使用。Hook 启用后会执行系统命令。')
}

export type NativeSource = {
  runtime: string; scope: string; kind: string; path: string
  status: 'read' | 'absent' | 'refused' | 'unreadable' | 'skipped' | 'truncated'
  items: number; reasonCode?: string; aliasSource?: string; declared?: boolean; truncated?: boolean
}
const REASONS: Record<string,string> = {
  native_link_refused:'链接指向不允许的目录，没有读取。',
  native_root_unreadable:'读不到这个能力目录。',
  native_config_unreadable:'配置文件读不到，或者超过了大小限制。',
  native_config_invalid:'配置文件格式不对，没有自动修改。',
  native_declared_root_refused:'暂不支持这个客户端使用的路径格式。',
  native_declared_root_unresolved:'找不到客户端指定的目录，请检查路径。',
  native_declared_root_outside_home:'声明的目录超出了允许读取的范围。',
  native_home_unverifiable:'无法确认目录位置，已停止读取。',
  native_source_already_visited:'这个目录已经读过，没有重复导入。',
  native_budget_limit:'文件较多，这次只显示部分结果。',
  discovery_home_required:'还没选择要读取的本机文件夹。请到设置里选择一个。',
  discovery_home_invalid:'请选择主机上已存在且不经过链接的绝对目录。',
  discovery_home_changed:'扫描目录已更改，请重新扫描。'
}
const STATES: Record<NativeSource['status'],string>={read:'已读取',absent:'没有配置',refused:'没有读取',unreadable:'读不到',skipped:'已读过',truncated:'部分结果'}
export function sourceStateLabel(source:NativeSource):string { return uiAttribute(STATES[source.status] ?? '暂不确定') }
export function sourceExplanation(source:NativeSource):string {
  if(source.reasonCode&&REASONS[source.reasonCode])return uiAttribute(REASONS[source.reasonCode])
  if(source.status==='absent')return uiAttribute('这个客户端没有这类配置。')
  if(source.status==='read')return uiAttribute('读取到 {0} 项', Math.max(0,source.items))
  return uiAttribute('这个位置暂时读不到。')
}
export function discoveryExplanation(code:string):string {return uiAttribute(REASONS[code]??'暂时读不到，请稍后再试。')}
export function discoveryFailure(cause: unknown): string {
  const code = typeof cause === 'object' && cause !== null && 'code' in cause ? String(cause.code) : ''
  if (Object.hasOwn(REASONS, code)) return discoveryExplanation(code)
  return uiAttribute('暂时读不到主机上的客户端配置，请重新扫描或设置目录。')
}
export function sourceTotals(catalog:NativeCatalog):{read:number;absent:number;needsAttention:number;partial:boolean} {
  const sources=catalog.sources??[]
  return {read:sources.filter(source=>source.status==='read').length,absent:sources.filter(source=>source.status==='absent').length,
    needsAttention:sources.filter(source=>source.status==='refused'||source.status==='unreadable').length,
    partial:catalog.truncated.limitHit||sources.some(source=>source.status==='truncated')}
}
