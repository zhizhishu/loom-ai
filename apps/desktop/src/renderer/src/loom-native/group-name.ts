import { uiAttribute } from '../interface-language'
import { ROOM_NAME_MAX_LENGTH } from './room-service'

/** 自动群名只用前三个名字，多出来的人数折成「等 N 位」。 */
const AUTO_NAME_LIMIT = 3

/**
 * 群名留空时按已选助手的显示名自动拼一个：最多三个名字，再多人只报总数，
 * 最后按 Core 的 80 字上限截断，提交前不会因为空名被拦下。
 */
export function composeGroupName(displayNames: readonly string[]): string {
  const names = displayNames.map(name => name.trim()).filter(name => name !== '')
  if (names.length === 0) return ''
  const head = names.slice(0, AUTO_NAME_LIMIT).join('、')
  const composed = names.length > AUTO_NAME_LIMIT ? head + uiAttribute('等{0}位', names.length) : head
  return Array.from(composed).slice(0, ROOM_NAME_MAX_LENGTH).join('')
}
