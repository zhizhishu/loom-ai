// Evaluated in the fixture document. All areas and hit tests use viewport CSS pixels.
export function measureOnboarding(width, height, theme, expanded = false) {
  const q = s => document.querySelector(s)
  const viewport = window.visualViewport
  if (Math.abs(viewport.width-width) > 0.5 || Math.abs(viewport.height-height) > 0.5 || q('.ln-app')?.dataset.theme !== theme)
    throw Error('G9: incorrect fixture viewport/theme: '+[viewport.width,viewport.height,q('.ln-app')?.dataset.theme])
  const screen = {left:viewport.offsetLeft,top:viewport.offsetTop,right:viewport.offsetLeft+viewport.width,bottom:viewport.offsetTop+viewport.height}
  const rect = el => el.getBoundingClientRect()
  const intersect = (a,b) => ({left:Math.max(a.left,b.left),top:Math.max(a.top,b.top),right:Math.min(a.right,b.right),bottom:Math.min(a.bottom,b.bottom)})
  const area = r => Math.max(0,r.right-r.left)*Math.max(0,r.bottom-r.top)
  const visibleBox = el => {
    let box = intersect(rect(el),screen)
    for (let p=el.parentElement; p; p=p.parentElement) {
      const css = getComputedStyle(p), b = rect(p)
      const left=b.left+p.clientLeft, top=b.top+p.clientTop
      if (css.overflowX !== 'visible') { box.left=Math.max(box.left,left); box.right=Math.min(box.right,left+p.clientWidth) }
      if (css.overflowY !== 'visible') { box.top=Math.max(box.top,top); box.bottom=Math.min(box.bottom,top+p.clientHeight) }
    }
    return box
  }
  const shown = el => el?.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}) && area(visibleBox(el)) > 0
  const hits = (el,x,y) => el.contains(document.elementFromPoint(x,y))
  const guide=q('.ln-setup-checklist'), header=q('.ln-chat-header'), transcript=q('.ln-transcript')
  if (!shown(guide) || !shown(header) || !shown(transcript)) throw Error('G9: missing checklist, chat header or transcript')
  const guideBox=visibleBox(guide), transcriptBox=visibleBox(transcript)
  const transcriptArea=area(transcriptBox), coveredArea=area(intersect(guideBox,transcriptBox))
  // Phones start with the guide folded into a single compact bar so it never crowds the composer.
  const guideInitialHeight=rect(guide).height, compactHeightLimit=72
  const initialHeightOk=expanded || guideInitialHeight<=compactHeightLimit
  const toggle=guide.querySelector('.ln-setup-toggle')
  if (!shown(toggle) || toggle.getAttribute('aria-expanded') !== String(expanded) || !!shown(guide.querySelector('ol')) !== expanded)
    throw Error('G9: incorrect checklist expansion state')
  const headerOverlap=area(intersect(guideBox,visibleBox(header)))

  const input=q('.ln-composer textarea'), close=guide.querySelector('header button[aria-label="关闭引导"]')
  const inputRect=input && rect(input), closeRect=close && rect(close)
  const inputFullyInView=!!shown(input) && area(visibleBox(input)) === area(inputRect)
  const inputGuideOverlap=inputRect ? area(intersect(guideBox,inputRect)) : null
  const inputHits=inputFullyInView && [0.1,0.5,0.9].every(x => [0.1,0.5,0.9].every(y =>
    hits(input,inputRect.left+x*inputRect.width,inputRect.top+y*inputRect.height)))
  const inputUnobscured=inputFullyInView && inputGuideOverlap === 0 && inputHits
  const send=q('.ln-composer .ln-send-button'), review=q('.ln-review-dock')
  const clear = el => !!shown(el) && area(visibleBox(el)) === area(rect(el)) && !area(intersect(guideBox,rect(el)))
  const sendVisible=clear(send), reviewVisible=clear(review)

  const cx=closeRect && closeRect.left+closeRect.width/2, cy=closeRect && closeRect.top+closeRect.height/2
  const closeVisible=!!shown(close)
  const closeClickable=closeVisible && !close.matches(':disabled,[aria-disabled=true]') && hits(close,cx,cy)
  // A pseudo-element can extend the actual target beyond its border box; a clipped or covered extension does not count.
  const hitSpan = horizontal => {
    if (!closeClickable) return 0
    let n=1
    for (const sign of [-1,1]) {
      for (let d=1; hits(close,cx+(horizontal?sign*d:0),cy+(horizontal?0:sign*d)); d++) n++
    }
    return n
  }
  const targetWidth=hitSpan(true), targetHeight=hitSpan(false)
  const pageWidth=document.scrollingElement.scrollWidth, layoutWidth=document.documentElement.clientWidth
  const observations={
    header:{checklistOverlapPx2:headerOverlap},
    transcript:{visibleAreaPx2:transcriptArea,checklistOverlapPx2:coveredArea,coveredPercent:100*coveredArea/transcriptArea},
    send:{fullyVisible:sendVisible},
    review:{fullyVisible:reviewVisible},
    input:{fullyInView:inputFullyInView,checklistOverlapPx2:inputGuideOverlap,hitTestsPassed:inputHits,unobscured:inputUnobscured},
    close:{visible:closeVisible,clickable:closeClickable,boxWidth:closeRect?.width ?? 0,boxHeight:closeRect?.height ?? 0,
      targetWidth,targetHeight,targetAtLeast44:targetWidth>=44 && targetHeight>=44},
    checklist:{expanded,initialHeightPx:guideInitialHeight,compactHeightLimitPx:compactHeightLimit,initialHeightOk},
    page:{scrollWidth:pageWidth,layoutWidth,viewportWidth:viewport.width,viewportHeight:viewport.height,horizontalOverflow:pageWidth>Math.min(width,layoutWidth)}
  }
  const failures=[]
  if (!inputUnobscured) failures.push({rule:'G9',target:'composer-input',actual:observations.input})
  if (!sendVisible) failures.push({rule:'G9',target:'composer-send',actual:observations.send})
  if (!reviewVisible) failures.push({rule:'G9',target:'pending-review',actual:observations.review})
  if (headerOverlap || coveredArea) failures.push({rule:'G9',target:'checklist-over-chat',actual:{headerOverlap,coveredArea}})
  if (!observations.close.targetAtLeast44) failures.push({rule:'G9',target:'dismiss-button',actual:observations.close})
  if (!initialHeightOk) failures.push({rule:'G9',target:'checklist-initial-height',actual:observations.checklist})
  if (observations.page.horizontalOverflow) failures.push({rule:'G9',target:'document-width',actual:observations.page})
  return {observations,failures}
}
