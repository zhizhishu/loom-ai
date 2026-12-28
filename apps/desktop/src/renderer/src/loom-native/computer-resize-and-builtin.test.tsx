// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BuiltinComputerPanel } from './BuiltinComputerPanel'
import { ComputerWorkspace } from './ComputerWorkspace'
import { ThreadClientProvider } from '../camp-client'
import { uiAttribute } from '../interface-language'
import type { BuiltinComputerPort, BuiltinComputerStatus, ComputerAgentPort, HostWorkbench } from './host-services'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT:boolean }).IS_REACT_ACT_ENVIRONMENT = true
const stopped: BuiltinComputerStatus = {
  available:true, running:false, state:'stopped', reason:null, display:':99', resolution:{width:1280,height:800},
  startedAt:null, lastActivityAt:null, idleTimeoutSeconds:900, canControl:true
}
const running = { ...stopped, running:true, state:'running' as const }
let root: Root|undefined, element: HTMLDivElement
function mount() { element = document.createElement('div'); document.body.append(element); root = createRoot(element); return root }
afterEach(()=>{ act(()=>root?.unmount()); element?.remove(); root = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals() })

function adapter() {
  const socket = { readyState:1, send:vi.fn(), close:vi.fn(), onmessage:null as ((e:{data:ArrayBuffer})=>void)|null }
  const port = { status:vi.fn(async()=>stopped), start:vi.fn(async()=>running), stop:vi.fn(async()=>stopped),
    connect:vi.fn(async()=>socket as unknown as WebSocket) } satisfies BuiltinComputerPort
  return { port, socket }
}

