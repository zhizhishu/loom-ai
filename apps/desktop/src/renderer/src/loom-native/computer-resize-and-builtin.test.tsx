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
import type { BuiltinComputerPort, BuiltinComputerStatus, ComputerAgentPort, ComputerPort, HostWorkbench } from './host-services'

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
  const port = { status:vi.fn(async()=>stopped), start:vi.fn(async():Promise<BuiltinComputerStatus>=>running), stop:vi.fn(async()=>stopped),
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

describe('cloud-only desktop mode',()=>{
  const onlineNode = { nodeId:'node-a', displayName:'办公室电脑', status:'online', computerProtocolVersions:[1], os:'linux' }
  const settle = async()=>{ for(let step=0;step<8;step++) await Promise.resolve() }
  const hostButton = (label:string) => [...element.querySelectorAll<HTMLButtonElement>('button')].find(b=>b.textContent===uiAttribute(label))
  const docButton = (label:string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(b=>b.textContent===uiAttribute(label))
  const trigger = () => element.querySelector<HTMLButtonElement>('[data-testid="computer-target"]')!
  const openTarget = async()=>{ await act(async()=>{ trigger().dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true})) }) }
  const radioLabels = () => [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].map(el=>el.textContent??'')
  const chooseTarget = async(label:string)=>{ const item=[...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(el=>el.textContent?.includes(label)); if(!item) throw new Error('missing target '+label); await act(async()=>{ item.click() }) }
  const dialogText = () => document.querySelector('[data-slot="dialog"]')?.textContent??''
  const renderWorkspace = async(workbench: HostWorkbench) => {
    const r = mount()
    await act(async()=>{ r.render(<ComputerWorkspace workbench={workbench} agent={null} theme="day"/>) })
    await act(async()=>{ await settle() })
    return r
  }
  function nodePort() {
    const bounds = { x:0, y:0, width:800, height:600 }
    const status = { configured:true, ready:true, reason:null, device:{ deviceId:'screen-node', platform:'linux', bounds }, view:null, control:null, serverTime:Date.now(), limits:{ maxTextCodepoints:2048, minFrameIntervalMs:200, controlTotalSeconds:300, inputIdleSeconds:60 } }
    const view = { viewId:'v1', deviceId:'screen-node', platform:'linux', bounds, expiresAt:Date.now()+60_000, serverTime:Date.now() }
    return { status:vi.fn(async()=>status), startView:vi.fn(async()=>view), frame:vi.fn(()=>new Promise(()=>{})), acquire:vi.fn(), heartbeat:vi.fn(), release:vi.fn(), stop:vi.fn(async()=>({stopped:true})), input:vi.fn(),
      agents:{ list:vi.fn(async()=>({grants:[],limits:{configured:true,runtimes:['pi'],piEnabled:true,maxGrantSeconds:300}})), approvalsList:vi.fn(async()=>({items:[]})) } } as unknown as ComputerPort
  }

  it('does not offer the cloud-only choice or auto-start when the cloud desktop is unavailable',async()=>{
    const { port } = adapter()
    port.status.mockResolvedValue({ ...stopped, available:false, state:'unavailable' })
    const member = { capabilities:async()=>({canAccessLocalComputer:false}), builtinComputer:port } as unknown as HostWorkbench
    const first = mount()
    await act(async()=>{ first.render(<ComputerWorkspace workbench={member} agent={null} theme="day"/>) })
    await act(async()=>{ await settle() })
    expect(port.status).not.toHaveBeenCalled()
    await act(async()=>{ first.unmount() }); element.remove(); root = undefined
    const owner = { capabilities:async()=>({canAccessLocalComputer:true}), builtinComputer:port } as unknown as HostWorkbench
    await renderWorkspace(owner)
    expect(port.status).toHaveBeenCalled()
    await openTarget()
    expect(radioLabels().join(' ')).not.toContain(uiAttribute('仅使用隔离云桌面'))
    expect(element.textContent).not.toContain(uiAttribute('启动内置云电脑'))
    expect(port.start).not.toHaveBeenCalled(); expect(port.stop).not.toHaveBeenCalled(); expect(port.connect).not.toHaveBeenCalled()
  })

  it('enters cloud-only mode only by explicit choice and confirmation, warns of boundaries, and leaves on demand',async()=>{
    const cloud = adapter()
    const remote = nodePort()
    const workbench = { capabilities:async()=>({canAccessLocalComputer:true}), builtinComputer:cloud.port, computerNodes:async()=>[onlineNode], remoteComputer:()=>remote } as unknown as HostWorkbench
    await renderWorkspace(workbench)
    expect(trigger().textContent).toContain('办公室电脑')
    const reads = vi.mocked(cloud.port.status).mock.calls.length
    expect(reads).toBeGreaterThan(0)
    expect(cloud.port.start).not.toHaveBeenCalled(); expect(cloud.port.stop).not.toHaveBeenCalled(); expect(cloud.port.connect).not.toHaveBeenCalled()
    await openTarget()
    expect(radioLabels().join(' ')).toContain(uiAttribute('仅使用隔离云桌面'))
    await chooseTarget(uiAttribute('仅使用隔离云桌面'))
    expect(dialogText()).toContain(uiAttribute('仅影响这个页面的显示目标'))
    expect(dialogText()).toContain(uiAttribute('不会授予后台操作权限'))
    expect(dialogText()).toContain(uiAttribute('本机旧助手授权可能仍单独生效'))
    expect(dialogText()).not.toContain(uiAttribute('当前有正在进行的电脑操作'))
    await act(async()=>{ docButton('取消')!.click() })
    expect(document.querySelector('[data-slot="dialog"]')).toBeNull()
    expect(trigger().textContent).toContain('办公室电脑')
    expect(element.textContent).not.toContain(uiAttribute('仅云桌面模式：只显示内置隔离云桌面'))
    expect(cloud.port.start).not.toHaveBeenCalled()
    await act(async()=>{ hostButton('允许本次查看屏幕')!.click() })
    await act(async()=>{ await settle() })
    expect(remote.startView).toHaveBeenCalledWith('screen-node')
    await openTarget()
    await chooseTarget(uiAttribute('仅使用隔离云桌面'))
    expect(dialogText()).toContain(uiAttribute('当前有正在进行的电脑操作'))
    expect(dialogText()).toContain(uiAttribute('需要时请到对应设备单独停止或撤销'))
    expect(remote.stop).not.toHaveBeenCalled()
    await act(async()=>{ docButton('确认进入')!.click() })
    await act(async()=>{ await settle() })
    expect(document.querySelector('[data-slot="dialog"]')).toBeNull()
    expect(remote.stop).toHaveBeenCalledWith('v1')
    expect(trigger().textContent).toContain(uiAttribute('仅使用隔离云桌面'))
    expect(element.textContent).toContain(uiAttribute('仅云桌面模式：只显示内置隔离云桌面'))
    expect(element.textContent).toContain(uiAttribute('启动内置云电脑'))
    // The panel reused the workspace's availability read instead of stacking a second one.
    expect(vi.mocked(cloud.port.status).mock.calls.length).toBe(reads)
    expect(cloud.port.start).not.toHaveBeenCalled(); expect(cloud.port.stop).not.toHaveBeenCalled(); expect(cloud.port.connect).not.toHaveBeenCalled()
    await act(async()=>{ hostButton('退出仅云桌面模式')!.click() })
    await act(async()=>{ await settle() })
    expect(trigger().textContent).toContain('办公室电脑')
    expect(element.textContent).not.toContain(uiAttribute('启动内置云电脑'))
    expect(cloud.port.start).not.toHaveBeenCalled(); expect(cloud.port.stop).not.toHaveBeenCalled(); expect(cloud.port.connect).not.toHaveBeenCalled()
  })

  it('never falls back to local or another node when the cloud desktop disappears or the workbench switches',async()=>{
    const cloud = adapter()
    const remote = nodePort()
    const first = { capabilities:async()=>({canAccessLocalComputer:true}), builtinComputer:cloud.port, computerNodes:async()=>[onlineNode], remoteComputer:()=>remote } as unknown as HostWorkbench
    const r = await renderWorkspace(first)
    await openTarget()
    await chooseTarget(uiAttribute('仅使用隔离云桌面'))
    await act(async()=>{ docButton('确认进入')!.click() })
    await act(async()=>{ await settle() })
    expect(element.textContent).toContain(uiAttribute('启动内置云电脑'))
    const remoteReads = vi.mocked(remote.status).mock.calls.length
    // The user explicitly asks to start; the cloud answers unavailable (it disappeared).
    // The mode stays parked on a notice and never picks this computer or another node.
    vi.mocked(cloud.port.start).mockResolvedValue({ ...stopped, available:false, state:'unavailable' })
    await act(async()=>{ hostButton('启动内置云电脑')!.click() })
    await act(async()=>{ await settle() })
    expect(cloud.port.start).toHaveBeenCalledTimes(1)
    expect(element.textContent).toContain(uiAttribute('隔离云桌面当前不可用。不会回落到本机或其它设备；可退出此模式后重新选择。'))
    expect(element.textContent).not.toContain(uiAttribute('启动内置云电脑'))
    expect(hostButton('退出仅云桌面模式')).toBeTruthy()
    expect(vi.mocked(remote.status).mock.calls.length).toBe(remoteReads)
    expect(cloud.port.stop).not.toHaveBeenCalled()
    const secondCloud = adapter()
    secondCloud.port.status.mockResolvedValue({ ...stopped, available:false, state:'unavailable' })
    const switched = { capabilities:async()=>({canAccessLocalComputer:true}), builtinComputer:secondCloud.port, computerNodes:async()=>[onlineNode], remoteComputer:()=>remote } as unknown as HostWorkbench
    await act(async()=>{ r.render(<ComputerWorkspace workbench={switched} agent={null} theme="day"/>) })
    await act(async()=>{ await settle() })
    expect(element.textContent).toContain(uiAttribute('隔离云桌面当前不可用。不会回落到本机或其它设备；可退出此模式后重新选择。'))
    expect(element.textContent).not.toContain(uiAttribute('启动内置云电脑'))
    expect(hostButton('退出仅云桌面模式')).toBeTruthy()
    expect(secondCloud.port.status).toHaveBeenCalledTimes(1)
    expect(vi.mocked(remote.status).mock.calls.length).toBe(remoteReads)
    expect(secondCloud.port.start).not.toHaveBeenCalled(); expect(secondCloud.port.stop).not.toHaveBeenCalled()
    await act(async()=>{ hostButton('退出仅云桌面模式')!.click() })
    await act(async()=>{ await settle() })
    expect(trigger().textContent).toContain('办公室电脑')
    expect(vi.mocked(remote.status).mock.calls.length).toBe(remoteReads+1)
  })

  it('drops late list, shared and availability answers from a previous connection',async()=>{
    const deferred = <T,>() => { let resolve!: (value:T)=>void; const promise = new Promise<T>(ok=>{resolve=ok}); return { promise, resolve } }
    type NodeRow = { nodeId:string;displayName:string;status:string;computerProtocolVersions:number[];os:string }
    const aNodes = deferred<NodeRow[]>()
    const aCap = deferred<{canAccessLocalComputer:boolean}>()
    const aCloud = adapter()
    const a = { capabilities:()=>aCap.promise, builtinComputer:aCloud.port, computerNodes:()=>aNodes.promise } as unknown as HostWorkbench
    const r = await renderWorkspace(a)
    // Same scope shape with a fresh workbench object must still invalidate the old async.
    const aAgain = { capabilities:()=>aCap.promise, builtinComputer:aCloud.port, computerNodes:()=>aNodes.promise } as unknown as HostWorkbench
    await act(async()=>{ r.render(<ComputerWorkspace workbench={aAgain} agent={null} theme="day"/>) })
    await act(async()=>{ await settle() })
    // Connection B: list is ready, shared list and cloud availability stay pending.
    const bShared = deferred<Array<{nodeId:string;displayName:string;status:string;ownerTenantId:string;scopes:Array<'computer.view'>;computerProtocolVersions:number[];shared:boolean}>>()
    const bCloud = adapter()
    let finishBStatus!: (value: BuiltinComputerStatus)=>void
    bCloud.port.status.mockReturnValue(new Promise<BuiltinComputerStatus>(resolve=>{finishBStatus=resolve}))
    const bRemote = nodePort()
    const b = {
      capabilities:async()=>({canAccessLocalComputer:true}), builtinComputer:bCloud.port,
      computerNodes:vi.fn(async()=>[{ nodeId:'node-b', displayName:'B 办公室电脑', status:'online', computerProtocolVersions:[1], os:'linux' }]),
      sharing:{ sharedNodes:vi.fn(()=>bShared.promise), list:vi.fn(), create:vi.fn(), revoke:vi.fn() },
      remoteComputer:(nodeId:string)=>nodeId==='node-b'?bRemote:undefined
    } as unknown as HostWorkbench
    await act(async()=>{ r.render(<ComputerWorkspace workbench={b} agent={null} theme="day"/>) })
    await act(async()=>{ await settle() })
    expect(trigger().textContent).toContain('B 办公室电脑')
    expect(vi.mocked(bRemote.status)).toHaveBeenCalled()
    // Late answers from A (list, capability, cloud availability) must not touch B.
    await act(async()=>{ aNodes.resolve([{ ...onlineNode, displayName:'A 旧办公室电脑' }]); aCap.resolve({ canAccessLocalComputer:true }); await settle() })
    expect(trigger().textContent).toContain('B 办公室电脑')
    expect(element.textContent).not.toContain('A 旧办公室电脑')
    // Connection C: switch away while B's shared list and cloud status are pending.
    const cCloud = adapter()
    cCloud.port.status.mockResolvedValue({ ...stopped, available:false, state:'unavailable' })
    const cRemote = nodePort()
    const c = {
      capabilities:async()=>({canAccessLocalComputer:true}), builtinComputer:cCloud.port,
      computerNodes:async()=>[{ nodeId:'node-c', displayName:'C 办公室电脑', status:'online', computerProtocolVersions:[1], os:'linux' }],
      remoteComputer:(nodeId:string)=>nodeId==='node-c'?cRemote:undefined
    } as unknown as HostWorkbench
    await act(async()=>{ r.render(<ComputerWorkspace workbench={c} agent={null} theme="day"/>) })
    await act(async()=>{ await settle() })
    expect(trigger().textContent).toContain('C 办公室电脑')
    const cRemoteReads = vi.mocked(cRemote.status).mock.calls.length
    await act(async()=>{
      bShared.resolve([{ nodeId:'shared-b', displayName:'B 旧共享电脑', status:'online', ownerTenantId:'tenant-b', scopes:['computer.view'], computerProtocolVersions:[1], shared:true }])
      finishBStatus({ ...stopped, available:true })
      await settle()
    })
    expect(trigger().textContent).toContain('C 办公室电脑')
    expect(element.textContent).not.toContain('B 旧共享电脑')
    expect(element.textContent).not.toContain('A 旧办公室电脑')
    expect(vi.mocked(cRemote.status).mock.calls.length).toBe(cRemoteReads)
    await openTarget()
    const labels = radioLabels().join(' ')
    expect(labels).toContain('C 办公室电脑')
    expect(labels).not.toContain('B 旧共享电脑')
    expect(labels).not.toContain('A 旧办公室电脑')
    // C's cloud is unavailable; B's late 'available' must not revive the cloud-only choice.
    expect(labels).not.toContain(uiAttribute('仅使用隔离云桌面'))
    expect(cCloud.port.start).not.toHaveBeenCalled(); expect(cCloud.port.stop).not.toHaveBeenCalled()
    expect(bCloud.port.start).not.toHaveBeenCalled(); expect(bCloud.port.stop).not.toHaveBeenCalled()
  })

  it('keeps the cloud-only choice across a switch and ignores a late old cloud result',async()=>{
    const oldCloud = adapter()
    oldCloud.port.status.mockResolvedValue({ ...stopped, available:true })
    let finishOldStart!: (value: BuiltinComputerStatus)=>void
    oldCloud.port.start.mockReturnValue(new Promise<BuiltinComputerStatus>(resolve=>{finishOldStart=resolve}))
    const old = { capabilities:async()=>({canAccessLocalComputer:true}), builtinComputer:oldCloud.port, computerNodes:async()=>[onlineNode] } as unknown as HostWorkbench
    const r = await renderWorkspace(old)
    await openTarget()
    await chooseTarget(uiAttribute('仅使用隔离云桌面'))
    await act(async()=>{ docButton('确认进入')!.click() })
    await act(async()=>{ await settle() })
    expect(element.textContent).toContain(uiAttribute('启动内置云电脑'))
    // The user explicitly starts the old cloud; its answer is still pending on switch.
    await act(async()=>{ hostButton('启动内置云电脑')!.click() })
    expect(oldCloud.port.start).toHaveBeenCalledTimes(1)
    const newCloud = adapter()
    newCloud.port.status.mockResolvedValue({ ...stopped, available:false, state:'unavailable' })
    const newRemote = nodePort()
    const next = { capabilities:async()=>({canAccessLocalComputer:true}), builtinComputer:newCloud.port, computerNodes:async()=>[onlineNode], remoteComputer:()=>newRemote } as unknown as HostWorkbench
    await act(async()=>{ r.render(<ComputerWorkspace workbench={next} agent={null} theme="day"/>) })
    await act(async()=>{ await settle() })
    expect(element.textContent).toContain(uiAttribute('隔离云桌面当前不可用。不会回落到本机或其它设备；可退出此模式后重新选择。'))
    expect(element.textContent).not.toContain(uiAttribute('启动内置云电脑'))
    expect(hostButton('退出仅云桌面模式')).toBeTruthy()
    // The old connection's late 'running' must not unlock or switch the new connection.
    await act(async()=>{ finishOldStart(running); await settle() })
    expect(element.textContent).toContain(uiAttribute('隔离云桌面当前不可用。不会回落到本机或其它设备；可退出此模式后重新选择。'))
    expect(element.textContent).not.toContain(uiAttribute('启动内置云电脑'))
    expect(hostButton('退出仅云桌面模式')).toBeTruthy()
    expect(vi.mocked(newRemote.status)).not.toHaveBeenCalled()
    expect(oldCloud.port.stop).not.toHaveBeenCalled(); expect(oldCloud.port.connect).not.toHaveBeenCalled()
    expect(newCloud.port.start).not.toHaveBeenCalled(); expect(newCloud.port.stop).not.toHaveBeenCalled(); expect(newCloud.port.connect).not.toHaveBeenCalled()
  })

  it('requires a fresh decision before showing another cloud, even if the ports are reused', async () => {
    const cloud = adapter()
    const remote = nodePort()
    const make = () => ({ capabilities:async()=>({canAccessLocalComputer:true}), builtinComputer:cloud.port,
      computerNodes:async()=>[onlineNode], remoteComputer:()=>remote } as unknown as HostWorkbench)
    const r = await renderWorkspace(make())
    await openTarget()
    await chooseTarget(uiAttribute('仅使用隔离云桌面'))
    await act(async()=>{ docButton('确认进入')!.click() })
    expect(hostButton('启动内置云电脑')).toBeTruthy()
    const count = vi.mocked(remote.status).mock.calls.length
    await act(async()=>{ r.render(<ComputerWorkspace workbench={make()} agent={null} theme="day"/>) })
    expect(hostButton('确认新连接的云桌面')).toBeTruthy()
    expect(hostButton('启动内置云电脑')).toBeUndefined()
    expect(cloud.port.connect).not.toHaveBeenCalled()
    expect(remote.status).toHaveBeenCalledTimes(count)
    await act(async()=>{ hostButton('确认新连接的云桌面')!.click() })
    await act(async()=>{ docButton('确认进入')!.click() })
    expect(hostButton('启动内置云电脑')).toBeTruthy()
    expect(cloud.port.start).not.toHaveBeenCalled()
  })

  it('keeps a remote node named builtin:desktop distinct from the isolated cloud choice',async()=>{
    const cloud = adapter()
    const remote = nodePort()
    const remoteNode = { nodeId:'builtin:desktop', displayName:'远端同名电脑', status:'online', computerProtocolVersions:[1], os:'linux' }
    const workbench = { capabilities:async()=>({canAccessLocalComputer:true}), builtinComputer:cloud.port, computerNodes:async()=>[remoteNode], remoteComputer:(nodeId:string)=>nodeId==='builtin:desktop'?remote:undefined } as unknown as HostWorkbench
    await renderWorkspace(workbench)
    expect(trigger().textContent).toContain('远端同名电脑')
    expect(remote.status).toHaveBeenCalledTimes(1)
    expect(cloud.port.status).toHaveBeenCalledTimes(1)
    expect(element.textContent).not.toContain(uiAttribute('启动内置云电脑'))
    expect(cloud.port.start).not.toHaveBeenCalled(); expect(cloud.port.connect).not.toHaveBeenCalled()
    await openTarget()
    const labels = radioLabels().join(' ')
    expect(labels).toContain(uiAttribute('仅使用隔离云桌面'))
    expect(labels).toContain('远端同名电脑')
    await chooseTarget(uiAttribute('仅使用隔离云桌面'))
    await act(async()=>{ docButton('确认进入')!.click() })
    await act(async()=>{ await settle() })
    expect(element.textContent).toContain(uiAttribute('启动内置云电脑'))
    // The workspace already read status once and the panel reused it: no stacked read.
    expect(vi.mocked(cloud.port.status).mock.calls.length).toBe(1)
    expect(cloud.port.start).not.toHaveBeenCalled(); expect(cloud.port.connect).not.toHaveBeenCalled()
  })
})
