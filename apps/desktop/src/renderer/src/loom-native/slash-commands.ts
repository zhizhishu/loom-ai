import type { IconName } from './icons'

const COMMANDS = [
  { id: 'new', icon: 'plus', label: '新建对话', en: 'New conversation' },
  { id: 'work', icon: 'board', label: '打开工作面板', en: 'Open work panel' },
  { id: 'find', icon: 'search', label: '在当前会话中查找消息', en: 'Find in conversation' },
  { id: 'stop', icon: 'stop', label: '停止当前运行', en: 'Stop current run' },
  { id: 'canvas', icon: 'canvas', label: '打开无限画布', en: 'Open canvas' },
  { id: 'automations', icon: 'clock', label: '打开定时任务', en: 'Open automations' },
  { id: 'settings', icon: 'settings', label: '打开设置中心', en: 'Open settings' },
  { id: 'model', label: '/model', zh: '打开角色详情与模型切换', en: 'Open bot profile & model settings', icon: 'sparkle' },
  { id: 'clear', icon: 'close', label: '清空当前输入草稿', en: 'Clear draft' }
] as const

export type SlashCommand = { id: typeof COMMANDS[number]['id']; icon: IconName; label: string; zh?: string; en: string }

type SlashCapabilities = { hasShell?: boolean; canFind?: boolean; canStop?: boolean }

/** Only a whole draft can be a command. Paths, slash-containing prose and arguments are plain messages. */
export function slashCommandsForDraft(draft: string, { hasShell = false, canFind = true, canStop = false }: SlashCapabilities = {}): SlashCommand[] {
  if (!/^\/[a-z]*$/i.test(draft)) return []
  const prefix = draft.slice(1).toLowerCase()
  return COMMANDS.filter(({ id }) => {
    if (!id.startsWith(prefix)) return false
    switch (id) {
      case 'work':
      case 'model':
      case 'clear': return true
      case 'find': return canFind
      case 'stop': return canStop
      default: return hasShell
    }
  })
}
