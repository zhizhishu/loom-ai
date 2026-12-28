import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useViewerFullscreen } from './viewer-fullscreen'
import { Icon } from './icons'
import './rfb-viewport.css'
import { uiAttribute } from '../interface-language'
import type { BuiltinComputerPort } from './host-services'

const MAX_BYTES = 40 * 1024 * 1024
const MAX_PIXELS = 4096 * 2160
function check(ok: boolean): void { if (!ok) throw new Error('Invalid desktop stream') }
const u16 = (n: number) => [n >>> 8, n & 255]
const u32 = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]

interface Surface {
  resize(w: number, h: number): void
  raw(x: number, y: number, w: number, h: number, rgba: Uint8Array): void
  copy(x: number, y: number, w: number, h: number, fromX: number, fromY: number): void
}

/** A bounded streaming decoder. WS message boundaries have no significance to RFB. */
export class RfbDecoder {
  private buf = new Uint8Array(4096)
  private lo = 0
  private hi = 0
  private phase: 'version' | 'security' | 'result' | 'init' | 'message' | 'rect' = 'version'
  private width = 0
  private height = 0
  private remaining = 0
  private updatePixels = 0
  private resized = false
  constructor(private readonly send: (bytes: Uint8Array) => void, private readonly screen: Surface) {}
  feed(chunk: Uint8Array): void {
    const used = this.hi - this.lo
    check(used + chunk.length <= MAX_BYTES)
    if (this.hi + chunk.length > this.buf.length) {
      if (used + chunk.length <= this.buf.length) this.buf.copyWithin(0, this.lo, this.hi)
      else {
        const next = new Uint8Array(Math.min(MAX_BYTES, Math.max(used + chunk.length, this.buf.length * 2)))
        next.set(this.buf.subarray(this.lo, this.hi)); this.buf = next
      }
      this.lo = 0; this.hi = used
    }
    this.buf.set(chunk, this.hi); this.hi += chunk.length
    let operations = 0
    while (this.hi > this.lo && this.step()) { check(++operations <= 65_536) }
    if (this.lo === this.hi) this.lo = this.hi = 0
  }
  private write(...bytes: number[]): void { this.send(Uint8Array.from(bytes)) }
  private request(incremental: boolean): void {
    this.write(3, incremental ? 1 : 0, 0,0,0,0, ...u16(this.width), ...u16(this.height))
  }
  private resize(w: number, h: number): void {
    check(w > 0 && h > 0 && w <= 8192 && h <= 8192 && w * h <= MAX_PIXELS)
    this.width = w; this.height = h; this.screen.resize(w, h)
  }
  private finishRect(): void {
    if (--this.remaining === 0) {
      this.phase = 'message'; this.request(!this.resized); this.resized = false
    }
  }
  private step(): boolean {
    const n = this.hi - this.lo
    const v = new DataView(this.buf.buffer, this.lo, n)
    const b = (at: number) => v.getUint8(at)
    const word = (at: number) => v.getUint16(at)
    switch (this.phase) {
      case 'version': {
        if (n < 12) return false
        const banner = 'RFB 003.008\n'
        check(Array.from(banner).every((c,i) => b(i) === c.charCodeAt(0)))
        this.lo += 12; this.send(new TextEncoder().encode(banner)); this.phase = 'security'; return true
      }
      case 'security': {
        const count = b(0); check(count > 0)
        if (n < count + 1) return false
        check(this.buf.subarray(this.lo + 1, this.lo + count + 1).includes(1))
        this.lo += count + 1; this.write(1); this.phase = 'result'; return true
      }
      case 'result':
        if (n < 4) return false
        check(v.getUint32(0) === 0); this.lo += 4; this.write(1); this.phase = 'init'; return true
      case 'init': {
        if (n < 24) return false
        const nameBytes = v.getUint32(20); check(nameBytes <= 65_536)
        if (n < 24 + nameBytes) return false
        this.resize(word(0), word(2)); this.lo += 24 + nameBytes
        // Little-endian true colour: red at bit 0, green at 8, blue at 16.
        this.write(0,0,0,0, 32,24,0,1, 0,255,0,255,0,255, 0,8,16, 0,0,0)
        this.write(2,0,0,3, ...u32(0), ...u32(1), ...u32(-223))
        this.request(false); this.phase = 'message'; return true
      }
      case 'message': {
        switch (b(0)) {
          case 0:
            if (n < 4) return false
            this.remaining = word(2); this.updatePixels = 0; check(this.remaining <= 8192); this.lo += 4
            if (this.remaining) this.phase = 'rect'; else this.request(true)
            return true
          case 2: this.lo++; return true // Bell
          case 3: { // ServerCutText: discard, never project into system clipboard
            if (n < 8) return false
            const len = v.getUint32(4); check(len <= 1024 * 1024)
            if (n < 8 + len) return false
            this.lo += 8 + len; return true
          }
          default: throw new Error('Unsupported desktop message')
        }
      }
      case 'rect': {
        if (n < 12) return false
        const x = word(0), y = word(2), w = word(4), h = word(6), encoding = v.getInt32(8)
        if (encoding === -223) {
          check(x === 0 && y === 0 && this.remaining === 1); this.resize(w,h); this.resized = true; this.lo += 12
        } else {
          check(w > 0 && h > 0 && x + w <= this.width && y + h <= this.height)
          check(this.updatePixels + w * h <= MAX_PIXELS * 4)
          if (encoding === 0) {
            const bytes = w * h * 4
            if (n < 12 + bytes) return false
            const data = this.buf.subarray(this.lo + 12, this.lo + 12 + bytes)
            for (let i = 3; i < bytes; i += 4) data[i] = 255
            this.screen.raw(x,y,w,h,data); this.lo += 12 + bytes
          } else if (encoding === 1) {
            if (n < 16) return false
            const sx = word(12), sy = word(14)
            check(sx + w <= this.width && sy + h <= this.height)
            this.screen.copy(x,y,w,h,sx,sy); this.lo += 16
          } else throw new Error('Unsupported desktop encoding')
          this.updatePixels += w * h
        }
        this.finishRect(); return true
      }
    }
  }
}

