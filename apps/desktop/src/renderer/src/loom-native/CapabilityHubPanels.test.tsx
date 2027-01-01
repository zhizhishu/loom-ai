// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ThreadClient } from '../camp-client'
import { CapabilityHubPanel } from './CapabilityHubPanels'
import { deleteHubRow, readHubDraft, saveHubDraft, type GlobalSnippet, type HubRow } from './capability-service'

let host: HTMLDivElement
let root: Root
const request = vi.fn()
const client = { request } as unknown as ThreadClient
const changed = vi.fn()
const rule: GlobalSnippet = { id: 'r1', kind: 'rule', name: 'Evidence', note: 'Look again', body: 'Verify originals',
  scope: 'cloud', source: '规则目录', assignedCount: 2, editable: true, toolNames: ['review'] }
const button = (label: string, parent: ParentNode = document) =>
  Array.from(parent.querySelectorAll<HTMLButtonElement>('button')).find(el => el.textContent === label)!
const click = async (el: HTMLElement) => { await act(async () => el.click()) }
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  request.mockReset(); changed.mockClear()
})
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals() })

it('opens the requested library editor once from the settings toolbar without saving', async () => {
  request.mockResolvedValue([])
  const handled = vi.fn()
  const render = (createRequest: { handled(): void } | null) => act(async () => root.render(
    <CapabilityHubPanel client={client} kind="rule" theme="day" onChanged={changed} createRequest={createRequest}/>))
  await render(null)
  expect(button('新建规则', host)).toBeUndefined()
  await render({ handled })
  await render(null)
  expect(handled).toHaveBeenCalledOnce()
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('新建规则')
  expect(document.querySelector('form textarea')).not.toBeNull()
  expect(request).toHaveBeenCalledTimes(1)
  expect(changed).not.toHaveBeenCalled()
})

it('opens the real rule body, preserves claims on edit, confirms before delete and refreshes', async () => {
  let rows = [rule]
  request.mockImplementation(async (method: string) => {
    if (method.endsWith('listGlobal')) return rows
    if (method.endsWith('putItem')) return { id: rule.id }
    if (method.endsWith('deleteItem')) { rows = []; return { id: rule.id, kind: 'rule' } }
    throw Error(method)
  })
  await act(async () => root.render(<CapabilityHubPanel client={client} kind="rule" theme="night" onChanged={changed}/>))
  expect(host.textContent).toContain('已分配给 2 位助手')
  await click(button('编辑'))
  expect(document.querySelector('textarea')?.value).toBe(rule.body)
  await act(async () => { document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
  expect(request).toHaveBeenCalledWith('members.capabilityCatalog.putItem', {
    kind: 'rule', itemId: 'r1', name: rule.name, note: rule.note, body: rule.body, scope: 'cloud', toolNames: ['review']
  })
  await click(button('删除', host))
  const confirm = document.querySelector('[role="alertdialog"]')!
  expect(confirm.closest('.ln-portal')?.getAttribute('data-theme')).toBe('night')
  expect(request).not.toHaveBeenCalledWith('members.capabilityCatalog.deleteItem', expect.anything())
  await click(button('删除', confirm))
  expect(request).toHaveBeenCalledWith('members.capabilityCatalog.deleteItem', { kind: 'rule', itemId: 'r1' })
  expect(host.textContent).toContain('还没有规则')
  expect(changed).toHaveBeenCalledTimes(2)
})

it('creates a hook unassigned, never sends a selection or approval, and surfaces failure', async () => {
  const draft = { name: 'Review', description: 'Before save', body: '{"rules":[]}' }
  request.mockResolvedValueOnce({ id: 'hook1' })
  await saveHubDraft(client, 'hook', draft)
  expect(request.mock.calls).toEqual([['members.capabilityCatalog.putItem', {
    kind: 'hook', name: 'Review', note: 'Before save', body: draft.body, scope: 'cloud', toolNames: []
  }]])
  request.mockRejectedValueOnce(Error('denied'))
  await expect(saveHubDraft(client, 'skill', draft)).rejects.toThrow('denied')
  expect(request).toHaveBeenLastCalledWith('skills.create', draft)
})

it('reads only the current skill revision, sends the edit version, and blocks a read-only row', async () => {
  const row = { id: 's1', name: 'My skill', kind: 'skill', description: 'Desc', editable: true,
    skill: { version: 7, currentRevision: { id: 'rev2' } } } as HubRow
  request.mockResolvedValueOnce({ status: 'text', content: '---\nname: my-skill\ndescription: Desc\n---\n\n## Body\n' })
  const draft = await readHubDraft(client, row)
  expect(draft.body).toBe('## Body')
  expect(request).toHaveBeenCalledWith('skills.content.read', { source: 'installed', skillId: 's1', revisionId: 'rev2', path: 'SKILL.md' })
  await saveHubDraft(client, 'skill', draft, row)
  expect(request).toHaveBeenLastCalledWith('skills.updateContent', { ...draft, skillId: 's1', expectedVersion: 7 })
  await expect(deleteHubRow(client, { ...row, editable: false })).rejects.toThrow('Read-only')
  expect(request).toHaveBeenCalledTimes(2)
  request.mockResolvedValueOnce({ status: 'accepted', code: 'skill_delete_requested' })
  await deleteHubRow(client, row)
  expect(request).toHaveBeenLastCalledWith('skills.delete', { commandId: expect.any(String), command: { skillId: 's1', expectedVersion: 7 } })
})
