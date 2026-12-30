import { useEffect, useMemo, useRef, useState } from 'react'
import type { CanvasBoard } from './infinite-canvas-model'
import { uiAttribute, useUiText } from '../interface-language'
import { ConfirmDialog, SurfaceDialog } from './Controls'
import { VoiceDraft } from './VoiceDraft'
import {
  CANVAS_TEACHING_MAX_DESCRIPTION,
  CANVAS_TEACHING_MAX_FAILURE_NOTE,
  CANVAS_TEACHING_MAX_NARRATION,
  CANVAS_TEACHING_MAX_STEP_DETAIL,
  CANVAS_TEACHING_MAX_STEP_TITLE,
  CANVAS_TEACHING_MAX_TITLE,
  CANVAS_TEACHING_SKILL_FILE,
  addCustomTeachStep,
  addTeachCandidate,
  adoptTeachRevision,
  appendTeachNarration,
  buildTeachRevisionSuggestions,
  canvasTeachCandidates,
  canvasTeachImageCount,
  createTeachDraft,
  createTeachRepracticeTarget,
  hasSuspectedCredential,
  isTeachRepracticeCurrent,
  isTeachTrialCurrent,
  moveTeachStep,
  redoTeachHistory,
  removeTeachCandidate,
  removeTeachStep,
  renderTeachSkillMarkdown,
  recordTeachTrialStep,
  reverifyTeachTrialStep,
  setTeachDescription,
  setTeachTrialFailureNote,
  setTeachNarration,
  setTeachTitle,
  startTeachHistory,
  teachPreviewEntries,
  teachRepracticeStepViews,
  teachTrialStepViews,
  undoTeachHistory,
  updateTeachStep,
  updateTeachRevisionDetail,
  type TeachCandidate,
  type TeachHistory,
  type TeachRepracticeTarget,
  type TeachRevisionBlockReason,
  type TeachRevisionSuggestion,
  type TeachTrial
} from './canvas-teaching'

/**
 * Editable canvas teaching draft. Only explicit selections and user-authored
 * text enter the draft; exporting is a local download after confirmation.
 * Voice dictation is delegated to the foreground VoiceDraft component and only
 * runs when the user explicitly starts it.
 */
export interface CanvasTeachingProps {
  open: boolean
  theme: 'day' | 'night'
  board: CanvasBoard
  initialSelectedIds?: readonly string[]
  onClose(): void
}

function releaseObjectUrl(url: string): void {
  if (typeof URL.revokeObjectURL !== 'function') return
  try { URL.revokeObjectURL(url) } catch { /* the browser already released it */ }
}

function downloadSkillMarkdown(markdown: string): void {
  const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  if (!url) throw new Error('Empty object URL for export')
  let anchor: HTMLAnchorElement | null = null
  let requested = false
  try {
    anchor = document.createElement('a')
    anchor.href = url
    anchor.download = CANVAS_TEACHING_SKILL_FILE
    anchor.rel = 'noopener'
    document.body.append(anchor)
    anchor.click()
    requested = true
  } finally {
    try { anchor?.remove() } catch { /* already detached */ }
    if (requested) window.setTimeout(() => releaseObjectUrl(url), 1500)
    else releaseObjectUrl(url)
  }
}

