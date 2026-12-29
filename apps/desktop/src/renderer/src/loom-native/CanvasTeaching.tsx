import { useEffect, useMemo, useRef, useState } from 'react'
import type { CanvasBoard } from './infinite-canvas-model'
import { uiAttribute, useUiText } from '../interface-language'
import { ConfirmDialog, SurfaceDialog } from './Controls'
import { VoiceDraft } from './VoiceDraft'
import {
  CANVAS_TEACHING_MAX_DESCRIPTION,
  CANVAS_TEACHING_MAX_NARRATION,
  CANVAS_TEACHING_MAX_STEP_DETAIL,
  CANVAS_TEACHING_MAX_STEP_TITLE,
  CANVAS_TEACHING_MAX_TITLE,
  CANVAS_TEACHING_SKILL_FILE,
  addCustomTeachStep,
  addTeachCandidate,
  appendTeachNarration,
  canvasTeachCandidates,
  canvasTeachImageCount,
  createTeachDraft,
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
  teachTrialStepViews,
  undoTeachHistory,
  updateTeachStep,
  type TeachCandidate,
  type TeachHistory,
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
  const boardIdRef = useRef(board.id)

  useEffect(() => {
    if (boardIdRef.current === board.id) return
    boardIdRef.current = board.id
    setHistory(startTeachHistory(initialDraft))
    setPreviewIndex(0)
    setConfirmOpen(false)
    setExportStatus(null)
    setTrial(null)
  }, [board.id, initialDraft])

  const activeHistory = history.present.boardId === board.id ? history : startTeachHistory(initialDraft)
  const apply = (mutate: (current: TeachHistory) => TeachHistory): void => {
    setHistory(previous => mutate(previous.present.boardId === board.id ? previous : startTeachHistory(initialDraft)))
  }
  const draft = activeHistory.present
  // Any draft edit (including step changes) invalidates manual trial confirmations.
  useEffect(() => {
    setTrial(null)
  }, [draft])
  const trialCurrent = isTeachTrialCurrent(draft, trial)
  const trialViews = useMemo(() => teachTrialStepViews(draft, trial), [draft, trial])
  const trialConfirmed = trialViews.filter(view => view.status !== 'pending').length
  const previewEntries = useMemo(() => teachPreviewEntries(draft), [draft])
  const safePreviewIndex = previewEntries.length === 0 ? 0 : Math.min(previewIndex, previewEntries.length - 1)
  const previewEntry = previewEntries[safePreviewIndex] ?? null

  const toggleCandidate = (candidate: TeachCandidate): void => {
    apply(current => current.present.steps.some(step => step.sourceId === candidate.id)
      ? removeTeachCandidate(current, candidate.id)
      : addTeachCandidate(current, candidate))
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

  if (!open) return null

  return <>
    <SurfaceDialog
      open
      theme={theme}
      title={t('画布技能教学')}
      description={t('把明确选择的画布步骤、箭头和口述整理成可编辑、可预演的 SKILL.md 草稿。')}
      onClose={onClose}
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
                  onChange={event => setTrial(previous => setTeachTrialFailureNote(draft, previous, step.id, event.target.value))}
                />
              </label>}
            </fieldset>
          })}
          {trial && !trialCurrent && <p className="ln-canvas-ai-hint" role="alert">{t('试跑记录已失效：请重新逐步核对。')}</p>}
        </fieldset>

        {exportStatus === 'failed' && <p className="ln-canvas-ai-hint" role="alert">{t('导出失败，请重试')}</p>}
        {exportStatus === 'requested' && <p className="ln-canvas-ai-hint" role="status" aria-live="polite">
          {t('已请求导出 SKILL.md 草稿及手动试跑核对记录：未保存到技能库，未授予权限，也不会自动执行。')}
        </p>}
        <footer className="ln-canvas-form-actions">
          <button type="button" className="ln-canvas-quiet" onClick={onClose}>{t('关闭')}</button>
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