/** CSS object-fit:contain maps CSS pixels (not device pixels) to the remote framebuffer. */
export function framebufferPoint(rect: { left: number; top: number; width: number; height: number },
  w: number, h: number, clientX: number, clientY: number) {
  const scale = Math.min(rect.width / w, rect.height / h)
  if (!Number.isFinite(scale) || scale <= 0 || w <= 0 || h <= 0) return null
  const x = Math.floor((clientX - rect.left - (rect.width - w * scale) / 2) / scale)
  const y = Math.floor((clientY - rect.top - (rect.height - h * scale) / 2) / scale)
  return x >= 0 && x < w && y >= 0 && y < h ? { x,y } : null
}

/** The framebuffer rectangle actually visible inside the fullscreen scroll box. */
function frameRect(box: { clientWidth: number; clientHeight: number }, frame: { width: number; height: number }, zoom: number | null) {
  if (zoom === null) {
    // Fit mode paints object-fit:contain inside a canvas that fills the box.
    const scale = Math.min(box.clientWidth / frame.width, box.clientHeight / frame.height)
    const width = frame.width * scale, height = frame.height * scale
    return { left: (box.clientWidth - width) / 2, top: (box.clientHeight - height) / 2, width, height }
  }
  // A zoomed canvas has the framebuffer's own aspect ratio and is centred by auto margins
  // while it fits, or starts at the scroll origin once it overflows.
  const width = frame.width * zoom, height = frame.height * zoom
  return { left: Math.max(0, (box.clientWidth - width) / 2), top: Math.max(0, (box.clientHeight - height) / 2), width, height }
}

/** Framebuffer-normalised point under the viewport centre (0..1) at a given zoom. */
export function viewportAnchor(box: { clientWidth: number; clientHeight: number; scrollLeft: number; scrollTop: number },
  frame: { width: number; height: number }, zoom: number | null) {
  const rect = frameRect(box, frame, zoom)
  if (!(rect.width > 0 && rect.height > 0)) return { x: 0.5, y: 0.5 }
  const clamp = (n: number) => Math.max(0, Math.min(1, n))
  return {
    x: clamp((box.scrollLeft + box.clientWidth / 2 - rect.left) / rect.width),
    y: clamp((box.scrollTop + box.clientHeight / 2 - rect.top) / rect.height)
  }
}

