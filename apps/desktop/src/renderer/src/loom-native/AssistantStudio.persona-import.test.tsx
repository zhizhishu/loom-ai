// @vitest-environment happy-dom
import { webcrypto } from 'node:crypto'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentProfile } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { changeInterfaceLanguage } from '../interface-language'
import { languageTestApi } from '../interface-language-test-api'
import { AssistantStudio } from './AssistantStudio'
import { importPersonaMarkdownFile } from './persona-markdown'

vi.mock('../MemberAvatar', () => ({ MemberAvatar: () => null }))
// Keep the dialog's visibility and name without depending on Radix portal/focus timing.
vi.mock('./Controls', async original => ({
  ...await original<typeof import('./Controls')>(),
  SurfaceDialog: ({ open, title, children }: { open: boolean; title: string; children: ReactNode }) =>
    open ? <section role="dialog" aria-label={title}>{children}</section> : null
}))
// Observe the real read/parse/hash promise so even out-of-order reads can be awaited without sleeps.
vi.mock('./persona-markdown', async original => {
  const actual = await original<typeof import('./persona-markdown')>()
  return { ...actual, importPersonaMarkdownFile: vi.fn(actual.importPersonaMarkdownFile) }
})

let root: Root
let host: HTMLElement
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('crypto', webcrypto)
  vi.mocked(importPersonaMarkdownFile).mockClear()
  await changeInterfaceLanguage(languageTestApi, 'en')
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  act(() => root.unmount())
  host.remove()
  await changeInterfaceLanguage(languageTestApi, 'zh-CN')
  vi.unstubAllGlobals()
})

function assistant(agentId: string, persona: string): AgentProfile {
  return {
    agentId, displayName: agentId, avatarRef: null, accent: null, teamRole: '',
    professionalResponsibilities: '', personalityTraits: [], workingPrinciples: '', growthTopic: '',
    defaultCapabilities: [], presence: 'present', runtimeReadiness: { status: 'ready', blockers: [] },
    memberOrder: 0, version: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01', removedAt: null,
    runtimeConfiguration: {
      adapterKind: 'pi', model: { mode: 'runtime_default' },
      permissions: { adapterKind: 'pi', schemaVersion: 1, values: { loom_file_access: 'workspace_read_write' } },
      piPurge: { mode: 'off', persona }
    }
  }
}

async function openStudio(persona: string) {
  const agents = [assistant('first', persona), assistant('second', '')]
  const request = vi.fn(async (method: string, _params?: unknown) => {
    if (method === 'runtime.installations.list') return [{
      adapterKind: 'pi', installationClass: 'managed_default', authScope: 'default', enabled: true,
      pathState: 'valid', memberRuntimeDefaults: agents[0].runtimeConfiguration
    }]
    if (method === 'members.runtime.set') return { status: 'applied', payload: { version: 2 } }
    throw new Error('Unexpected RPC: ' + method)
  })
  const environment = { client: { request } } as unknown as BusinessEnvironment
  const select = async (id: string) => {
    await act(async () => root.render(<AssistantStudio open agents={agents} initialAgentId={id}
      environment={environment} onClose={() => {}} onRefresh={async () => {}}/>))
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="assistant-tab-persona"]')!.click())
  }
  await select('first')
  request.mockClear() // From here on, even a single RPC during import is unexpected.
  return { select, request }
}

