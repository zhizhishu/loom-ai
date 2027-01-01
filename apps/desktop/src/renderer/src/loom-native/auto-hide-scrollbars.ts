// Adapted from rokbot packages/web-ui/src/lib/auto-hide-scrollbars.ts (MIT).
/** Capture non-bubbling scrolls, including those inside portalled menus. */
export function installAutoHideScrollbars(): () => void {
  if (typeof document === 'undefined') return () => {}
  const timers = new Map<Element, number>()
  const onScroll = ({ target }: Event) => {
    if (!(target instanceof Element) || !target.closest('.ln-app, .ln-portal')) return
    const previous = timers.get(target)
    if (previous !== undefined) window.clearTimeout(previous)
    if (!target.classList.contains('ln-scrolling')) target.classList.add('ln-scrolling')
    timers.set(target, window.setTimeout(() => {
      target.classList.remove('ln-scrolling')
      timers.delete(target)
    }, 900))
  }
  document.addEventListener('scroll', onScroll, { capture: true, passive: true })
  return () => {
    document.removeEventListener('scroll', onScroll, true)
    for (const [element, timer] of timers) {
      window.clearTimeout(timer)
      element.classList.remove('ln-scrolling')
    }
    timers.clear()
  }
}
