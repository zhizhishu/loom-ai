import { describe, expect, it, vi } from 'vitest'
import { framebufferPoint, keySym, RfbDecoder } from './RfbViewport'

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
  it('maps printable Unicode, Latin-1, navigation, modifiers, function keys and the keypad',()=>{
    expect(keySym('中')).toBe(0x01004e2d); expect(keySym('é')).toBe(233)
    expect(keySym('F12')).toBe(0xffc9); expect(keySym('Control',2)).toBe(0xffe4)
    expect(keySym('ArrowUp')).toBe(0xff52); expect(keySym('ArrowUp',3)).toBe(0xff97)
    expect(keySym('7',3)).toBe(0xffb7); expect(keySym('Dead')).toBeNull()
  })
})
