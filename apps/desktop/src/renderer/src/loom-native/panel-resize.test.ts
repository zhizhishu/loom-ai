import { describe, expect, it } from 'vitest'
import { clampPanelWidth, storedPanelWidth, fittedPanelWidths, inspectorNeedsOverlay } from './panel-resize'

describe('LOOM persisted split layout', () => {
  it('keeps a readable middle column when dragging either divider', () => {
    expect(clampPanelWidth('sidebar',450,1280,{ sidebar:264, inspector:470 },true,true)).toBe(314)
    expect(clampPanelWidth('sidebar',500,1100,{ sidebar:264, inspector:360 },true,true)).toBe(244)
    expect(clampPanelWidth('inspector',700,1280,{ sidebar:264, inspector:470 },true,true)).toBe(520)
    expect(clampPanelWidth('inspector',700,1280,{ sidebar:264, inspector:470 },false,true)).toBe(700)
  })
  it('fits saved panel widths to a changed RDP/virtual-monitor viewport',() => {
    const preferred={sidebar:264,inspector:470}
    expect(fittedPanelWidths(1440,preferred,true,true)).toEqual(preferred)
    const overlay = inspectorNeedsOverlay(944,preferred,true)
    expect(overlay).toBe(true)
    expect(fittedPanelWidths(944,preferred,true,!overlay)).toEqual({sidebar:264,inspector:0})
    expect(fittedPanelWidths(1024,preferred,false,true)).toEqual({sidebar:0,inspector:470})
    // The return value is a fresh effective layout; saved preference is never overwritten.
    expect(preferred).toEqual({sidebar:264,inspector:470})
  })
  it('overlays the inspector only when its actual width leaves less than 480px for chat', () => {
    const widths = { sidebar:264, inspector:470 }
    expect(inspectorNeedsOverlay(1229,widths,true)).toBe(true)
    expect(inspectorNeedsOverlay(1230,widths,true)).toBe(false)
    expect(inspectorNeedsOverlay(1024,{ ...widths, inspector:245 },true)).toBe(false)
    expect(inspectorNeedsOverlay(1024,widths,true)).toBe(true)
    expect(inspectorNeedsOverlay(957,widths,false)).toBe(true)
    expect(inspectorNeedsOverlay(958,widths,false)).toBe(false)
  })
  it('rejects invalid or gigantic stored widths', () => {
    expect(storedPanelWidth(null,264,'sidebar')).toBe(264)
    expect(storedPanelWidth('oops',264,'sidebar')).toBe(264)
    expect(storedPanelWidth('9999',264,'sidebar')).toBe(510)
    expect(storedPanelWidth('1',470,'inspector')).toBe(245)
  })
})