const preview = () => host.querySelector<HTMLElement>('[role="dialog"][aria-label="Preview persona import"]')
const editor = () => host.querySelector<HTMLTextAreaElement>('[data-testid="pi-purge-persona"]')!
function button(label: string) {
  const found = Array.from(host.querySelectorAll('button')).find(item => item.textContent === label)
  if (!found) throw new Error('Missing button: ' + label)
  return found
}
function typeDraft(text: string) {
  const field = editor()
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, text)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
function pick(file: File) {
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!
  act(() => {
    Object.defineProperty(input, 'files', { configurable: true, value: [file] })
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(importPersonaMarkdownFile).toHaveBeenLastCalledWith(file)
  return vi.mocked(importPersonaMarkdownFile).mock.results.at(-1)!.value
}
async function importText(markdown: string, name = 'reviewer.md') {
  const read = pick(new File([markdown], name))
  await act(async () => { await read })
}
function startSlowImport() {
  const file = new File(['Slow import'], 'slow.md')
  const bytes = file.arrayBuffer()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  vi.spyOn(file, 'arrayBuffer').mockImplementation(async () => { await gate; return bytes })
  const read = pick(file)
  return () => act(async () => { release(); await read })
}

describe('Assistant Studio persona Markdown import', () => {
  it('previews the CRLF body against unsaved edits, and Cancel keeps that draft', async () => {
    const { request } = await openStudio('keep\nsaved')
    typeDraft('keep\nunsaved')
    await importText('---\r\nname: reviewer\r\n---\r\nkeep\r\nimported\r\n')
    expect(preview()?.textContent).toContain('reviewer.md')
    expect(preview()?.querySelector('pre')?.textContent).toBe('Starting at line 2 · Lines removed: 1 · Lines added: 1\n- unsaved\n+ imported')
    expect(editor().value).toBe('keep\nunsaved')
    act(() => button('Cancel').click())
    expect(preview()).toBeNull()
    expect(editor().value).toBe('keep\nunsaved')
    expect(button('Save personality').disabled).toBe(false)
    expect(host.textContent).not.toContain('reviewer.md')
    expect(request).not.toHaveBeenCalled()
  })

  it('shows a no-change summary for an identical body and saves its new source only on explicit Save', async () => {
    const { request } = await openStudio('one\ntwo')
    await importText('---\r\nversion: 2\r\n---\r\none\r\ntwo\r\n')
    expect(preview()?.querySelector('pre')?.textContent).toBe('No changes to the persona text.')
    expect(button('Save personality').disabled).toBe(true)
    act(() => button('Apply to draft').click())
    expect(preview()).toBeNull()
    expect(editor().value).toBe('one\ntwo')
    expect(button('Save personality').disabled).toBe(false)
    expect(request).not.toHaveBeenCalled()

    await act(async () => button('Save personality').click())
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith('members.runtime.set', expect.objectContaining({
      command: expect.objectContaining({ agentId: 'first', piPurge: {
        mode: 'append', persona: 'one\ntwo', source: expect.objectContaining({ fileName: 'reviewer.md', version: '2' })
      } })
    }))
  })

  it('truncates only the displayed hunk and applies the entire file locally', async () => {
    const { request } = await openStudio('old')
    const body = Array.from({ length: 243 }, (_, i) => 'item ' + (i + 1)).join('\n')
    await importText(body)
    expect(preview()?.textContent).toContain('Lines added: 243')
    expect(preview()?.textContent).toContain('+ item 240\n+ … (omitted lines: 3)')
    expect(preview()?.textContent).not.toContain('item 241')
    expect(preview()?.textContent).toContain('Preview shortened')
    act(() => button('Apply to draft').click())
    expect(editor().value).toBe(body)
    expect(request).not.toHaveBeenCalled()
  })

  it('drops a pending preview and ignores a late file read when switching assistants', async () => {
    const { select, request } = await openStudio('First assistant')
    await importText('New text')
    expect(preview()).not.toBeNull()
    await select('second')
    expect(preview()).toBeNull()
    expect(editor().value).toBe('')
    const finish = startSlowImport()
    await select('first')
    await finish()
    expect(preview()).toBeNull()
    expect(editor().value).toBe('First assistant')
    expect(request).not.toHaveBeenCalled()
  })

  it('drops the previous preview on file pick and ignores a superseded read', async () => {
    const { request } = await openStudio('original')
    await importText('first file')
    const finish = startSlowImport()
    expect(preview()).toBeNull()
    await importText('last file', 'last.md')
    await finish()
    expect(preview()?.textContent).toContain('last.md')
    expect(preview()?.textContent).not.toContain('slow.md')
    act(() => button('Apply to draft').click())
    expect(editor().value).toBe('last file')
    expect(request).not.toHaveBeenCalled()
  })

  it.each([
    { saved: '', draft: 'Just typed', removed: 1 },
    { saved: 'Just deleted', draft: '', removed: 0 }
  ])('protects an edit from "$saved" to "$draft" made during the read', async ({ saved, draft, removed }) => {
    const { request } = await openStudio(saved)
    const finish = startSlowImport()
    typeDraft(draft)
    await finish()
    expect(preview()?.textContent).toContain(`Lines removed: ${removed} · Lines added: 1`)
    act(() => button('Cancel').click())
    expect(editor().value).toBe(draft)
    expect(request).not.toHaveBeenCalled()
  })

  it('imports directly into a clean empty draft without saving it', async () => {
    const { request } = await openStudio('')
    await importText('First instructions')
    expect(preview()).toBeNull()
    expect(editor().value).toBe('First instructions')
    expect(button('Save personality').disabled).toBe(false)
    expect(request).not.toHaveBeenCalled()
  })
})
