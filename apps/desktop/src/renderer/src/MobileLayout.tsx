import { createContext, useContext, useSyncExternalStore, type ReactNode } from 'react'

// Presentation only. Host capabilities and editing identity still come from ThreadClient.
const MobileLayout = createContext(false)
const query = '(max-width: 767px), (max-width: 1039px) and (max-height: 560px) and (pointer: coarse)'
const subscribe = (notify: () => void): (() => void) => {
  const media = window.matchMedia(query)
  media.addEventListener('change', notify)
  return () => media.removeEventListener('change', notify)
}
export function useMobileViewport(enabled: boolean): boolean {
  const matches = useSyncExternalStore(subscribe, () => window.matchMedia(query).matches, () => false)
  return enabled && matches
}
export const useMobileLayout = (): boolean => useContext(MobileLayout)

export function MobileLayoutProvider({ value, children }: { value: boolean; children: ReactNode }): React.JSX.Element {
  return <MobileLayout.Provider value={value}>{children}</MobileLayout.Provider>
}
