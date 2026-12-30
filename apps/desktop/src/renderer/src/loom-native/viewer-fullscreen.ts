import { useCallback, useEffect, useRef, useState } from 'react'

/** Fullscreen belongs to the surrounding reader, never the untrusted frame. */
export function useViewerFullscreen(onEscape?: () => boolean) {
  const host = useRef<HTMLDivElement>(null)
  const returnTo = useRef<HTMLElement | null>(null)
  const generation = useRef(0)
  const active = useRef(false)
  const [full, setFull] = useState(false)
  const close = useCallback(() => {
    if (!active.current) return
    active.current = false
    generation.current++
    const node = host.current
    if (node?.hasAttribute('popover')) {
      try { node.hidePopover?.() } catch { /* already closed */ }
      node.removeAttribute('popover')
    }
    if (node && document.fullscreenElement === node) void document.exitFullscreen().catch(() => {})
    setFull(false)
    const target = returnTo.current
    returnTo.current = null
    if (target?.isConnected && !target.closest('[inert]')) target.focus({ preventScroll: true })
  }, [])
  const open = useCallback((onUnavailable?: () => void) => {
    const node = host.current
    if (!node || active.current || document.fullscreenElement || node.parentElement?.closest('[data-full="true"]')) return
    active.current = true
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
      if (!node.hasAttribute('popover') && onUnavailable) {
        close()
        onUnavailable()
        return
      }
      node.focus({ preventScroll: true })
    }
    try {
      if (!node.requestFullscreen) { fallback(); return }
      void node.requestFullscreen().then(() => {
        // Escape can beat the browser's promise. Only unwind this request, never a subsequent owner.
        if (token !== generation.current && !active.current && document.fullscreenElement === node) {
          void document.exitFullscreen().catch(() => {})
        }
      }, fallback)
    } catch { fallback() }
  }, [close])
  useEffect(() => {
    if (!full) return
    const node = host.current
    const changed = () => { if (document.fullscreenElement !== node) close() }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) return
      if (document.fullscreenElement && document.fullscreenElement !== node) return
      event.preventDefault()
      event.stopPropagation()
      if (!onEscape?.()) close()
    }
    document.addEventListener('fullscreenchange', changed)
    // Own Escape before a surrounding Radix dialog's document-capture handler.
    // Otherwise that handler protects the dialog by preventing the same event we need to exit.
    window.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('fullscreenchange', changed)
      window.removeEventListener('keydown', escape, true)
    }
  }, [full, close, onEscape])
  return { host, full, open, close }
}
