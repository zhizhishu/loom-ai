import { describe, expect, it } from 'vitest'
import {
  DEFAULT_FILE_PREVIEW_RATIO,
  filePreviewDragWidth,
  filePreviewRatioForWidth,
  filePreviewRatioFromStoredValue,
  filePreviewSplitMinWidth,
  filePreviewWidthForRatio
} from './file-preview-layout'

describe('File preview split geometry', () => {
  it('gives LOOM conversation 58 percent of the workspace by default', () => {
    expect(DEFAULT_FILE_PREVIEW_RATIO).toBe(.42)
    expect(filePreviewWidthForRatio(1248, DEFAULT_FILE_PREVIEW_RATIO)).toBeCloseTo(524.16)
  })
  it('starts at 44/56 while protecting the conversation and preview reading widths', () => {
    expect(filePreviewWidthForRatio(1_200, .56)).toBeCloseTo(672)
    expect(filePreviewWidthForRatio(841, .56)).toBe(421)
    expect(filePreviewWidthForRatio(1_200, .1)).toBe(420)
    expect(filePreviewWidthForRatio(1_200, .9)).toBe(780)
  })

  it('allows transient closing widths but only commits stable split ratios', () => {
    expect(filePreviewDragWidth(1_200, 319)).toBe(319)
    expect(filePreviewDragWidth(1_200, -20)).toBe(0)
    expect(filePreviewDragWidth(1_200, 900)).toBe(780)
    expect(filePreviewRatioForWidth(1_200, 350)).toBe(.35)
    expect(filePreviewRatioForWidth(1_200, 900)).toBe(.65)
    expect(filePreviewRatioForWidth(1_200, Number.NaN)).toBeNull()
  })

  it('uses one reading plane below the split threshold without producing a replacement preference', () => {
    expect(filePreviewWidthForRatio(840, .56)).toBe(840)
    expect(filePreviewRatioForWidth(840, 700)).toBeNull()
    const preferredRatio = .65
    expect(filePreviewWidthForRatio(1_000, preferredRatio)).toBe(580)
    expect(filePreviewWidthForRatio(2_000, preferredRatio)).toBe(1_300)
  })

  it('keeps one stable split threshold across files, Activity, and Execution', () => {
    expect(filePreviewSplitMinWidth(true)).toBe(841)
    expect(filePreviewSplitMinWidth(false)).toBe(841)
  })

  it('distinguishes an absent preference from explicit ratios including very wide workspaces', () => {
    for (const stored of [null, '', 'NaN', 'Infinity', '0', '1', '-.2', '900px']) {
      expect(filePreviewRatioFromStoredValue(stored)).toBeNull()
    }
    expect(filePreviewRatioFromStoredValue('.9')).toBe(.9)
    expect(filePreviewRatioFromStoredValue('.56')).toBe(.56)
  })
})