/** Scroll offsets that keep the same framebuffer point centred after changing zoom. */
export function anchoredScroll(box: { clientWidth: number; clientHeight: number },
  frame: { width: number; height: number }, zoom: number, anchor: { x: number; y: number }) {
  const rect = frameRect(box, frame, zoom)
  const clamp = (n: number, max: number) => Math.max(0, Math.min(max, n))
  return {
    left: clamp(rect.left + anchor.x * rect.width - box.clientWidth / 2, Math.max(0, frame.width * zoom - box.clientWidth)),
    top: clamp(rect.top + anchor.y * rect.height - box.clientHeight / 2, Math.max(0, frame.height * zoom - box.clientHeight))
  }
}

const named: Record<string, number> = {
  Backspace:0xff08, Tab:0xff09, Clear:0xff0b, Enter:0xff0d, Pause:0xff13, ScrollLock:0xff14, Escape:0xff1b,
  Home:0xff50, ArrowLeft:0xff51, ArrowUp:0xff52, ArrowRight:0xff53, ArrowDown:0xff54, PageUp:0xff55,
  PageDown:0xff56, End:0xff57, Begin:0xff58, Select:0xff60, PrintScreen:0xff61, Execute:0xff62,
  Insert:0xff63, Undo:0xff65, Redo:0xff66, ContextMenu:0xff67, Find:0xff68, Cancel:0xff69, Help:0xff6a,
  NumLock:0xff7f, CapsLock:0xffe5, AltGraph:0xfe03, Delete:0xffff, Compose:0xff20, Convert:0xff23,
  NonConvert:0xff22, KanaMode:0xff2d, HangulMode:0xff31, HanjaMode:0xff34,
  AudioVolumeMute:0x1008ff12, AudioVolumeDown:0x1008ff11, AudioVolumeUp:0x1008ff13,
  MediaPlayPause:0x1008ff14, MediaStop:0x1008ff15, MediaTrackPrevious:0x1008ff16, MediaTrackNext:0x1008ff17
}
const keypad: Record<string, number> = {
  Enter:0xff8d, Home:0xff95, ArrowLeft:0xff96, ArrowUp:0xff97, ArrowRight:0xff98, ArrowDown:0xff99,
  PageUp:0xff9a, PageDown:0xff9b, End:0xff9c, Clear:0xff9d, Insert:0xff9e, Delete:0xff9f,
  '*':0xffaa,'+':0xffab,',':0xffac,'-':0xffad,'.':0xffae,'/':0xffaf,'=':0xffbd
}
export function keySym(key: string, location = 0): number | null {
  if (location === 3) {
    if (/^[0-9]$/.test(key)) return 0xffb0 + Number(key)
    if (Object.prototype.hasOwnProperty.call(keypad,key)) return keypad[key]!
  }
  const modifier = key === 'Shift' ? 0xffe1 : key === 'Control' ? 0xffe3 : key === 'Alt' ? 0xffe9 : key === 'Meta' || key === 'OS' ? 0xffeb : null
  if (modifier !== null) return modifier + Number(location === 2)
  if (Object.prototype.hasOwnProperty.call(named,key)) return named[key]!
  if (/^F(?:[1-9]|[12][0-9]|3[0-5])$/.test(key)) return 0xffbd + Number(key.slice(1))
  if (Array.from(key).length !== 1) return null
  const cp = key.codePointAt(0)!
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0) || (cp >= 0xd800 && cp <= 0xdfff)) return null
  return cp <= 255 ? cp : 0x01000000 + cp
}

