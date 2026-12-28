import { describe, expect, it, vi } from 'vitest'
import { anchoredScroll, framebufferPoint, keySym, RfbDecoder, viewportAnchor } from './RfbViewport'

const banner = [...new TextEncoder().encode('RFB 003.008\n')]
const serverInit = [0,4,0,2, ...Array<number>(16).fill(0), 0,0,0,1,65]
function fixture() {
  const sent: number[][] = []
  const screen = { resize: vi.fn(), raw: vi.fn(), copy: vi.fn() }
  const decoder = new RfbDecoder(bytes=>sent.push([...bytes]),screen)
  const feed = (...bytes: number[]) => decoder.feed(Uint8Array.from(bytes))
  const init = () => feed(...banner,1,1,0,0,0,0,...serverInit)
  return { sent, screen, feed, init }
}

describe('RFB 3.8 viewport',()=>{
  it('negotiates fragmented TCP data and requests the exact little-endian RGB layout and encodings',()=>{
    const f = fixture()
    for (const byte of [...banner,2,2,1, 0,0,0,0, ...serverInit]) f.feed(byte)
    expect(f.screen.resize).toHaveBeenCalledWith(4,2)
    expect(f.sent).toEqual([banner,[1],[1],
      [0,0,0,0,32,24,0,1,0,255,0,255,0,255,0,8,16,0,0,0],
      [2,0,0,3,0,0,0,0,0,0,0,1,255,255,255,33],
      [3,0,0,0,0,0,0,4,0,2]])
  })
  it('completes raw and copy rectangles before the next incremental request',()=>{
    const f = fixture(); f.init()
    f.feed(2,0,0,0,2, 0,0,0,0,0,2,0,1,0,0,0,0, 20,21,22,0)
    expect(f.screen.raw).not.toHaveBeenCalled()
    f.feed(30,31,32,0)
    expect(f.screen.raw).toHaveBeenCalledWith(0,0,2,1,Uint8Array.of(20,21,22,255,30,31,32,255))
    expect(f.sent).toHaveLength(6)
    f.feed(0,2,0,1,0,2,0,1,0,0,0,1,0,0,0,0)
    expect(f.screen.copy).toHaveBeenCalledWith(2,1,2,1,0,0)
    expect(f.sent.at(-1)).toEqual([3,1,0,0,0,0,0,4,0,2])
  })
  it('requests the resized screen in full and ignores clipboard data',()=>{
    const f = fixture(); f.init()
    f.feed(3,0,0,0,0,0,0,2,65,66, 0,0,0,1,0,0,0,0,0,5,0,3,255,255,255,33)
    expect(f.screen.resize).toHaveBeenLastCalledWith(5,3)
    expect(f.sent.at(-1)).toEqual([3,0,0,0,0,0,0,5,0,3])
  })
  it('refuses unsupported security, framebuffer sizes and rectangles outside the surface',()=>{
    expect(()=>fixture().feed(...banner,1,2)).toThrow()
    expect(()=>fixture().feed(...banner,1,1,0,0,0,1)).toThrow()
    expect(()=>fixture().feed(...banner,1,1,0,0,0,0,255,255,255,255,...serverInit.slice(4))).toThrow()
    const f = fixture(); f.init()
    expect(()=>f.feed(0,0,0,1, 0,3,0,0,0,2,0,1,0,0,0,0)).toThrow()
    expect(f.screen.raw).not.toHaveBeenCalled()
  })
  it('maps letterboxed images without accepting the bars or scaling twice for devicePixelRatio',()=>{
    const rect = { left:5, top:7, width:200, height:160 }
    expect(framebufferPoint(rect,1280,800,105,87)).toEqual({x:640,y:400})
    expect(framebufferPoint(rect,1280,800,100,8)).toBeNull()
    expect(framebufferPoint(rect,1280,800,205,87)).toBeNull()
    expect(framebufferPoint({left:0,top:0,width:200,height:100},10,10,49,50)).toBeNull()
  })
  it('picks the same remote pixel in fit, 1:1 and zoomed/scrolled views',()=>{
    expect(framebufferPoint({left:8,top:10,width:640,height:400},1280,800,328,210)).toEqual({x:640,y:400})
    expect(framebufferPoint({left:-400,top:-240,width:1280,height:800},1280,800,240,160)).toEqual({x:640,y:400})
    expect(framebufferPoint({left:-1040,top:-640,width:2560,height:1600},1280,800,240,160)).toEqual({x:640,y:400})
  })
  it('keeps the watched framebuffer point under the viewport centre across zoom changes',()=>{
    const frame = { width:1280, height:800 }
    const fit = { clientWidth:1000, clientHeight:500, scrollLeft:0, scrollTop:0 }
    expect(viewportAnchor(fit,frame,null)).toEqual({ x:0.5, y:0.5 })
    // Fit letterboxes the frame; 1:1 keeps the whole image centred in the scroll box.
    expect(anchoredScroll({ clientWidth:1000, clientHeight:500 },frame,1,{ x:0.5, y:0.5 })).toEqual({ left:140, top:150 })
    const zoomed = { clientWidth:1000, clientHeight:700, scrollLeft:280, scrollTop:100 }
    const anchor = viewportAnchor(zoomed,frame,1)
    const next = anchoredScroll(zoomed,frame,2,anchor)
    expect(next).toEqual({ left:1060, top:550 })
    // Viewport centre addresses the same remote pixel before and after zooming in.
    const before = framebufferPoint({ left:-280, top:-100, width:1280, height:800 },1280,800,500,350)
    const after = framebufferPoint({ left:-next.left, top:-next.top, width:2560, height:1600 },1280,800,500,350)
    expect(before).toEqual({ x:780, y:450 }); expect(after).toEqual(before)
    // Zooming out below the viewport size and edge anchors clamp without overflow.
    expect(anchoredScroll({ clientWidth:1000, clientHeight:700 },frame,0.5,{ x:0.2, y:0.8 })).toEqual({ left:0, top:0 })
    expect(anchoredScroll({ clientWidth:1000, clientHeight:700 },frame,2,{ x:0, y:1 })).toEqual({ left:0, top:900 })
  })
  it('maps printable Unicode, Latin-1, navigation, modifiers, function keys and the keypad',()=>{
    expect(keySym('中')).toBe(0x01004e2d); expect(keySym('é')).toBe(233)
    expect(keySym('F12')).toBe(0xffc9); expect(keySym('Control',2)).toBe(0xffe4)
    expect(keySym('ArrowUp')).toBe(0xff52); expect(keySym('ArrowUp',3)).toBe(0xff97)
    expect(keySym('7',3)).toBe(0xffb7); expect(keySym('Dead')).toBeNull()
  })
})
