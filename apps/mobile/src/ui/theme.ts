import { useColorScheme } from 'react-native'

/**
 * LOOM native palette.
 *
 * Copied from the current visual authority, not invented:
 * `apps/desktop/src/renderer/src/loom-native/native.css` (`--ln-*`, light and
 * `[data-theme=night]`). Geometry/spacing follows `DESIGN.md`. The mobile app
 * keeps the same neutral surfaces, 9px controls and 14px surfaces so a phone and
 * the desktop read as one product; nothing here is a second brand.
 */
export interface LoomColors {
  /** App background behind everything. */
  background: string
  /** List/secondary surface (native.css `--ln-side`). */
  sidebar: string
  /** Bars and headers (native.css `--ln-chrome`). */
  chrome: string
  /** Cards, composer and approval surfaces (native.css `--ln-card`). */
  card: string
  /** Pressed/hover feedback. */
  hover: string
  /** Selected row. */
  selected: string
  /** Hairline. */
  border: string
  /** Primary text. */
  text: string
  /** Secondary text (author, timestamps, hints). */
  muted: string
  /** Action accent (native.css `--ln-blue`). */
  accent: string
  /** Text on `accent`. */
  onAccent: string
  /** Message bubble (native.css `--ln-bubble`). */
  bubble: string
  /** Refusals and destructive choices. */
  danger: string
}

export const LOOM_LIGHT: LoomColors = {
  background: '#ffffff',
  sidebar: '#ededec',
  chrome: '#e1e2e1',
  card: '#f7f7f7',
  hover: '#e8e8e7',
  selected: '#d6d6d5',
  border: '#e9e9e9',
  text: '#161616',
  muted: '#707070',
  accent: '#155dff',
  onAccent: '#ffffff',
  bubble: '#f5f5f5',
  danger: '#b5352e'
}

export const LOOM_DARK: LoomColors = {
  background: '#1d1e21',
  sidebar: '#27282b',
  chrome: '#242629',
  card: '#292b2f',
  hover: '#34363a',
  selected: '#414349',
  border: '#36383e',
  text: '#f2f2f3',
  muted: '#a4a5a8',
  accent: '#3274ff',
  onAccent: '#ffffff',
  bubble: '#2c2e32',
  danger: '#e06c63'
}

/** DESIGN.md spacing scale. */
export const LOOM_SPACING = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 } as const

/** DESIGN.md radii: control / surface / dialog. */
export const LOOM_RADIUS = { control: 9, surface: 14, dialog: 21 } as const

/** Type scale for a phone; sizes only, system font. */
export const LOOM_TEXT = { display: 22, title: 17, body: 15, meta: 12 } as const

export interface LoomTheme {
  dark: boolean
  colors: LoomColors
  spacing: typeof LOOM_SPACING
  radius: typeof LOOM_RADIUS
  text: typeof LOOM_TEXT
}

export function loomTheme(dark: boolean): LoomTheme {
  return {
    dark,
    colors: dark ? LOOM_DARK : LOOM_LIGHT,
    spacing: LOOM_SPACING,
    radius: LOOM_RADIUS,
    text: LOOM_TEXT
  }
}

/** The one theme hook every screen uses; follows the system appearance. */
export function useLoomTheme(): LoomTheme {
  return loomTheme(useColorScheme() === 'dark')
}