export function RfbViewport({ port, canControl, onDisconnect }: {
  port: BuiltinComputerPort; canControl: boolean; onDisconnect?(): void
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const [zoom, setZoom] = useState<number | null>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [connection,setConnection] = useState<'waiting'|'ready'|'closed'>('waiting')
  const [controlling,setControlling] = useState(false)
  const [attempt,setAttempt] = useState(0)
  const owner = useRef(false)
  const release = useRef<() => void>(()=>{})
  const take = useRef<() => void>(()=>{})
  const focal = useRef<{ x: number; y: number } | null>(null)
  const giveBack = useCallback(() => {
    if (!owner.current) return false
    release.current()
    return true
  }, [])
  // Fullscreen and its top-layer fallback keep the same canvas, stream and listeners.
  const screen = useViewerFullscreen(giveBack)
  const expanded = screen.full
  const expand = () => { release.current(); setZoom(null); screen.open() }
  const wasExpanded = useRef(false)
  useLayoutEffect(() => {
    // A browser may handle Escape itself and emit only fullscreenchange.
    if (wasExpanded.current && !expanded) release.current()
    wasExpanded.current = expanded
  }, [expanded])
  const restore = () => { release.current(); screen.close() }
  const zoomTo = (next: number | null) => {
    if (next === zoom) return
    const box = viewport.current
    if (box && expanded && next !== null) {
      // Fit always shows the whole centred frame; a zoomed view keeps its current centre.
      focal.current = zoom === null ? { x: 0.5, y: 0.5 } : viewportAnchor(box, size, zoom)
    } else focal.current = null
    setZoom(next)
  }
  const changeZoom = (factor: number) => {
    const box = viewport.current
    if (!box || connection !== 'ready' || !size.width || !size.height) return
    const fit = Math.min(box.clientWidth / size.width, box.clientHeight / size.height)
    zoomTo(Math.max(0.05, Math.min(4, (zoom ?? fit) * factor)))
  }
  useLayoutEffect(() => {
    const box = viewport.current
    if (!box || !expanded) { focal.current = null; return }
    if (zoom === null) { focal.current = null; box.scrollTop = box.scrollLeft = 0; return }
    const anchor = focal.current
    focal.current = null
    if (anchor) {
      const next = anchoredScroll(box, size, zoom, anchor)
      box.scrollLeft = next.left; box.scrollTop = next.top
      return
    }
    box.scrollLeft = (box.scrollWidth - box.clientWidth) / 2
    box.scrollTop = (box.scrollHeight - box.clientHeight) / 2
  }, [expanded, zoom, size])
  const notify = useRef(onDisconnect)
  useEffect(()=>{ notify.current = onDisconnect },[onDisconnect])
  useEffect(()=>{
    const el = canvas.current
    if (!el) return
    let socket: WebSocket | undefined
    let ready = false, closed = false, mask = 0
    let activePointer: number | null = null
    const stream = new AbortController()
    const held = new Map<string, number>()
    let pos = { x:0, y:0 }
    const send = (bytes: Uint8Array) => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(Uint8Array.from(bytes).buffer)
    }
    const pointer = (buttons: number) => send(Uint8Array.of(5,buttons,...u16(pos.x),...u16(pos.y)))
    const keyEvent = (down: boolean,sym: number) => send(Uint8Array.of(4,Number(down),0,0,...u32(sym)))
    const yieldInput = () => {
      if (owner.current) {
        for (const sym of held.values()) keyEvent(false,sym)
        if (mask) pointer(0)
      }
      held.clear(); mask = 0; activePointer = null; owner.current = false; setControlling(false)
    }
    release.current = yieldInput
    take.current = () => {
      if (!canControl || closed || !ready || document.visibilityState === 'hidden') return
      owner.current = true; setControlling(true); el.focus({ preventScroll: true })
    }
    let timer: ReturnType<typeof setTimeout>
    const close = (report = true) => {
      if (closed) return
      closed = true; ready = false; clearTimeout(timer); yieldInput(); stream.abort()
      el.width = 1; el.height = 1 // discard the last desktop image on close or unmount
      if (socket) { socket.onmessage = socket.onerror = socket.onclose = null; socket.close() }
      if (report) { setZoom(null); setSize({width:0,height:0}); setConnection('closed'); notify.current?.() }
    }
    const hide = () => { if (document.visibilityState === 'hidden') close() }
    const leave = () => close()
    const update = (e: PointerEvent | WheelEvent) => {
      const point = framebufferPoint(el.getBoundingClientRect(), el.width, el.height, e.clientX,e.clientY)
      if (point) pos = point
      return point !== null
    }
    const buttonMask = (buttons: number) => (buttons & 1) | ((buttons & 4) >> 1) | ((buttons & 2) << 1)
    const down = (e: PointerEvent) => {
      if (closed || !ready || !owner.current || e.button > 2 || !e.isPrimary) return
      // A mouse and a pen can both be primary. Only one can own a drag.
      if (activePointer !== null || !update(e)) return
      // WebKit can reclaim a touch before capture. Do not start a remote drag without it.
      try { el.setPointerCapture?.(e.pointerId) } catch { return }
      activePointer = e.pointerId; el.focus({ preventScroll: true })
      mask = buttonMask(e.buttons); pointer(mask); e.preventDefault()
    }
    const syncButtons = (buttons: number) => {
      // Never infer a press from a button that went down before the viewport acquired input.
      mask &= buttonMask(buttons); pointer(mask)
      if (!mask) activePointer = null
    }
    const move = (e: PointerEvent) => {
      if (!owner.current || !e.isPrimary || (activePointer !== null && activePointer !== e.pointerId) || !update(e)) return
      syncButtons(e.buttons)
    }
    const up = (e: PointerEvent) => {
      if (!owner.current || activePointer !== e.pointerId) return
      update(e); syncButtons(e.buttons)
    }
    const cancel = (e: PointerEvent) => {
      if (activePointer !== e.pointerId) return
      if (mask && owner.current) pointer(0)
      mask = 0; activePointer = null
    }
    const wheel = (e: WheelEvent) => {
      if (!owner.current || !e.deltaY || !update(e)) return
      e.preventDefault(); pointer(mask | (e.deltaY < 0 ? 8 : 16)); pointer(mask)
    }
    const key = (e: KeyboardEvent) => {
      if (!owner.current || e.isComposing) return
      e.stopPropagation()
      if (e.key === 'Escape') { e.preventDefault(); yieldInput(); return }
      const id = e.code || e.key
      const sym = held.get(id) ?? keySym(e.key,e.location)
      if (sym === null) return
      e.preventDefault()
      if (e.type === 'keydown') { held.set(id,sym); keyEvent(true,sym) }
      else if (held.delete(id)) keyEvent(false,sym)
    }
    const context = (e: Event) => { if (owner.current) e.preventDefault() }
    el.addEventListener('contextmenu',context); el.addEventListener('wheel',wheel,{ passive:false })
    el.addEventListener('pointerdown',down); el.addEventListener('pointermove',move); el.addEventListener('pointerup',up)
    el.addEventListener('pointercancel',cancel); el.addEventListener('lostpointercapture',cancel)
    el.addEventListener('keydown',key); el.addEventListener('keyup',key); el.addEventListener('blur',yieldInput)
    window.addEventListener('blur',yieldInput); window.addEventListener('pagehide',leave); document.addEventListener('visibilitychange',hide)
    setConnection('waiting'); setZoom(null); setSize({width:0,height:0}); yieldInput()
    timer = setTimeout(leave,15_000)
    if (document.visibilityState === 'hidden') close()
    else void port.connect(stream.signal).then(ws=>{
      if (closed) { ws.close(); return }
      socket = ws; ws.binaryType = 'arraybuffer'
      const ctx = el.getContext('2d', { alpha:false })
      if (!ctx) { close(); return }
      const decoder = new RfbDecoder(send,{
        resize(w,h) { el.width = w; el.height = h; setSize({ width: w, height: h }) },
        raw(x,y,w,h,data) {
          const img = ctx.createImageData(w,h); img.data.set(data); ctx.putImageData(img,x,y)
          if (!ready) { ready = true; clearTimeout(timer); setConnection('ready') }
        },
        copy(x,y,w,h,sx,sy) { ctx.drawImage(el,sx,sy,w,h,x,y,w,h) }
      })
      ws.onmessage = event => {
        if (closed) return
        try { if (!(event.data instanceof ArrayBuffer)) throw new Error('Binary required'); decoder.feed(new Uint8Array(event.data)) }
        catch { close() }
      }
      ws.onerror = ws.onclose = leave
    }).catch(leave)
    return () => {
      close(false); release.current = ()=>{}; take.current = ()=>{}
      el.removeEventListener('contextmenu',context); el.removeEventListener('wheel',wheel)
      el.removeEventListener('pointerdown',down); el.removeEventListener('pointermove',move); el.removeEventListener('pointerup',up)
      el.removeEventListener('pointercancel',cancel); el.removeEventListener('lostpointercapture',cancel)
      el.removeEventListener('keydown',key); el.removeEventListener('keyup',key); el.removeEventListener('blur',yieldInput)
      window.removeEventListener('blur',yieldInput); window.removeEventListener('pagehide',leave); document.removeEventListener('visibilitychange',hide)
    }
  },[port,attempt,canControl])
  const status = connection === 'waiting' ? uiAttribute('正在连接屏幕…') : connection === 'closed' ? uiAttribute('屏幕连接已断开。')
    : controlling ? uiAttribute('由你控制') : uiAttribute('仅观看')
  const zoomReady = connection === 'ready' && size.width > 0
  const scaled = expanded && zoom !== null && zoomReady
  return <div ref={screen.host} className="ln-rfb" tabIndex={-1} data-expanded={expanded}
    role={expanded ? 'dialog' : 'group'} aria-label={uiAttribute('内置云电脑（沙箱桌面）')}
    onKeyDown={event => {
      if (!expanded) return
      event.stopPropagation()
      // Non-modal popover fallback: Tab should not jump to the chat behind it.
      // During takeover the canvas sends Tab to the remote desktop instead.
      if (event.key !== 'Tab' || owner.current) return
      const controls = event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled),[tabindex="0"]')
      const first = controls[0], last = controls[controls.length - 1]
      if (event.target === event.currentTarget || event.target === (event.shiftKey ? first : last)) {
        event.preventDefault()
        const next = event.shiftKey ? last : first
        next?.focus({ preventScroll: true })
      }
    }}>
    <div ref={viewport} tabIndex={expanded && !controlling ? 0 : undefined} className={controlling ? 'ln-computer-screen is-controlled' : 'ln-computer-screen'}>
      <canvas ref={canvas} tabIndex={controlling ? 0 : -1} aria-label={uiAttribute('所选电脑实时屏幕')}
        style={scaled ? { width: size.width * zoom, height: size.height * zoom, maxWidth: 'none' } : undefined}
        onClick={event => { if (!expanded && !owner.current && event.detail > 0) expand() }}/>
    </div>
    <div className="ln-computer-actions">
      <span role="status">{status}</span>
      {expanded && <div className="ln-rfb-zoom" role="group" aria-label={uiAttribute('缩放')}
        onPointerDown={event => event.preventDefault()}>
        <button type="button" aria-label={uiAttribute('缩小')} disabled={!zoomReady || (zoom !== null && zoom <= 0.05)} onClick={() => changeZoom(0.8)}><Icon name="minus"/></button>
        <button type="button" aria-label={uiAttribute('适应')} title={uiAttribute('适应')} disabled={!zoomReady} aria-pressed={zoom === null} onClick={() => zoomTo(null)}>{zoom === null ? uiAttribute('适应') : Math.round(zoom * 100) + '%'}</button>
        <button type="button" aria-label={uiAttribute('放大')} disabled={!zoomReady || (zoom !== null && zoom >= 4)} onClick={() => changeZoom(1.25)}><Icon name="plus"/></button>
        <button type="button" aria-label={uiAttribute('原始尺寸')} title={uiAttribute('原始尺寸')} disabled={!zoomReady} aria-pressed={zoom === 1} onClick={() => zoomTo(1)}>1:1</button>
      </div>}
      {connection==='closed'?<button className="ln-action" type="button" onClick={()=>setAttempt(n=>n+1)}>{uiAttribute('重新连接')}</button>
        :controlling?<button className="ln-action" type="button" onPointerDown={e=>e.preventDefault()} onClick={()=>release.current()}>{uiAttribute('交还助手')}</button>
        :<button className="ln-action" type="button" disabled={!canControl||connection!=='ready'} onClick={()=>take.current()}>{uiAttribute('接管操作')}</button>}
      <button type="button" className="ln-action" onClick={expanded ? restore : expand}
        aria-label={expanded ? uiAttribute('退出全屏') : uiAttribute('全屏查看')}>
        <Icon name={expanded ? 'close' : 'expand'} size={16}/>{expanded ? uiAttribute('退出全屏') : uiAttribute('全屏查看')}
      </button>
    </div>
  </div>
}
