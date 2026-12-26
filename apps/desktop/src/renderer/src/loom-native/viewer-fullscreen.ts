import { useCallback, useEffect, useRef, useState } from 'react'

/** Fullscreen belongs to the surrounding reader, never the untrusted frame. */
export function useViewerFullscreen(onEscape?: () => boolean) {
  const host = useRef<HTMLDivElement>(null)
  const returnTo = useRef<HTMLElement | null>(null)
  const generation = useRef(0)
  const [full, setFull] = useState(false)
  const close = useCallback(() => {
    generation.current++
    const node = host.current
    if (node?.hasAttribute('popover')) {
      try { node.hidePopover?.() } catch { /* already closed */ }
      node.removeAttribute('popover')
    }
    if (node && document.fullscreenElement === node) void document.exitFullscreen().catch(() => {})
    setFull(false)
    returnTo.current?.focus({ preventScroll: true })
  }, [])
  const open = useCallback(() => {
    const node = host.current
    if (!node) return
    returnTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setFull(true)
    node.focus({ preventScroll: true })
    const token = ++generation.current
    const fallback = () => {
      if (token !== generation.current || host.current !== node || !node.isConnected) return
      // Lift the same DOM subtree above clipped chat bubbles without reloading an iframe.
      if (typeof node.showPopover === 'function') {
        try { node.setAttribute('popover', 'manual'); node.showPopover() }
        catch { node.removeAttribute('popover') }
      }
      node.focus({ preventScroll: true })
    }
    try { if (node.requestFullscreen) void node.requestFullscreen().catch(fallback); else fallback() }
    catch { fallback() }
  }, [])
  useEffect(() => {
    if (!full) return
    const node = host.current
    const changed = () => { if (document.fullscreenElement !== node) close() }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      if (!onEscape?.()) close()
    }
    document.addEventListener('fullscreenchange', changed)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('fullscreenchange', changed)
      document.removeEventListener('keydown', escape, true)
    }
  }, [full, close, onEscape])
  return { host, full, open, close }
}
