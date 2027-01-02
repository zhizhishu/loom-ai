import { describe, expect, it } from 'vitest'
import { slashCommandsForDraft } from './slash-commands'

const all = { hasShell: true, canFind: true, canStop: true }
const ids = (draft: string, options: Parameters<typeof slashCommandsForDraft>[1] = all) =>
  slashCommandsForDraft(draft, options).map(command => command.id)

describe('slashCommandsForDraft', () => {
  const commands = ['new', 'work', 'find', 'stop', 'canvas', 'automations', 'settings', 'model', 'clear']

  it('keeps the menu order stable and gives every exact command a unique result', () => {
    expect(ids('/')).toEqual(commands)
    for (const name of commands) expect(ids(`/${name}`)).toEqual([name])
    for (const option of slashCommandsForDraft('/', all)) {
      expect(option.label).toBeTruthy()
      expect(option.en).toBeTruthy()
      expect(option.icon).toBeTruthy()
    }
  })

  it('describes the model command in both languages', () => {
    expect(slashCommandsForDraft('/model', all)[0]).toMatchObject({
      id: 'model', label: '/model', zh: '打开角色详情与模型切换', en: 'Open bot profile & model settings', icon: 'sparkle'
    })
  })

  it('filters by case-insensitive prefix, not substring', () => {
    expect(ids('/n')).toEqual(['new'])
    expect(ids('/st')).toEqual(['stop'])
    expect(ids('/ca')).toEqual(['canvas'])
    expect(ids('/C')).toEqual(['canvas', 'clear'])
    expect(ids('/s')).toEqual(['stop', 'settings'])
    expect(ids('/SET')).toEqual(['settings'])
    expect(ids('/m')).toEqual(['model'])
    expect(ids('/MODEL')).toEqual(['model'])
    expect(ids('/odel')).toEqual([])
    expect(ids('/ind')).toEqual([])
    expect(ids('/unknown')).toEqual([])
  })

  it('offers only usable commands as shell, thread and stop capabilities change', () => {
    expect(slashCommandsForDraft('/').map(option => option.id)).toEqual(['work', 'find', 'model', 'clear'])
    expect(ids('/', { canFind: false })).toEqual(['work', 'model', 'clear'])
    expect(ids('/', { canStop: true })).toEqual(['work', 'find', 'stop', 'model', 'clear'])
    expect(ids('/s', { hasShell: true })).toEqual(['settings'])
    expect(ids('/st', { hasShell: true })).toEqual([])
    expect(ids('/ca', {})).toEqual([])
    expect(ids('/f', { ...all, canFind: false })).toEqual([])
  })

  it.each(['', 'new', '／new', '//', '/ new', '/new ', ' /new', '/n\t', '/n\n', '/n\r\n', '/n\u3000',
    '文中 /new', '/new\n继续', '/new/title', '/etc/hosts', '/work.md', 'https://host/find', '/stop!'])('leaves %j as ordinary text', draft => {
    expect(ids(draft)).toEqual([])
  })
})