describe('built-in desktop and inspector',()=>{
  it('starts only from a click, stays read-only until explicit takeover, releases held keys on Escape and closes the stream before stopping',async()=>{
    const {port,socket} = adapter()
    const ctx = { createImageData:()=>({data:new Uint8ClampedArray(4)}), putImageData:vi.fn(), drawImage:vi.fn() }
    vi.spyOn(HTMLCanvasElement.prototype,'getContext').mockImplementation(()=>ctx as unknown as CanvasRenderingContext2D)
    vi.stubGlobal('WebSocket',class { static OPEN = 1 })
    const r = mount()
    await act(async()=>{ r.render(<BuiltinComputerPanel port={port} agent={null} theme="day"/>) })
    expect(port.start).not.toHaveBeenCalled(); expect(port.connect).not.toHaveBeenCalled()
    const button = (label:string) => [...element.querySelectorAll('button')].find(b=>b.textContent===uiAttribute(label))!
    await act(async()=>{ button('启动内置云电脑').click() })
    expect(port.start).toHaveBeenCalledTimes(1); expect(port.connect).toHaveBeenCalledTimes(1)
    await act(async()=>{
      const banner = [...new TextEncoder().encode('RFB 003.008\n')]
      socket.onmessage!({ data:Uint8Array.from([...banner,1,1,0,0,0,0, 0,1,0,1,...Array<number>(20).fill(0),
        0,0,0,1,0,0,0,0,0,1,0,1,0,0,0,0, 50,60,70,0]).buffer })
    })
    const el = element.querySelector('canvas')!
    const key = (k:string) => el.dispatchEvent(new KeyboardEvent('keydown',{key:k,code:k,bubbles:true}))
    const inputs = () => socket.send.mock.calls.map(c=>[...new Uint8Array(c[0] as ArrayBuffer)]).filter(bytes=>bytes[0]===4||bytes[0]===5)
    await act(async()=>{ key('x') }); expect(inputs()).toEqual([])
    await act(async()=>{ button('全屏查看').click() })
    expect(element.querySelector('.ln-rfb[data-expanded="true"] canvas')).toBe(el)
    const exit = button('退出全屏')
    await act(async()=>{ exit.focus(); exit.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true})) })
    expect(document.activeElement).toBe(element.querySelector('.ln-rfb .ln-computer-screen'))
    await act(async()=>{ button('1:1').click() })
    expect(el.style.width).toBe('1px')
    await act(async()=>{ element.querySelector<HTMLButtonElement>('[aria-label="放大"]')!.click() })
    expect(parseFloat(el.style.width)).toBeGreaterThan(1)
    await act(async()=>{ element.querySelector<HTMLButtonElement>('[aria-label="适应"]')!.click() })
    expect(el.style.width).toBe('')
    await act(async()=>{ button('退出全屏').click() })
    expect(element.querySelector('.ln-rfb[data-expanded="false"] canvas')).toBe(el)
    expect(inputs()).toEqual([])
    expect(port.connect).toHaveBeenCalledTimes(1)
    expect(port.stop).not.toHaveBeenCalled()
    expect(socket.close).not.toHaveBeenCalled()
    await act(async()=>{ button('接管操作').click(); key('a'); key('Escape'); key('b') })
    expect(inputs()).toEqual([[4,1,0,0,0,0,0,97],[4,0,0,0,0,0,0,97]])
    await act(async()=>{ button('关闭').click() })
    expect(port.stop).toHaveBeenCalledTimes(1); expect(socket.close).toHaveBeenCalledTimes(1)
    expect(element.querySelector('canvas')).toBeNull(); expect(button('启动内置云电脑')).toBeTruthy()
  })
  async function openDesktop() {
    const {port,socket} = adapter()
    const ctx = { createImageData:(w:number,h:number)=>({data:new Uint8ClampedArray(w*h*4)}), putImageData:vi.fn(), drawImage:vi.fn() }
    vi.spyOn(HTMLCanvasElement.prototype,'getContext').mockImplementation(()=>ctx as unknown as CanvasRenderingContext2D)
    vi.stubGlobal('WebSocket',class { static OPEN = 1 })
    const r = mount()
    await act(async()=>{ r.render(<BuiltinComputerPanel port={port} agent={null} theme="day"/>) })
    const button = (label:string) => [...element.querySelectorAll('button')].find(b=>b.textContent===uiAttribute(label))!
    await act(async()=>{ button('启动内置云电脑').click() })
    await act(async()=>{
      const banner = [...new TextEncoder().encode('RFB 003.008\n')]
      const init = [0,100,0,80,...Array<number>(20).fill(0)]
      const raw = [0,0,0,1, 0,0,0,0, 0,100,0,80, 0,0,0,0, ...Array<number>(100*80*4).fill(0)]
      socket.onmessage!({ data:Uint8Array.from([...banner,1,1,0,0,0,0,...init,...raw]).buffer })
    })
    return { button, socket }
  }
  it('keeps a drag on its original pointer until that pointer releases or loses capture',async()=>{
    const { button, socket } = await openDesktop()
    const canvas = element.querySelector('canvas')!
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 80))
    const send = (type: string, pointerId: number, x: number, buttons = type === 'pointerup' ? 0 : 1) => canvas.dispatchEvent(new PointerEvent(type, {
      pointerId, pointerType: pointerId === 7 ? 'pen' : 'touch', isPrimary: true,
      clientX: x, clientY: 12, button: 0, buttons
    }))
    const packets = () => socket.send.mock.calls.map(([data]) => [...new Uint8Array(data)]).filter(b => b[0] === 5)
    send('pointerdown', 7, 5)
    expect(packets()).toEqual([])
    await act(async()=>{ button('接管操作').click() })
    canvas.setPointerCapture = vi.fn().mockImplementationOnce(() => { throw new DOMException('Lost touch', 'NotFoundError') })
    send('pointerdown', 8, 3)
    send('pointerup', 8, 4)
    expect(packets()).toEqual([])
    send('pointerdown', 7, 5)
    send('pointerdown', 8, 8)
    send('pointercancel', 8, 8)
    send('lostpointercapture', 8, 8)
    send('pointermove', 7, 12)
    send('pointerup', 7, 17)
    expect(packets()).toEqual([[5,1,0,5,0,12],[5,1,0,12,0,12],[5,0,0,17,0,12]])
    send('pointerdown', 8, 21)
    send('lostpointercapture', 8, 21)
    send('pointercancel', 8, 21)
    expect(packets().slice(3)).toEqual([[5,1,0,21,0,12],[5,0,0,21,0,12]])
    send('pointerdown', 7, 24)
    send('pointermove', 7, 27, 0)
    send('pointerdown', 8, 29)
    send('pointerup', 8, 31)
    expect(packets().slice(5)).toEqual([[5,1,0,24,0,12],[5,0,0,27,0,12],[5,1,0,29,0,12],[5,0,0,31,0,12]])
  })
  it('keeps the reading position while zooming and does not pan or send input when taking over',async()=>{
    const { button, socket } = await openDesktop()
    const screen = element.querySelector<HTMLElement>('.ln-computer-screen')!
    Object.defineProperty(screen,'clientWidth',{ configurable:true, value:80 })
    Object.defineProperty(screen,'clientHeight',{ configurable:true, value:60 })
    let left = 0, top = 0
    Object.defineProperty(screen,'scrollLeft',{ configurable:true, get:()=>left, set:(value:number)=>{ left = value } })
    Object.defineProperty(screen,'scrollTop',{ configurable:true, get:()=>top, set:(value:number)=>{ top = value } })
    const canvas = element.querySelector('canvas')!
    const inputs = () => socket.send.mock.calls.map(c=>[...new Uint8Array(c[0] as ArrayBuffer)]).filter(bytes=>bytes[0]===4||bytes[0]===5)
    await act(async()=>{ button('全屏查看').click() })
    await act(async()=>{ button('1:1').click() })
    expect(canvas.style.width).toBe('100px'); expect(screen.scrollLeft).toBe(10); expect(screen.scrollTop).toBe(10)
    screen.scrollLeft = 20; screen.scrollTop = 10
    await act(async()=>{ element.querySelector<HTMLButtonElement>('[aria-label="放大"]')!.click() })
    expect(canvas.style.width).toBe('125px'); expect(screen.scrollLeft).toBe(35); expect(screen.scrollTop).toBe(20)
    await act(async()=>{ button('接管操作').click() })
    expect(inputs()).toEqual([])
    expect(canvas.style.width).toBe('125px'); expect(screen.scrollLeft).toBe(35); expect(screen.scrollTop).toBe(20)
  })
  it('disables the fullscreen zoom tools while no framebuffer is available',async()=>{
    const {port, socket} = adapter()
    port.status.mockResolvedValue(running)
    vi.spyOn(HTMLCanvasElement.prototype,'getContext').mockImplementation(()=>({}) as CanvasRenderingContext2D)
    const r = mount()
    await act(async()=>{ r.render(<BuiltinComputerPanel port={port} agent={null} theme="day"/>) })
    await act(async()=>{ element.querySelector<HTMLButtonElement>('[aria-label="全屏查看"]')!.click() })
    expect(element.querySelectorAll('.ln-rfb-zoom button:disabled')).toHaveLength(4)
    expect(socket.send).not.toHaveBeenCalled()
  })
  it('does not ask the builtin port for a Member session',async()=>{
    const {port} = adapter()
    const workbench = { capabilities:async()=>({canAccessLocalComputer:false}), builtinComputer:port } as unknown as HostWorkbench
    const r = mount()
    await act(async()=>{ r.render(<ComputerWorkspace workbench={workbench} agent={null} theme="day"/>) })
    expect(element.textContent).not.toContain(uiAttribute('内置云电脑（沙箱桌面）')); expect(port.status).not.toHaveBeenCalled()
  })
  it('offers the Owner a stopped sandbox when no usable local or paired desktop exists',async()=>{
    const {port} = adapter()
    const workbench = { capabilities:async()=>({canAccessLocalComputer:true}), builtinComputer:port } as unknown as HostWorkbench
    const r = mount()
    await act(async()=>{ r.render(<ComputerWorkspace workbench={workbench} agent={null} theme="day"/>) })
    expect(element.textContent).toContain(uiAttribute('启动内置云电脑')); expect(port.start).not.toHaveBeenCalled()
  })
  it('wires assistant computer grants directly onto the running builtin:desktop sandbox',async()=>{
    const {port} = adapter()
    port.status.mockResolvedValue(running)
    const agentPort: ComputerAgentPort = {
      list: vi.fn(async()=>({ grants: [], limits: { configured: true, reason: null, maxGrants: 64, maxGrantSeconds: 300, runtimes: ['codex-cli', 'deepseek-harness', 'pi'], piEnabled: true } })),
      grant: vi.fn(async(input)=>({ grantId: 'g-1', assistantId: input.assistantId, deviceId: input.deviceId, scope: input.scope, nodeId: null, serverId: 'srv-1', state: 'active' as const, expiresAt: Date.now()+300_000, validForSeconds: 300 })),
      revoke: vi.fn(async(grantId)=>({ revoked: true, grantId })),
      modeStatus: vi.fn(async(assistantId)=>({ assistantId, mode: 'ask' as const })),
      setMode: vi.fn(async(assistantId, mode)=>({ assistantId, mode })),
      approvalsList: vi.fn(async()=>({ items: [] })),
      decideApproval: vi.fn(async(approvalId, decision)=>({ approvalId, status: decision === 'approve' ? 'approved' as const : 'denied' as const }))
    }
    const client = {
      request: vi.fn(async(op:string)=>op === 'mcp.config.get' ? { configDigest: 'dig-1', servers: [] } : {})
    }
    const agent = { agentId: 'pi-lead', displayName: 'Pi 主助手', runtimeConfiguration: { adapterKind: 'pi' } }
    const ctx = { createImageData:()=>({data:new Uint8ClampedArray(4)}), putImageData:vi.fn(), drawImage:vi.fn() }
    vi.spyOn(HTMLCanvasElement.prototype,'getContext').mockImplementation(()=>ctx as unknown as CanvasRenderingContext2D)
    vi.stubGlobal('WebSocket',class { static OPEN = 1 })
    const r = mount()
    await act(async()=>{
      r.render(<ThreadClientProvider client={client as never}><BuiltinComputerPanel port={port} agentPort={agentPort} client={client as never} agent={agent as never} theme="day"/></ThreadClientProvider>)
    })
    const grantBtn = [...element.querySelectorAll('button')].find(b=>b.textContent===uiAttribute('授权电脑操作'))!
    expect(element.querySelector('.ln-computer-mode')).toBeNull()
    expect(agentPort.modeStatus).not.toHaveBeenCalled()
    expect(grantBtn).toBeTruthy()
    expect(grantBtn.disabled).toBe(false)
    await act(async()=>{ grantBtn.click() })
    const confirmBtn = [...document.querySelectorAll('button')].find(b=>b.textContent===uiAttribute('允许本次'))!
    await act(async()=>{ confirmBtn.click() })
    expect(agentPort.grant).toHaveBeenCalledWith(expect.objectContaining({
      assistantId: 'pi-lead',
      deviceId: 'builtin:desktop',
      scope: 'control',
      expectedConfigDigest: 'dig-1'
    }))
  })
  it('constrains all seven box widths and preserves contained aspect ratio in the dock',()=>{
    const css = readFileSync(resolve(process.cwd(),'apps/desktop/src/renderer/src/loom-native/product.css'),'utf8')
    const native = readFileSync(resolve(process.cwd(),'apps/desktop/src/renderer/src/loom-native/native.css'),'utf8')
    for (const name of ['workspace','panel','screen','placeholder','target','actions','agent-access'])
      expect(css).toMatch(new RegExp('\\.ln-computer-'+name+'(?:,|\\{)[^{}]*\\{?min-width:0;max-width:100%;width:100%;box-sizing:border-box'))
    expect(css).toContain('aspect-ratio:16 / 10;min-height:160px')
    expect(css).toMatch(/\.ln-computer-screen canvas\{[^}]+object-fit:contain/)
    expect(native).toMatch(/\.ln-inspector\{[^}]*overflow:hidden/)
    expect(native).toMatch(/\.ln-inspector-scroll\{[^}]*min-width:0;[^}]*overflow-x:hidden;overflow-y:auto/)
  })
})
