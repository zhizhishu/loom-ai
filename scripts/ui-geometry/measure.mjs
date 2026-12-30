// Runs inside Chrome, not jsdom. Keep the IDs tied to the audited failures.
export function measure(phase, viewportWidth) {
  const area = { chat: '.ln-app', inspector: '.ln-inspector', review: '.ln-review-drawer', settings: '.ln-settings', devices: '.ln-account-tabs [role=tabpanel][data-state=active]',
    profile: '.ln-profile-menu', history: '.ln-dialog-results', back: '.ln-page-dialog', mcp: '#geometry-mcp' }[phase]
  const root = document.querySelector(area)
  if (!root) throw Error('Fixture did not mount ' + area)
  const q = (selector, parent = root) => parent.querySelector(selector)
  const all = (selector, parent = root) => [...parent.querySelectorAll(selector)]
  const need = (selector, parent) => {
    const el = q(selector, parent)
    if (!el || !el.getBoundingClientRect().width) throw Error('Missing rendered witness: ' + phase + ' ' + selector)
    return el
  }
  const style = getComputedStyle, rect = e => e.getBoundingClientRect(), px = s => parseFloat(s) || 0
  const shown = e => e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && rect(e).width && rect(e).height && !e.closest('.ln-sr-only,.sr-only')
  // Structural keys don't include translated labels, changing ages or fractional pixels.
  const key = e => {
    const parts = []
    for (; e && e !== root; e = e.parentElement) {
      if (e.id && !e.id.startsWith('radix-') && !e.id.startsWith('_r_')) { parts.unshift('#' + e.id); break }
      if (e.dataset.messageId || e.dataset.testid) parts.unshift(e.dataset.messageId || e.dataset.testid)
      else parts.unshift(e.localName + ':' + (1 + [...(e.parentElement?.children ?? [])].filter(s => s.localName === e.localName).indexOf(e)))
    }
    return parts.join('/')
  }
  const failures = [], styles = {}, observations = {}
  const fail = (rule, target, actual) => failures.push({ rule, target, actual })
  const snapshot = (label, e) => {
    const css = style(e)
    styles[label] = [css.padding, css.borderTop, css.borderRight, css.borderBottom, css.borderLeft, css.backgroundColor, css.backgroundImage, css.fontSize, css.display, css.justifyContent, css.gap,
      ...['font-weight', 'letter-spacing', 'font-family', 'font-synthesis', 'text-rendering', '-webkit-font-smoothing'].map(prop => css.getPropertyValue(prop))]
  }
  const symbols = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let t; (t = symbols.nextNode());) {
    const s = t.textContent.trim(), e = t.parentElement
    if (!/\p{Script=Han}/u.test(s) || !shown(e) || e.closest('pre,script,style')) continue
    const r = document.createRange(); r.selectNodeContents(t)
    const tops = []
    for (const box of r.getClientRects()) if (box.width && box.height && !tops.some(y => Math.abs(y - box.top) < 1)) tops.push(box.top)
    const count = [...s.replace(/\s/g, '')].length
    if (tops.length > 1 && count / tops.length <= 1.5) fail('G1', key(e), { text: s.slice(0, 40), chars: count, lines: tops.length })
  }

  for (const e of all('button,a[href],input:not([type=hidden]),textarea,select,summary,[role=button],[role=menuitem],.ln-message-avatar,.ln-avatar')) {
    if (!shown(e)) continue
    const b = rect(e)
    // User-scrollable content is reachable outside the initial scrollport. Check
    // its full reachable interval; hidden/clip ancestors cannot be user-scrolled.
    for (const [axis, start, stop, client, scroll, size, border] of [
      ['overflowX','left','right','clientWidth','scrollLeft','scrollWidth','clientLeft'],
      ['overflowY','top','bottom','clientHeight','scrollTop','scrollHeight','clientTop']
    ]) {
      for (let a = e.parentElement; a; a = a.parentElement) {
        const overflow = style(a)[axis]
        if (!['hidden','clip','auto','scroll','overlay'].includes(overflow)) continue
        const scrolling = /auto|scroll|overlay/.test(overflow)
        const origin = rect(a)[start] + a[border], shift = scrolling ? a[scroll] : 0
        const low = b[start] - origin + shift, high = b[stop] - origin + shift
        if (low < -1 || high > (scrolling ? a[size] : a[client]) + 1 || b[stop] - b[start] > a[client] + 1)
          fail('G2', key(e) + ':' + axis, { ancestor: key(a), low, high, viewport: a[client], extent: a[size], overflow })
        break
      }
    }
  }
  const frame = document.querySelector('.ln-frame')
  if (frame && frame.scrollWidth > frame.clientWidth) fail('G2', 'workspace-width', [frame.scrollWidth, frame.clientWidth])

  const firstText = e => {
    const walker = document.createTreeWalker(e, NodeFilter.SHOW_TEXT)
    for (let t; (t = walker.nextNode());) {
      const pos = t.textContent.search(/\S/)
      if (pos < 0) continue
      const range = document.createRange(); range.setStart(t, pos); range.setEnd(t, pos + 1)
      const box = range.getClientRects()[0]
      if (box?.width) return box.left
    }
    throw Error('No visible text for ' + key(e))
  }
  const align = (target, values, limit = 1) => {
    if (Math.max(...values) - Math.min(...values) > limit) fail('G3', target, values)
  }
  if (phase === 'settings' || phase === 'devices') {
    need('.ln-settings-row-title')
    if (phase === 'settings') {
      need('#notification-push-bark-server')
      const appearance = need('[aria-labelledby="settings-appearance"]')
      for (const selector of ['.ln-settings-section-title', '.ln-settings-row-title']) snapshot(selector, need(selector, appearance))
    } else {
      need('.ln-login-fold[aria-expanded=true]')
      const card = need('[aria-labelledby="settings-auth-devices"]')
      const local = need('.ln-settings-rows > .ln-settings-row', card)
      const remote = need('.ln-collapse[data-open=true] .ln-settings-row:has(.ln-login-check input)', card)
      observations.devices = [local,remote].map(row => {
        const title = need('.ln-settings-row-title', row), desc = need('.ln-settings-row-description', row)
        if (!shown(title) || !shown(desc)) throw Error('Device row not visible: ' + title.textContent)
        return { label: title.textContent, titleLeft: firstText(title), descriptionLeft: firstText(desc) }
      })
    }
    for (const card of all('.ln-settings-rows,.ln-settings-block')) {
      const labels = all('.ln-settings-row-title,.ln-settings-row-description,.notification-push-copy strong,.notification-push-copy small,.notification-push-note,.notification-push-field:first-child label', card)
        .filter(e => e.closest('.ln-settings-rows,.ln-settings-block') === card && shown(e) && e.textContent.trim())
      const heading = card.parentElement.querySelector(':scope > .ln-settings-section-head .ln-settings-section-title')
      if (heading && shown(heading)) labels.unshift(heading)
      if (labels.length > 1) align(key(card), labels.map(firstText))
    }
  }

  if (phase === 'chat') {
    // This fixture has two active agents. It must not expose lead-editing controls.
    const footer = need('.ln-composer-footer')
    need('button[data-icon="at"]', footer)
    need('button[data-icon="plus"]', footer)
    need('.ln-send-button', footer)
    const unexpected = all('.ln-permission-chip, [data-testid="composer-model"], [data-testid="composer-thinking"]', footer)
    if (unexpected.length) fail('G1', 'group-composer-controls', unexpected.length)
    const bubble = need('[data-message-id="answer"] .ln-message-with-thinking')
    const thought = need('.ln-thinking-chevron svg', bubble), tool = need('.ln-chat-tools-glyph svg', bubble), p = need('.ln-markdown p', bubble)
    align('reply-left', [rect(thought).left, rect(tool).left, firstText(p)])
    const mid = e => (rect(e).top + rect(e).bottom) / 2
    align('thinking-chevron-center', [mid(thought), mid(need('.ln-thinking-title', bubble))], 1)
    align('tools-chevron-center', [mid(need('.ln-chat-tools-chevron svg', bubble)), mid(need('.ln-chat-tools-label', bubble))], 1)
    if (style(p).boxShadow !== 'none') fail('G3', 'nested-paragraph-shadow', style(p).boxShadow)
    need('[data-message-id="answer"] .ln-message-avatar .ln-avatar'); need('[data-message-id="answer"] .ln-message-header')
    for (const message of all('.ln-message')) {
      const avatar = q('.ln-message-avatar .ln-avatar,.ln-message-user-avatar', message), name = q('.ln-message-header', message)
      if (avatar && name && shown(avatar) && shown(name) && Math.abs(rect(avatar).top - rect(name).top) > 2)
        fail('G4', key(message), [rect(avatar).top, rect(name).top])
    }
    for (const selector of ['.ln-file-card','.ln-member-system-line','.ln-run-event-line[data-state=succeeded]','.ln-review-open','.ln-markdown table','.ln-markdown pre'])
      need(selector)
    for (const selector of ['.ln-identity-pill','.ln-composer','.ln-message-with-thinking','.ln-chat-tools-toggle','.ln-thinking-toggle','.ln-run-event-line','.ln-member-system-line'])
      snapshot(selector, need(selector))
    if (viewportWidth <= 520) {
      const user = need('[data-message-id="question"]'), transcript = need('.ln-transcript')
      const edge = rect(transcript).left + transcript.clientLeft + transcript.clientWidth - px(style(transcript).paddingRight)
      if (Math.abs(rect(user).right - edge) > 1) fail('G6','user-right',[rect(user).right, edge])
      for (const name of ['pre','table']) {
        const e = need('.ln-markdown ' + name)
        let scroller
        for (let a = e; a && a !== bubble; a = a.parentElement) {
          if (/auto|scroll/.test(style(a).overflowX) && a.scrollWidth > a.clientWidth + 1) { scroller = a; break }
        }
        if (!scroller || rect(scroller).width > rect(bubble).width + 1) fail('G6','local-scroll-' + name,{ client: e.clientWidth, scroll: e.scrollWidth, bubble: rect(bubble).width })
      }
    }
  }
  if (phase === 'inspector') {
    snapshot('header',need('.ln-inspector-header'))
    need('.ln-inspector-header-actions button')
    observations.inspectorWidth = rect(root).width
  }
  if (phase === 'history') {
    snapshot('activity-row', need('[data-run-id="run"]'))
    snapshot('.ln-dialog header h2', need('header h2', root.closest('.ln-dialog')))
  }
  if (phase === 'review') { need('.ln-review-item'); need('.ln-review-grants summary') }
  const popovers = {
    profile: { matches: m => m.filled && Math.min(...m.padding) >= 4 },
    back: { selector: '[data-testid=surface-dialog-back]', matches: m => m.display === 'flex' && m.horizontal >= 4 && m.height >= 32 },
    mcp: { selector: '.ln-mcp-probe [role=status] > span', matches: m => m.filled && m.horizontal >= 4 && m.height >= 18 }
  }
  const target = popovers[phase]
  if (target) {
    const e = target.selector ? need(target.selector) : root
    const css = style(e), padding = ['paddingTop','paddingRight','paddingBottom','paddingLeft'].map(k => px(css[k]))
    const transparent = css.backgroundColor === 'transparent' || /(?:,\s*0(?:\.0+)?\)|\/\s*0%?\))$/.test(css.backgroundColor)
    const metrics = { background: css.backgroundColor, filled: !transparent, display: css.display, padding,
      horizontal: Math.min(padding[1], padding[3]), height: rect(e).height }
    if (!target.matches(metrics)) fail('G5', phase, metrics)
    snapshot(phase,e)
  }
  if (viewportWidth <= 520) {
    if (document.scrollingElement.scrollWidth > Math.min(innerWidth,viewportWidth)) fail('G6','document-width',{scroll:document.scrollingElement.scrollWidth, innerWidth, viewportWidth})
    for (const e of all('.ln-rail button,.ln-topbar button,.ln-composer button,.ln-review-open,.ln-inspector-header button,.ln-page-back,.ln-profile-menu-item,.ln-settings-row-control button')) {
      if (!shown(e)) continue
      const b = rect(e), css = style(e, '::after')
      let w = b.width, h = b.height
      // Count a real, pointer-enabled extension only when positioned on the control.
      if (css.content !== 'none' && css.content !== 'normal' && css.position === 'absolute' && css.pointerEvents !== 'none' && style(e).position !== 'static') {
        if (css.width.endsWith('px')) w = Math.max(w,px(css.width))
        if (css.height.endsWith('px')) h = Math.max(h,px(css.height))
        if (css.left.endsWith('px') && css.right.endsWith('px')) w = Math.max(w,b.width - px(css.left) - px(css.right))
        if (css.top.endsWith('px') && css.bottom.endsWith('px')) h = Math.max(h,b.height - px(css.top) - px(css.bottom))
      }
      if (w < 44 || h < 44) fail('G6',key(e),{ width:w, height:h })
    }
  }
  return { failures, styles, observations }
}
