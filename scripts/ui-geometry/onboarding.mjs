// Evaluated in Chrome with the narrow conversation drawer open. The chat itself
// is intentionally absent from layout until the user returns to it.
export function measureOnboarding(width, height, theme, expanded = false) {
  const viewport = window.visualViewport
  if (Math.abs(viewport.width - width) > 0.5 || Math.abs(viewport.height - height) > 0.5 ||
      document.querySelector('.ln-app')?.dataset.theme !== theme) throw Error('G9: incorrect fixture viewport/theme')
  const guide = document.querySelector('.ln-sidebar > .ln-setup-checklist')
  const toggle = guide?.querySelector('.ln-setup-toggle')
  const close = guide?.querySelector('header .ln-icon-button')
  const account = document.querySelector('.ln-sidebar-account')
  const list = guide?.querySelector('ol')
  const visible = el => !!el?.getBoundingClientRect().height && el.checkVisibility({ checkVisibilityCSS: true })
  if (![guide, toggle, close, account].every(visible)) throw Error('G9: missing sidebar guide or account actions')
  if (toggle.getAttribute('aria-expanded') !== String(expanded) || visible(list) !== expanded)
    throw Error('G9: incorrect checklist expansion state')
  const failures = [], observations = { expanded, height: guide.getBoundingClientRect().height }
  const check = (target, actual, ok) => {
    observations[target] = actual
    if (!ok) failures.push({ rule: 'G9', target, actual })
  }
  const bottom = guide.getBoundingClientRect().bottom, accountTop = account.getBoundingClientRect().top
  check('flow', { bottom, accountTop }, bottom <= accountTop + 1 && !['absolute', 'fixed'].includes(getComputedStyle(guide).position))
  for (const [name, el] of [['toggle', toggle], ['dismiss', close], ['settings', account.querySelector('[data-testid="sidebar-settings-trigger"]')]]) {
    if (!visible(el)) throw Error('G9: missing ' + name)
    const { left, top, width, height } = el.getBoundingClientRect()
    const hit = el.contains(document.elementFromPoint(left + width / 2, top + height / 2))
    check(name, { width, height, hit }, hit && width >= 44 && height >= 44 && !el.disabled)
  }
  if (expanded) check('list', { height: list.clientHeight, extent: list.scrollHeight },
    list.clientHeight > 0 && (list.scrollHeight <= list.clientHeight + 1 || /auto|scroll/.test(getComputedStyle(list).overflowY)))
  const pageWidth = document.scrollingElement.scrollWidth
  check('document-width', pageWidth, pageWidth <= Math.min(width, document.documentElement.clientWidth))
  return { observations, failures }
}