export function CanvasTeaching({ open, theme, board, initialSelectedIds, onClose }: CanvasTeachingProps): React.JSX.Element | null {
  const t = useUiText()
  const candidates = useMemo(() => canvasTeachCandidates(board), [board])
  const imageCount = useMemo(() => canvasTeachImageCount(board), [board])
  const selectionKey = (initialSelectedIds ?? []).join('\u0000')
  const initialDraft = useMemo(() => createTeachDraft({
    boardId: board.id,
    candidates,
    selectedIds: initialSelectedIds ?? []
  }), [board.id, candidates, selectionKey])
  const [history, setHistory] = useState<TeachHistory>(() => startTeachHistory(initialDraft))
  const [previewIndex, setPreviewIndex] = useState(0)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [exportStatus, setExportStatus] = useState<'requested' | 'failed' | null>(null)
  const [trial, setTrial] = useState<TeachTrial | null>(null)
  const [revisionSelected, setRevisionSelected] = useState<string[]>([])
  const [revisionList, setRevisionList] = useState<TeachRevisionSuggestion[] | null>(null)
  const [revisionError, setRevisionError] = useState<TeachRevisionBlockReason | null>(null)
  const [repracticeTarget, setRepracticeTarget] = useState<TeachRepracticeTarget | null>(null)
  const [repracticeActive, setRepracticeActive] = useState(false)
  const boardIdRef = useRef(board.id)

  useEffect(() => {
    if (boardIdRef.current === board.id) return
    boardIdRef.current = board.id
    setHistory(startTeachHistory(initialDraft))
    setPreviewIndex(0)
    setConfirmOpen(false)
    setExportStatus(null)
    setTrial(null)
    setRevisionSelected([])
    setRevisionList(null)
    setRevisionError(null)
    setRepracticeTarget(null)
    setRepracticeActive(false)
  }, [board.id, initialDraft])

  useEffect(() => {
    if (open) return
    setRepracticeTarget(null)
    setRepracticeActive(false)
  }, [open])

  const activeHistory = history.present.boardId === board.id ? history : startTeachHistory(initialDraft)
  const apply = (mutate: (current: TeachHistory) => TeachHistory): void => {
    setHistory(previous => mutate(previous.present.boardId === board.id ? previous : startTeachHistory(initialDraft)))
  }
  const draft = activeHistory.present
  // Any draft edit (including step changes) invalidates manual trial confirmations
  // and pending revision suggestions.
  useEffect(() => {
    setTrial(null)
    setRevisionSelected([])
    setRevisionList(null)
    setRevisionError(null)
    setExportStatus(null)
  }, [draft])
  const trialCurrent = isTeachTrialCurrent(draft, trial)
  const trialViews = useMemo(() => teachTrialStepViews(draft, trial), [draft, trial])
  const trialConfirmed = trialViews.filter(view => view.status !== 'pending').length
  const repracticeCurrent = isTeachRepracticeCurrent(draft, repracticeTarget)
  const repracticeViews = useMemo(
    () => teachRepracticeStepViews(draft, trial, repracticeTarget),
    [draft, trial, repracticeTarget]
  )
  const repracticeConfirmed = repracticeViews.filter(view => view.status !== 'pending').length
  // Stale, expired or foreign re-practice targets are cleared, never carried to another draft.
  useEffect(() => {
    if (repracticeCurrent) return
    setRepracticeTarget(null)
    setRepracticeActive(false)
  }, [repracticeCurrent])
  const previewEntries = useMemo(() => teachPreviewEntries(draft), [draft])
  const safePreviewIndex = previewEntries.length === 0 ? 0 : Math.min(previewIndex, previewEntries.length - 1)
  const previewEntry = previewEntries[safePreviewIndex] ?? null

  const toggleCandidate = (candidate: TeachCandidate): void => {
    apply(current => current.present.steps.some(step => step.sourceId === candidate.id)
      ? removeTeachCandidate(current, candidate.id)
      : addTeachCandidate(current, candidate))
  }

  const failedSteps = trialViews.filter(view => view.status === 'failed')
  // Changing a trial record invalidates its proposal, not the user's other selections.
  useEffect(() => {
    setRevisionList(null)
    setRevisionError(null)
    setRevisionSelected(current => current.every(id => trial?.records[id]?.status === 'failed')
      ? current : current.filter(id => trial?.records[id]?.status === 'failed'))
  }, [trial])
  const ordinalOf = (stepId: string): number => draft.steps.findIndex(step => step.id === stepId) + 1

  const toggleRevisionStep = (stepId: string): void => {
    setRevisionError(null)
    setRevisionList(null)
    setRevisionSelected(current => current.includes(stepId) ? current.filter(id => id !== stepId) : [...current, stepId])
  }

  const previewRevision = (): void => {
    setRevisionError(null)
    const selected = revisionSelected.filter(id => trial?.records[id]?.status === 'failed')
    if (selected.some(id => hasSuspectedCredential(trial?.records[id]?.note))) {
      setRevisionList(null); setRevisionError('credential'); return
    }
    const suggestions = buildTeachRevisionSuggestions(draft, trial, selected)
    if (!suggestions.length || suggestions.length !== selected.length) {
      setRevisionList(null); setRevisionError(trialCurrent ? 'empty' : 'stale'); return
    }
    setRevisionList(suggestions)
  }

  const adoptRevision = (): void => {
    if (!revisionList) return
    const changedStepIds = revisionList.map(suggestion => suggestion.stepId)
    const outcome = adoptTeachRevision(activeHistory, trial, revisionList)
    if (!outcome.adopted) {
      setRevisionError(outcome.reason ?? 'stale')
      return
    }
    apply(current => current === activeHistory ? outcome.history : current)
    setRepracticeTarget(createTeachRepracticeTarget(outcome.history.present, changedStepIds))
    setRepracticeActive(false)
    setRevisionSelected([])
    setRevisionList(null)
    setRevisionError(null)
    setExportStatus(null)
  }

  const confirmExport = (): void => {
    if (draft.boardId !== board.id || previewEntries.length === 0) {
      setConfirmOpen(false)
      return
    }
    setConfirmOpen(false)
    try {
      downloadSkillMarkdown(renderTeachSkillMarkdown(draft, trial))
      setExportStatus('requested')
    } catch {
      setExportStatus('failed')
    }
  }

  const closeTeaching = (): void => {
    setRepracticeTarget(null)
    setRepracticeActive(false)
    onClose()
  }

  if (!open) return null

  return <>
    <SurfaceDialog
      open
      theme={theme}
      title={t('画布技能教学')}
      description={t('把明确选择的画布步骤、箭头和口述整理成可编辑、可预演的 SKILL.md 草稿。')}
      onClose={closeTeaching}
      className="ln-canvas-ai-dialog"
    >
      <div className="ln-canvas-form" data-testid="canvas-teaching">
        <p className="ln-canvas-ai-hint" role="note">{t('未保存：草稿只在本次窗口，关闭后不保留，导出需确认。未授予：不授予任何权限。不自动执行：不会运行步骤或调用助手。不修改助手指令：只生成技能草稿。')}</p>
        <p className="ln-canvas-ai-hint">{t('不会录屏、读取剪贴板或上传内容；语音只在本机可用且由你主动开启时使用。')}</p>

        <fieldset className="ln-canvas-ai-section">
          <legend>{t('选择步骤来源')}</legend>
          <p className="ln-canvas-ai-hint">{t('只加入你明确勾选的当前画布内容；不会自动带入整块画板。')}</p>
          {imageCount > 0 && <p className="ln-canvas-ai-hint">{t('已跳过 {0} 张图片，不会导出图片、图片链接或内嵌数据。', imageCount)}</p>}
          {candidates.length === 0
            ? <p className="ln-canvas-ai-hint">{t('当前画布没有可用的便签、分组或箭头。')}</p>
            : <div className="ln-canvas-ai-reference-actions" role="group" aria-label={uiAttribute('当前画布可选步骤')}>
              {candidates.map(candidate => {
                const pressed = draft.steps.some(step => step.sourceId === candidate.id)
                return <button
                  key={candidate.id}
                  type="button"
                  className="ln-canvas-quiet"
                  aria-pressed={pressed}
                  data-teach-candidate={candidate.id}
                  title={candidate.title}
                  onClick={() => toggleCandidate(candidate)}
                >
                  <span>{candidate.title}</span>
                </button>
              })}
            </div>}
        </fieldset>

        <fieldset className="ln-canvas-ai-section">
          <legend>{t('技能草稿')}</legend>
          <label className="ln-canvas-field">
            <span>{t('技能名称')}</span>
            <input
              aria-label={uiAttribute('技能名称')}
              value={draft.title}
              maxLength={CANVAS_TEACHING_MAX_TITLE}
              onChange={event => apply(current => setTeachTitle(current, event.target.value))}
            />
          </label>
          <label className="ln-canvas-field">
            <span>{t('技能说明')}</span>
            <textarea
              aria-label={uiAttribute('技能说明')}
              value={draft.description}
              maxLength={CANVAS_TEACHING_MAX_DESCRIPTION}
              rows={2}
              placeholder={uiAttribute('写一句这个技能什么时候使用…')}
              onChange={event => apply(current => setTeachDescription(current, event.target.value))}
            />
          </label>
          <label className="ln-canvas-field">
            <span>{t('口述转写')}</span>
            <textarea
              aria-label={uiAttribute('口述转写')}
              value={draft.narration}
              maxLength={CANVAS_TEACHING_MAX_NARRATION}
              rows={3}
              placeholder={uiAttribute('可手动输入，或用下方语音听写追加到草稿…')}
              onChange={event => apply(current => setTeachNarration(current, event.target.value))}
            />
          </label>
          <VoiceDraft onText={value => apply(current => appendTeachNarration(current, value))} />
        </fieldset>

        <fieldset className="ln-canvas-ai-section">
          <legend>{t('步骤（可编辑）')}</legend>
          {draft.steps.length === 0 && <p className="ln-canvas-ai-hint">{t('还没有选择步骤。')}</p>}
          {draft.steps.map((step, index) => <fieldset key={step.id} className="ln-canvas-ai-section" data-teach-step={step.id}>
            <legend>{t('第 {0} 步', index + 1)}</legend>
            <label className="ln-canvas-field">
              <span>{t('步骤标题')}</span>
              <input
                aria-label={t('第 {0} 步标题', index + 1)}
                value={step.title}
                maxLength={CANVAS_TEACHING_MAX_STEP_TITLE}
                onChange={event => apply(current => updateTeachStep(current, step.id, { title: event.target.value }))}
              />
            </label>
            <label className="ln-canvas-field">
              <span>{t('步骤说明')}</span>
              <textarea
                aria-label={t('第 {0} 步说明', index + 1)}
                value={step.detail}
                maxLength={CANVAS_TEACHING_MAX_STEP_DETAIL}
                rows={2}
                onChange={event => apply(current => updateTeachStep(current, step.id, { detail: event.target.value }))}
              />
            </label>
            <div className="ln-canvas-form-actions">
              <button
                type="button"
                className="ln-canvas-quiet"
                disabled={index === 0}
                aria-label={uiAttribute('上移第 {0} 步', index + 1)}
                onClick={() => apply(current => moveTeachStep(current, step.id, -1))}
              >{t('上移')}</button>
              <button
                type="button"
                className="ln-canvas-quiet"
                disabled={index === draft.steps.length - 1}
                aria-label={uiAttribute('下移第 {0} 步', index + 1)}
                onClick={() => apply(current => moveTeachStep(current, step.id, 1))}
              >{t('下移')}</button>
              <button
                type="button"
                className="ln-canvas-quiet"
                aria-label={uiAttribute('移除第 {0} 步', index + 1)}
                onClick={() => apply(current => removeTeachStep(current, step.id))}
              >{t('移除')}</button>
            </div>
          </fieldset>)}
          <div className="ln-canvas-form-actions">
            <button type="button" className="ln-canvas-quiet" disabled={activeHistory.past.length === 0} aria-label={uiAttribute('撤销编辑')} onClick={() => apply(undoTeachHistory)}>{t('撤销')}</button>
            <button type="button" className="ln-canvas-quiet" disabled={activeHistory.future.length === 0} aria-label={uiAttribute('重做编辑')} onClick={() => apply(redoTeachHistory)}>{t('重做')}</button>
            <button type="button" className="ln-canvas-quiet" aria-label={uiAttribute('添加手动步骤')} onClick={() => apply(addCustomTeachStep)}>{t('添加手动步骤')}</button>
          </div>
        </fieldset>

        <fieldset className="ln-canvas-ai-section">
          <legend>{t('逐步预演')}</legend>
          {previewEntry
            ? <>
              <p className="ln-canvas-ai-hint" role="status" aria-live="polite">{t('第 {0} / {1} 步', safePreviewIndex + 1, previewEntries.length)}</p>
              <strong>{previewEntry.title}</strong>
              <p className="ln-canvas-ai-hint">{previewEntry.detail}</p>
            </>
            : <p className="ln-canvas-ai-hint">{t('还没有可预演的步骤。')}</p>}
          <div className="ln-canvas-form-actions">
            <button
              type="button"
              className="ln-canvas-quiet"
              disabled={safePreviewIndex <= 0}
              aria-label={uiAttribute('上一步预演')}
              onClick={() => setPreviewIndex(Math.max(0, safePreviewIndex - 1))}
            >{t('上一步')}</button>
            <button
              type="button"
              className="ln-canvas-quiet"
              disabled={safePreviewIndex >= previewEntries.length - 1}
              aria-label={uiAttribute('下一步预演')}
              onClick={() => setPreviewIndex(Math.min(previewEntries.length - 1, safePreviewIndex + 1))}
            >{t('下一步')}</button>
          </div>
        </fieldset>

        <fieldset className="ln-canvas-ai-section" data-testid="canvas-teach-trial">
          <legend>{t('手动试跑（真实引导）')}</legend>
          <p className="ln-canvas-ai-hint" role="note">{t('不是自动运行：不会执行命令、操作界面或上传。请你在外部自行照步骤操作，再逐步核对并确认通过或失败。')}</p>
          <p className="ln-canvas-ai-hint">{t('已确认 {0} / {1} 步；改稿或切换画板后，已记录的试跑结果会失效并需重新验证。', trialConfirmed, trialViews.length)}</p>
          {trialViews.length === 0 && <p className="ln-canvas-ai-hint">{t('还没有可试跑的步骤。')}</p>}
          {draft.steps.map((step, index) => {
            const view = trialViews[index] ?? { stepId: step.id, status: 'pending' as const, note: '' }
            const statusLabel = view.status === 'passed' ? t('已通过') : view.status === 'failed' ? t('未通过') : t('待确认')
            return <fieldset key={step.id} className="ln-canvas-ai-section" data-teach-trial-step={step.id} data-trial-status={view.status}>
              <legend>{t('第 {0} 步试跑：{1}', index + 1, statusLabel)}</legend>
              <p className="ln-canvas-ai-hint"><strong>{step.title}</strong>{step.detail ? ` — ${step.detail}` : ''}</p>
              <div className="ln-canvas-form-actions">
                <button
                  type="button"
                  className="ln-canvas-quiet"
                  aria-label={uiAttribute('第 {0} 步标记通过', index + 1)}
                  aria-pressed={view.status === 'passed'}
                  onClick={() => setTrial(previous => recordTeachTrialStep(draft, previous, step.id, 'passed'))}
                >{t('标记通过')}</button>
                <button
                  type="button"
                  className="ln-canvas-quiet"
                  aria-label={uiAttribute('第 {0} 步标记失败', index + 1)}
                  aria-pressed={view.status === 'failed'}
                  onClick={() => setTrial(previous => recordTeachTrialStep(draft, previous, step.id, 'failed', view.note))}
                >{t('标记失败')}</button>
                <button
                  type="button"
                  className="ln-canvas-quiet"
                  disabled={view.status === 'pending'}
                  aria-label={uiAttribute('第 {0} 步重新验证', index + 1)}
                  onClick={() => setTrial(previous => reverifyTeachTrialStep(draft, previous, step.id))}
                >{t('重新验证')}</button>
              </div>
              {view.status === 'failed' && <label className="ln-canvas-field">
                <span>{t('失败说明')}</span>
                <textarea
                  aria-label={t('第 {0} 步失败说明', index + 1)}
                  value={view.note}
                  maxLength={600}
                  rows={2}
                  placeholder={uiAttribute('记录你看到的实际失败情况…')}
                  onChange={event => {
                    const value = event.currentTarget.value
                    setTrial(previous => setTeachTrialFailureNote(draft, previous, step.id, value))
                  }}
                />
              </label>}
            </fieldset>
          })}
          {trial && !trialCurrent && <p className="ln-canvas-ai-hint" role="alert">{t('试跑记录已失效：请重新逐步核对。')}</p>}
        </fieldset>

        <fieldset className="ln-canvas-ai-section" data-testid="canvas-teach-revision">
          <legend>{t('根据试跑修订（仅建议）')}</legend>
          <p className="ln-canvas-ai-hint" role="note">{t('选择失败的步骤，把试跑说明加入修订草稿。确认采纳前不会自动改稿或执行。')}</p>
          {failedSteps.length === 0
            ? <p className="ln-canvas-ai-hint">{t('标记步骤失败并填写说明后，可在这里预览修订。')}</p>
            : <div className="ln-canvas-ai-reference-actions" role="group" aria-label={uiAttribute('选择要修订的失败步骤')}>
              {failedSteps.map(view => {
                const step = draft.steps.find(item => item.id === view.stepId)
                if (!step) return null
                const pressed = revisionSelected.includes(view.stepId)
                return <button
                  key={view.stepId}
                  type="button"
                  className="ln-canvas-quiet"
                  aria-pressed={pressed}
                  data-teach-revision-step={view.stepId}
                  onClick={() => toggleRevisionStep(view.stepId)}
                >{t('第 {0} 步：{1}', ordinalOf(view.stepId), step.title || t('步骤'))}</button>
              })}
            </div>}
          {revisionList && revisionList.length > 0 && <div data-testid="canvas-teach-revision-preview">
            <p className="ln-canvas-ai-hint" role="status" aria-live="polite">{t('以下为待采纳建议，尚未修改草稿。')}</p>
            {revisionList.map(suggestion => {
              const ordinal = ordinalOf(suggestion.stepId)
              return <fieldset key={suggestion.stepId} className="ln-canvas-ai-section" data-teach-revision-proposal={suggestion.stepId}>
                <legend>{t('第 {0} 步建议', ordinal)}</legend>
                <p className="ln-canvas-ai-hint"><strong>{suggestion.originalTitle}</strong></p>
                <p className="ln-canvas-ai-hint">{t('原说明：{0}', suggestion.originalDetail || t('（空）'))}</p>
                {suggestion.proposedDetail === suggestion.originalDetail && <p className="ln-canvas-ai-hint" role="status">
                  {t('原说明已接近长度上限，未自动追加。请手动合并以下反馈：{0}', suggestion.note)}
                </p>}
                <label className="ln-canvas-field">
                  <span>{t('建议说明（可编辑）')}</span>
                  <textarea
                    aria-label={t('第 {0} 步修订建议说明', ordinal)}
                    value={suggestion.proposedDetail}
                    maxLength={CANVAS_TEACHING_MAX_STEP_DETAIL}
                    rows={3}
                    onChange={event => {
                      const value = event.currentTarget.value
                      setRevisionError(null)
                      setRevisionList(current => current?.map(item => item.stepId === suggestion.stepId
                        ? updateTeachRevisionDetail(item, value) : item) ?? null)
                    }}
                  />
                </label>
              </fieldset>
            })}
          </div>}
          {revisionError && <p className="ln-canvas-ai-hint" role="alert">{
            revisionError === 'credential' ? t('失败说明疑似包含凭据，已阻止带入建议；请移除后重试。')
              : revisionError === 'stale' ? t('试跑记录或建议已过时，请重新核对后再提炼。')
              : revisionError === 'board' ? t('建议与当前画板不一致，已阻止改稿。')
              : revisionError === 'unchanged' ? t('建议未改变当前步骤，未修改草稿。')
              : t('没有可用的失败说明或未选择失败步骤，未修改草稿。')
          }</p>}
          <div className="ln-canvas-form-actions">
            <button
              type="button"
              className="ln-canvas-quiet"
              disabled={!trialCurrent || revisionSelected.length === 0}
              aria-label={uiAttribute('预览试跑修订建议')}
              onClick={previewRevision}
            >{t('预览修订建议')}</button>
            <button
              type="button"
              className="ln-canvas-primary"
              disabled={!revisionList || revisionList.length === 0}
              aria-label={uiAttribute('采纳修订建议')}
              onClick={adoptRevision}
            >{t('采纳修订')}</button>
          </div>
        </fieldset>

        {repracticeCurrent && repracticeViews.length > 0 && <fieldset className="ln-canvas-ai-section" data-testid="canvas-teach-repractice">
          <legend>{t('本次修订复练')}</legend>
          <p className="ln-canvas-ai-hint" role="note">{t('只复练本次采纳修订修改的步骤；未复验的步骤保持未确认，不会自动标为通过或自动执行。失败后可再次走修订流程。')}</p>
          {!repracticeActive
            ? <>
              <div data-testid="canvas-teach-repractice-targets">
                {repracticeViews.map(view => {
                  const step = draft.steps.find(item => item.id === view.stepId)
                  if (!step) return null
                  const statusLabel = view.status === 'passed' ? t('已通过') : view.status === 'failed' ? t('未通过') : t('待确认')
                  return <p key={view.stepId} className="ln-canvas-ai-hint" data-repractice-target-step={view.stepId} data-repractice-target-status={view.status}>
                    <strong>{t('第 {0} 步：{1}', ordinalOf(view.stepId), step.title || t('步骤'))}</strong>
                    {' · '}{statusLabel}
                  </p>
                })}
              </div>
              <div className="ln-canvas-form-actions">
                <button
                  type="button"
                  className="ln-canvas-primary"
                  aria-label={uiAttribute('复练修改步骤')}
                  onClick={() => setRepracticeActive(true)}
                >{t('复练修改步骤')}</button>
              </div>
            </>
            : <>
              <p className="ln-canvas-ai-hint" role="status" aria-live="polite">{t('已确认 {0} / {1} 步', repracticeConfirmed, repracticeViews.length)}</p>
              {repracticeViews.map(view => {
                const step = draft.steps.find(item => item.id === view.stepId)
                if (!step) return null
                const ordinal = ordinalOf(view.stepId)
                const statusLabel = view.status === 'passed' ? t('已通过') : view.status === 'failed' ? t('未通过') : t('待确认')
                return <fieldset key={view.stepId} className="ln-canvas-ai-section" data-repractice-step={view.stepId} data-repractice-status={view.status}>
                  <legend>{t('第 {0} 步复练：{1}', ordinal, statusLabel)}</legend>
                  <p className="ln-canvas-ai-hint"><strong>{step.title}</strong>{step.detail ? ` — ${step.detail}` : ''}</p>
                  <div className="ln-canvas-form-actions">
                    <button
                      type="button"
                      className="ln-canvas-quiet"
                      aria-label={uiAttribute('复练第 {0} 步标记通过', ordinal)}
                      aria-pressed={view.status === 'passed'}
                      onClick={() => setTrial(previous => recordTeachTrialStep(draft, previous, view.stepId, 'passed'))}
                    >{t('标记通过')}</button>
                    <button
                      type="button"
                      className="ln-canvas-quiet"
                      aria-label={uiAttribute('复练第 {0} 步标记失败', ordinal)}
                      aria-pressed={view.status === 'failed'}
                      onClick={() => setTrial(previous => recordTeachTrialStep(draft, previous, view.stepId, 'failed', view.note))}
                    >{t('标记失败')}</button>
                    <button
                      type="button"
                      className="ln-canvas-quiet"
                      disabled={view.status === 'pending'}
                      aria-label={uiAttribute('复练第 {0} 步重新验证', ordinal)}
                      onClick={() => setTrial(previous => reverifyTeachTrialStep(draft, previous, view.stepId))}
                    >{t('重新验证')}</button>
                  </div>
                  {view.status === 'failed' && <label className="ln-canvas-field">
                    <span>{t('失败说明')}</span>
                    <textarea
                      aria-label={t('复练第 {0} 步失败说明', ordinal)}
                      value={view.note}
                      maxLength={CANVAS_TEACHING_MAX_FAILURE_NOTE}
                      rows={2}
                      placeholder={uiAttribute('记录你看到的实际失败情况…')}
                      onChange={event => {
                        const value = event.currentTarget.value
                        setTrial(previous => setTeachTrialFailureNote(draft, previous, view.stepId, value))
                      }}
                    />
                  </label>}
                </fieldset>
              })}
              <div className="ln-canvas-form-actions">
                <button
                  type="button"
                  className="ln-canvas-quiet"
                  aria-label={uiAttribute('退出复练')}
                  onClick={() => setRepracticeActive(false)}
                >{t('退出复练')}</button>
              </div>
            </>}
        </fieldset>}

        {exportStatus === 'failed' && <p className="ln-canvas-ai-hint" role="alert">{t('导出失败，请重试')}</p>}
        {exportStatus === 'requested' && <p className="ln-canvas-ai-hint" role="status" aria-live="polite">
          {t('已请求导出 SKILL.md 草稿及手动试跑核对记录：未保存到技能库，未授予权限，也不会自动执行。')}
        </p>}
        <footer className="ln-canvas-form-actions">
          <button type="button" className="ln-canvas-quiet" onClick={closeTeaching}>{t('关闭')}</button>
          <button
            type="button"
            className="ln-canvas-primary"
            disabled={previewEntries.length === 0}
            aria-label={uiAttribute('导出 SKILL.md 草稿')}
            onClick={() => setConfirmOpen(true)}
          >{t('导出 SKILL.md')}</button>
        </footer>
      </div>
    </SurfaceDialog>
    <ConfirmDialog
      open={confirmOpen}
      theme={theme}
      title={t('确认导出 SKILL.md 草稿')}
      description={t('只会下载这份草稿及实际手动确认的试跑核对记录（未确认或已失效的步骤会如实标注）：不保存到技能库、不授予权限、不会自动执行，也不包含图片或整板内容。')}
      confirmLabel={t('确认导出')}
      cancelLabel={t('取消')}
      onCancel={() => setConfirmOpen(false)}
      onConfirm={confirmExport}
    />
  </>
}
