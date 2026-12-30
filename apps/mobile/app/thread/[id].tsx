import { useLocalSearchParams, useRouter } from 'expo-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  // The answer field of a Pi question is the same control under another name: the thread's
  // own composer must stay the first text field rendered from this file, which
  // apps/mobile/e2e/ios-screenshots.test.mjs:1105-1111 pins.
  TextInput as PiAnswerInput,
  View
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { mergeThreadMessages } from '../../src/loom/thread-state.mjs'
import { readThreadActivity, type ThreadActivity } from '../../src/loom/activity-summary.mjs'
import {
  LoomCommandUnconfirmed,
  LoomProtocolError,
  approvalParams,
  newCommandId,
  piQuestionBlocked,
  piQuestionKey,
  piQuestionUnavailable,
  readPiQuestions,
  sendMessageParams
} from '../../src/loom/client.mjs'
import {
  describeError,
  isSessionLost,
  readApprovalOutcome,
  readMessagePage,
  readSendOutcome,
  readThreadView,
  useLoomSession,
  type ApprovalCard,
  type ApprovalOption,
  type PendingCommand,
  type ThreadView
} from '../../src/ui/session-context'
import { useLoomTheme, type LoomTheme } from '../../src/ui/theme'

function clock(iso: string): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ''
  try {
    return at.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  } catch {
    return at.toISOString().slice(11, 16)
  }
}

/** One Pi dialog as the Host lists it, already verified by `readPiQuestions`. */
interface PiQuestionView {
  threadId: string
  agentRunId: string
  executionEpoch: number
  hostInstanceId: string
  agentId: string | null
  status: string
  request: {
    id: string
    /** `'select' | 'input' | 'editor' | 'confirm'`. */
    method: string
    title: string
    options: string[]
    message: string | null
    placeholder: string | null
    prefill: string | null
  }
}

/** The three answer shapes a Pi dialog accepts, as the desktop sends them. */
type PiQuestionAnswer = { value: string } | { confirmed: boolean } | { cancelled: true }

interface PendingNoticeProps {
  item: PendingCommand
  theme: LoomTheme
  confirming: boolean
  onCheck: () => void
  onClear: () => void
  onAskDismiss: () => void
  onCancel: () => void
  onForget: () => void
}

/**
 * One unsettled write. The only way out of `unconfirmed` is asking the Host about
 * the exact command, or the warned dismiss that hands the command id to
 * `client.forgetUnconfirmed`. `recorded`/`error` are plain clears.
 */
function PendingNotice({ item, theme, confirming, onCheck, onClear, onAskDismiss, onCancel, onForget }: PendingNoticeProps) {
  const title =
    item.state === 'sending'
      ? item.kind === 'send'
        ? 'Sending this message…'
        : 'Sending this decision…'
      : item.state === 'recorded'
        ? item.kind === 'send'
          ? 'The Host recorded this message'
          : 'The Host recorded this decision'
        : item.state === 'error'
          ? item.kind === 'send'
            ? 'A message was recorded and refused'
            : 'A decision was recorded and refused'
          : item.kind === 'send'
            ? 'An earlier message is unconfirmed'
            : 'A decision is unconfirmed'
  const body =
    item.note ??
    (item.state === 'sending'
      ? 'Waiting for the Host to answer this exact command. Nothing else can be written here until it does.'
      : item.state === 'checking'
        ? 'Asking the Host about this exact command…'
        : 'The Host did not confirm this write. It may or may not have been recorded.')
  const accent = item.state === 'error' ? theme.colors.danger : theme.colors.border
  return (
    <View style={[styles.pending, { backgroundColor: theme.colors.card, borderColor: accent, borderRadius: theme.radius.surface }]}>
      <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta, letterSpacing: 0.6 }}>
        {item.state === 'sending'
          ? item.kind === 'send'
            ? 'SENDING MESSAGE'
            : 'SENDING DECISION'
          : item.kind === 'send'
            ? 'UNCONFIRMED MESSAGE'
            : 'UNCONFIRMED DECISION'}
      </Text>
      <Text style={{ color: theme.colors.text, fontSize: theme.text.body, fontWeight: '600' }}>{title}</Text>
      <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>{body}</Text>
      {confirming ? (
        <View style={styles.pendingBlock}>
          <Text style={{ color: theme.colors.danger, fontSize: theme.text.meta }}>
            Forget this record only if you accept that the Host may already have recorded the write. Nothing is undone on the Host; this app
            just stops tracking the command.
          </Text>
          <View style={styles.pendingActions}>
            <Pressable onPress={onCancel} accessibilityRole="button" style={[styles.pendingButton, { borderColor: theme.colors.border }]}>
              <Text style={{ color: theme.colors.text, fontSize: theme.text.meta }}>Keep tracking</Text>
            </Pressable>
            <Pressable onPress={onForget} accessibilityRole="button" style={[styles.pendingButton, { borderColor: theme.colors.danger }]}>
              <Text style={{ color: theme.colors.danger, fontSize: theme.text.meta }}>Forget anyway</Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <View style={styles.pendingActions}>
          {item.state === 'sending' || item.state === 'checking' ? <ActivityIndicator color={theme.colors.muted} /> : null}
          {item.state === 'unconfirmed' || item.state === 'error' ? (
            <Pressable onPress={onCheck} accessibilityRole="button" style={[styles.pendingButton, { borderColor: theme.colors.border }]}>
              <Text style={{ color: theme.colors.text, fontSize: theme.text.meta }}>Check status</Text>
            </Pressable>
          ) : null}
          {item.state === 'unconfirmed' || item.state === 'checking' ? (
            <Pressable onPress={onAskDismiss} accessibilityRole="button" style={[styles.pendingButton, { borderColor: theme.colors.border }]}>
              <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>Dismiss…</Text>
            </Pressable>
          ) : null}
          {item.state === 'recorded' || item.state === 'error' ? (
            <Pressable onPress={onClear} accessibilityRole="button" style={[styles.pendingButton, { borderColor: theme.colors.border }]}>
              <Text style={{ color: theme.colors.text, fontSize: theme.text.meta }}>Clear</Text>
            </Pressable>
          ) : null}
        </View>
      )}
    </View>
  )
}

/**
 * One thread: the Host's own projection, a composer, and the pending approval
 * cards Core is waiting on. Active work is read from the same projection but is
 * optional: a missing/old `agentRuns` never clears messages, approvals or the
 * composer. Every write is a fresh UUID v4 command id and is never replayed
 * automatically — an unknown write is held by its key until the user asks the
 * Host what happened to it.
 */
export default function ThreadScreen() {
  const params = useLocalSearchParams<{ id?: string }>()
  const threadId = typeof params.id === 'string' ? params.id : ''
  const session = useLoomSession()
  const theme = useLoomTheme()
  const insets = useSafeAreaInsets()
  const router = useRouter()

  const [view, setView] = useState<ThreadView | null>(null)
  const [liveView, setLiveView] = useState(false)
  const [activity, setActivity] = useState<ThreadActivity | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [deciding, setDeciding] = useState<string | null>(null)
  const [olderAvailable, setOlderAvailable] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [confirmDismiss, setConfirmDismiss] = useState<string | null>(null)
  const [questions, setQuestions] = useState<PiQuestionView[]>([])
  const [questionsError, setQuestionsError] = useState<string | null>(null)
  const [answering, setAnswering] = useState<string | null>(null)
  const [answers, setAnswers] = useState<Record<string, string>>({})

  const { client, generation, revision, connectionState, reportSessionLost } = session
  const live = connectionState === 'live'
  const liveRef = useRef(live)
  liveRef.current = live
  const revisionRef = useRef(revision)
  const questionsRevisionRef = useRef(revision)
  const loadScopeRef = useRef(0)

  // Synchronous locks: a second tap in the same frame never starts a second write.
  const sendLock = useRef(false)
  const decideLock = useRef<string | null>(null)
  // Serves one purpose: an await that began under an older session never publishes.
  const generationRef = useRef(generation)
  generationRef.current = generation
  // Only the newest read for this thread may publish; a late reply never wins.
  const loadTokenRef = useRef(0)
  const questionsTokenRef = useRef(0)
  const handledRecorded = useRef<Set<string>>(new Set())
  // Pi questions are single-use on the Host, so one answer at a time, and a key this
  // screen already settled is never offered or sent again.
  const answerLock = useRef<string | null>(null)
  const answeredQuestions = useRef<Set<string>>(new Set())
  const questionsRef = useRef<PiQuestionView[]>([])
  questionsRef.current = questions

  const sendKey = `send:${threadId}`
  const pendingForThread = session.pendingCommands.filter(item => item.threadId === threadId)
  const pendingSend = pendingForThread.find(item => item.kind === 'send') ?? null
  // Every unsettled decision on this thread, including one whose card the Host no
  // longer lists (already resolved, or outside the projection's coverage).
  const pendingApprovals = pendingForThread.filter(item => item.kind === 'approval')

  const fetchThread = useCallback(
    async (mode: 'initial' | 'refresh') => {
      if (client === null || threadId === '') {
        setView(null)
        setLiveView(false)
        setActivity(null)
        setLoading(false)
        setRefreshing(false)
        return
      }
      const token = ++loadTokenRef.current
      const startedAt = generationRef.current
      const current = () => generationRef.current === startedAt && token === loadTokenRef.current
      if (mode === 'refresh') setRefreshing(true)
      try {
        // `threads.open` needs the trace id the Host logs; `newCommandId` is the UUID v4 source.
        const raw = await client.openThread({ threadId, traceId: newCommandId() })
        if (!current()) return
        const read = readThreadView(raw)
        if (read.ok) {
          if (read.value.id !== threadId) {
            // Only a reply for another thread is rejected outright.
            setView(null)
            setLiveView(false)
            setActivity(null)
            setError('The Host answered for a different thread.')
            return
          }
          // Activity is optional for viewing: a missing/old agentRuns field or an
          // unreadable activity shape never clears messages, approvals or composer.
          const activityRead = readThreadActivity(raw)
          const activityKnown = activityRead.ok && activityRead.value.threadId === threadId
          setView(read.value)
          setLiveView(liveRef.current)
          setActivity(liveRef.current && activityKnown ? activityRead.value : null)
          setError(null)
          setOlderAvailable(read.value.messages.length > 0)
        } else {
          setView(null)
          setLiveView(false)
          setActivity(null)
          setError(read.error)
        }
      } catch (failure) {
        if (!current()) return
        if (isSessionLost(failure)) {
          reportSessionLost(describeError(failure, 'The session has ended. Sign in again.'))
          return
        }
        setView(null)
        setLiveView(false)
        setActivity(null)
        setError(describeError(failure, 'This thread could not be read.'))
      } finally {
        if (current()) {
          setLoading(false)
          setRefreshing(false)
        }
      }
    },
    [client, threadId, reportSessionLost]
  )

  // One read in flight at a time: requests arriving during it are coalesced into
  // a single follow-up instead of starting parallel openThread calls.
  const fetchThreadRef = useRef(fetchThread)
  fetchThreadRef.current = fetchThread
  const inFlightRef = useRef<Promise<void> | null>(null)
  const queuedRef = useRef<Promise<void> | null>(null)
  const load = useCallback((mode: 'initial' | 'refresh'): Promise<void> => {
    function start(nextMode: 'initial' | 'refresh'): Promise<void> {
      if (inFlightRef.current !== null) {
        const existing = queuedRef.current
        if (existing !== null) return existing
        const previous = inFlightRef.current
        const scope = loadScopeRef.current
        let queued: Promise<void> | null = null
        const after = (): Promise<void> => {
          if (queuedRef.current === queued) queuedRef.current = null
          if (scope !== loadScopeRef.current) return Promise.resolve()
          return start('refresh')
        }
        queued = previous.then(after, after)
        queuedRef.current = queued
        return queued
      }
      const run = fetchThread(nextMode)
      inFlightRef.current = run
      const scope = loadScopeRef.current
      const clear = () => {
        if (scope === loadScopeRef.current && inFlightRef.current === run) inFlightRef.current = null
      }
      void run.then(clear, clear)
      return run
    }
    return start(mode)
  }, [fetchThread])

  // A different thread or account never keeps another projection or activity.
  useEffect(() => {
    loadTokenRef.current += 1
    questionsTokenRef.current += 1
    loadScopeRef.current += 1
    inFlightRef.current = null
    queuedRef.current = null
    setView(null)
    setLiveView(false)
    setActivity(null)
    setError(null)
    setOlderAvailable(false)
    setQuestions([])
    setQuestionsError(null)
  }, [threadId, generation])

  useEffect(() => {
    void load('initial')
  }, [load, generation])

  // Only a confirmed Host invalidation (session.revision) re-reads the projection.
  // Connection transitions never add a second read.
  useEffect(() => {
    if (revision === revisionRef.current) return
    revisionRef.current = revision
    void load('refresh')
  }, [revision, load])

  // Disconnected is not live: drop live-only facts so stale work/approvals are hidden at once.
  useEffect(() => {
    if (!live) {
      setLiveView(false)
      setActivity(null)
    }
  }, [live])

  /**
   * The Pi dialogs the Host is waiting on for this thread. Read on open, on every Host
   * invalidation (`session.revision`, which the Host's own Pi-dialog change event also
   * causes) and after an answer — no timer is invented here. The Host's pending list is the
   * only authority for what may still be answered, so a question it no longer lists is
   * dropped rather than left tappable.
   */
  const loadQuestions = useCallback(async () => {
    if (client === null || threadId === '') return
    const token = ++questionsTokenRef.current
    const startedAt = generationRef.current
    const current = () => generationRef.current === startedAt && token === questionsTokenRef.current
    try {
      const verified = readPiQuestions(await client.listPiQuestions(threadId), threadId) as
        | { ok: true; value: PiQuestionView[] }
        | { ok: false; error: string }
      if (!current()) return
      if (!verified.ok) {
        setQuestions([])
        setQuestionsError(verified.error)
        return
      }
      // A question this screen already answered is never offered again, even when a late
      // listing still carries it.
      setQuestions(verified.value.filter(item => !answeredQuestions.current.has(piQuestionKey(item))))
      setQuestionsError(null)
    } catch (failure) {
      if (!current()) return
      if (isSessionLost(failure)) {
        reportSessionLost(describeError(failure, 'The session has ended. Sign in again.'))
        return
      }
      // An unreadable list is not an empty one: nothing here is answerable until it reads.
      setQuestions([])
      setQuestionsError(describeError(failure, 'Questions waiting for an answer could not be read.'))
    }
  }, [client, threadId, reportSessionLost])

  useEffect(() => {
    void loadQuestions()
  }, [loadQuestions, generation])

  useEffect(() => {
    if (revision === questionsRevisionRef.current) return
    questionsRevisionRef.current = revision
    void loadQuestions()
  }, [revision, loadQuestions])

  // A pending send still owns the text it was composed from; give it back once,
  // and only into an empty composer so a later edit is never overwritten.
  const restoredDraft = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (pendingSend === null || pendingSend.draft === null) return
    if (restoredDraft.current.has(pendingSend.commandId)) return
    restoredDraft.current.add(pendingSend.commandId)
    const held = pendingSend.draft as string
    setDraft(current => (current === '' ? held : current))
  }, [pendingSend])

  // A recorded receipt moves Host truth: re-read, and stop holding the sent text.
  useEffect(() => {
    for (const item of pendingForThread) {
      if (item.state !== 'recorded') continue
      if (handledRecorded.current.has(item.commandId)) continue
      handledRecorded.current.add(item.commandId)
      if (item.kind === 'send' && item.draft !== null) {
        setDraft(current => (current.trim() === (item.draft as string).trim() ? '' : current))
      }
      void load('refresh')
    }
  }, [pendingForThread, load])

  async function send() {
    if (client === null) return
    const content = draft
    if (content.trim() === '') return
    // Id and params are built and validated before any lock or reservation exists.
    const commandId = newCommandId()
    let params: Record<string, unknown>
    try {
      params = sendMessageParams({ commandId, threadId, content }) as Record<string, unknown>
    } catch (failure) {
      setNote(describeError(failure, 'This message could not be composed.'))
      return
    }
    if (sendLock.current) return
    const held = session.findPending(sendKey)
    if (held !== null) {
      setNote(
        held.state === 'sending'
          ? 'This message is still being sent. Wait for the Host to answer it.'
          : 'An earlier message in this thread is not confirmed yet. Check its status before writing again.'
      )
      return
    }
    // Reservation inserted synchronously, before the first await: a remount or a
    // second tap in this tick sees it and is refused.
    if (!session.beginCommand({ kind: 'send', commandId, operation: 'thread.messages.send', params, threadId, draft: content })) {
      setNote('This message is already being sent.')
      return
    }
    sendLock.current = true
    setSending(true)
    setNote(null)
    const startedAt = session.generation
    try {
      const raw = await client.sendMessage(params)
      if (generationRef.current !== startedAt) return
      const outcome = readSendOutcome(raw)
      if (outcome.ok) {
        session.settleCommand({ key: sendKey, commandId, outcome: 'confirmed' })
        setDraft('')
        // A public message write is confirmed by the Host invalidation; no second read here.
        return
      }
      if (outcome.final) {
        // The Host answered and said no: nothing is left to track.
        session.settleCommand({ key: sendKey, commandId, outcome: 'rejected' })
      } else {
        session.settleCommand({ key: sendKey, commandId, outcome: 'ambiguous', note: outcome.error })
      }
      setNote(outcome.error)
    } catch (failure) {
      if (generationRef.current !== startedAt) return
      if (isSessionLost(failure)) {
        // Session loss clears every reservation of this session inside the provider.
        session.reportSessionLost(describeError(failure, 'The session has ended. Sign in again.'))
        return
      }
      if (failure instanceof LoomCommandUnconfirmed) {
        session.settleCommand({ key: sendKey, commandId, outcome: 'ambiguous', note: failure.message })
        setNote(`${failure.message} The text is kept; check this message's status before sending again.`)
        return
      }
      // Anything else never reached the Host (bad payload, unreachable session), so the key frees.
      session.settleCommand({ key: sendKey, commandId, outcome: 'rejected' })
      setNote(describeError(failure, 'This message was not sent. The text is kept.'))
    } finally {
      sendLock.current = false
      if (generationRef.current === startedAt) setSending(false)
    }
  }

  async function decide(card: ApprovalCard, option: ApprovalOption) {
    if (client === null) return
    // A decision needs the revision it was read at, and only a real one.
    if (!Number.isSafeInteger(card.version) || card.version < 1) {
      setNote('This approval came without a usable version. Refresh the thread before deciding.')
      return
    }
    // Only an option this request actually offered can be sent.
    if (!card.options.some(offered => offered.optionId === option.optionId)) {
      setNote('That option is no longer part of this request. Refresh the thread.')
      return
    }
    const key = `approval:${threadId}:${card.id}`
    const commandId = newCommandId()
    let params: Record<string, unknown>
    try {
      params = approvalParams({
        commandId,
        threadId,
        approvalId: card.id,
        expectedVersion: card.version,
        optionId: option.optionId,
        reason: `Chose "${option.label}" in the LOOM mobile app.`
      }) as Record<string, unknown>
    } catch (failure) {
      setNote(describeError(failure, 'This decision could not be composed.'))
      return
    }
    if (decideLock.current !== null) return
    const held = session.findPending(key)
    if (held !== null) {
      setNote(
        held.state === 'sending'
          ? 'This decision is still being sent. Wait for the Host to answer it.'
          : 'This decision is not confirmed yet. Check its status before deciding again.'
      )
      return
    }
    if (!session.beginCommand({ kind: 'approval', commandId, operation: 'action.approvals.resolve', params, threadId, approvalId: card.id })) {
      setNote('This decision is already being sent.')
      return
    }
    decideLock.current = option.optionId
    setDeciding(option.optionId)
    setNote(null)
    const startedAt = session.generation
    try {
      const raw = await client.resolveApproval(params)
      if (generationRef.current !== startedAt) return
      const outcome = readApprovalOutcome(raw)
      if (outcome.ok) {
        session.settleCommand({ key, commandId, outcome: 'confirmed' })
        await load('refresh')
        return
      }
      if (outcome.final) {
        // Applied without a readable receipt, or refused for good: the Host
        // answered, so the decision is never offered again — re-read Host truth.
        session.settleCommand({ key, commandId, outcome: 'rejected' })
        await load('refresh')
        setNote(outcome.error)
        return
      }
      session.settleCommand({ key, commandId, outcome: 'ambiguous', note: outcome.error })
      setNote(outcome.error)
    } catch (failure) {
      if (generationRef.current !== startedAt) return
      if (isSessionLost(failure)) {
        session.reportSessionLost(describeError(failure, 'The session has ended. Sign in again.'))
        return
      }
      if (failure instanceof LoomCommandUnconfirmed) {
        session.settleCommand({ key, commandId, outcome: 'ambiguous', note: failure.message })
        setNote(`${failure.message} Check this decision's status before deciding again.`)
        return
      }
      session.settleCommand({ key, commandId, outcome: 'rejected' })
      setNote(describeError(failure, 'This decision was not recorded.'))
    } finally {
      decideLock.current = null
      if (generationRef.current === startedAt) setDeciding(null)
    }
  }

  /**
   * Answer one Pi question. `piQuestionBlocked` refuses an expired, closed, already-answered
   * or no-longer-listed question before anything is composed, and only one answer is in
   * flight at a time. A dialog is single-use on the Host, so an answer the Host cannot
   * confirm is dropped and never replayed — the reference's deterministic answer id
   * (use-factory-questions.ts:56-63) has no wire counterpart here, and not sending twice is
   * what keeps one dialog from being answered twice.
   */
  async function answerQuestion(question: PiQuestionView, response: PiQuestionAnswer) {
    if (client === null) return
    if (answerLock.current !== null) return
    const key: string = piQuestionKey(question)
    const blocked: string | null = piQuestionBlocked(question, {
      listed: questionsRef.current,
      settled: Array.from(answeredQuestions.current)
    })
    if (blocked !== null) {
      setNote(blocked)
      // Nothing on the Host can still be waiting for this card, so stop showing it.
      setQuestions(current => current.filter(item => piQuestionKey(item) !== key))
      return
    }
    answerLock.current = key
    setAnswering(key)
    setNote(null)
    const startedAt = session.generation
    try {
      await client.respondPiQuestion(question, response)
      if (generationRef.current !== startedAt) return
      answeredQuestions.current.add(key)
      setQuestions(current => current.filter(item => piQuestionKey(item) !== key))
      setNote('Your answer was sent.')
      void loadQuestions()
    } catch (failure) {
      if (generationRef.current !== startedAt) return
      if (isSessionLost(failure)) {
        session.reportSessionLost(describeError(failure, 'The session has ended. Sign in again.'))
        return
      }
      if (failure instanceof LoomProtocolError) {
        // Nothing left this app: the card stays exactly as it was.
        setNote(describeError(failure, 'This answer could not be composed.'))
        return
      }
      // The Host answered and said no (the dialog expired, was already consumed, or this
      // account may not answer it), or the wire broke: never resend this answer. The card is
      // dropped now and the Host's own list decides whether it comes back.
      setQuestions(current => current.filter(item => piQuestionKey(item) !== key))
      setNote(describeError(failure, 'The Host did not confirm this answer. Nothing was resent.'))
      void loadQuestions()
    } finally {
      answerLock.current = null
      if (generationRef.current === startedAt) setAnswering(null)
    }
  }

  async function loadOlder() {
    if (client === null || view === null || loadingOlder) return
    const oldest = view.messages[0]
    if (oldest === undefined) return
    const startedAt = generationRef.current
    setLoadingOlder(true)
    setNote(null)
    try {
      const raw = await client.getMessages({
        threadId,
        beforeSequence: oldest.sequence,
        throughGlobalSequence: view.throughGlobalSequence,
        limit: 50
      })
      if (generationRef.current !== startedAt) return
      const page = readMessagePage(raw)
      if (!page.ok) {
        setNote(page.error)
        return
      }
      // A page belongs to the snapshot that requested it. A refresh wins the race.
      setView(current => current !== view ? current : {
        ...current,
        messages: mergeThreadMessages(page.value.messages, current.messages) as ThreadView['messages'],
        throughGlobalSequence: page.value.throughGlobalSequence
      })
      setOlderAvailable(page.value.hasMore)
    } catch (failure) {
      if (generationRef.current !== startedAt) return
      if (isSessionLost(failure)) {
        session.reportSessionLost(describeError(failure, 'The session has ended. Sign in again.'))
        return
      }
      setNote(describeError(failure, 'Earlier messages could not be read.'))
    } finally {
      if (generationRef.current === startedAt) setLoadingOlder(false)
    }
  }

  function notice(item: PendingCommand) {
    return {
      item,
      theme,
      confirming: confirmDismiss === item.key,
      onCheck: () => {
        void session.checkPending(item.key)
      },
      onClear: () => {
        setConfirmDismiss(null)
        session.dismissPending(item.key)
      },
      onAskDismiss: () => setConfirmDismiss(item.key),
      onCancel: () => setConfirmDismiss(null),
      onForget: () => {
        setConfirmDismiss(null)
        session.dismissPending(item.key)
      }
    }
  }

  if (threadId === '') {
    return (
      <View style={[styles.root, styles.center, { backgroundColor: theme.colors.background }]}>
        <Text style={{ color: theme.colors.danger, fontSize: theme.text.body }}>This route needs a thread id.</Text>
      </View>
    )
  }

  return (
    <KeyboardAvoidingView
      style={[styles.root, { backgroundColor: theme.colors.background }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <View style={[styles.header, { paddingTop: insets.top + theme.spacing.sm, borderBottomColor: theme.colors.border }]}>
        <Pressable
          onPress={() => router.back()}
          accessibilityRole="button"
          accessibilityLabel="Back"
          hitSlop={8}
          style={styles.back}
        >
          <Text style={{ color: theme.colors.accent, fontSize: theme.text.body }}>Back</Text>
        </Pressable>
        <Text testID="thread-title" onPress={Keyboard.dismiss} numberOfLines={1} style={{ color: theme.colors.text, fontSize: theme.text.body, fontWeight: '600', flex: 1, textAlign: 'center' }}>
          {view === null ? threadId : view.title}
        </Text>
        <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>{session.connectionState}</Text>
      </View>

      <ScrollView
        contentContainerStyle={[styles.timeline, { paddingBottom: theme.spacing.lg }]}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              void load('refresh')
            }}
            tintColor={theme.colors.muted}
          />
        }
      >
        {loading ? (
          <View style={styles.center}>
            <ActivityIndicator color={theme.colors.muted} />
          </View>
        ) : null}

        {error !== null ? (
          <View style={[styles.notice, { borderColor: theme.colors.danger, borderRadius: theme.radius.control }]}>
            <Text style={{ color: theme.colors.danger, fontSize: theme.text.meta }}>{error}</Text>
          </View>
        ) : null}

        {view !== null && olderAvailable ? (
          <Pressable
            onPress={() => {
              void loadOlder()
            }}
            disabled={loadingOlder}
            accessibilityRole="button"
            style={[styles.older, { borderColor: theme.colors.border, borderRadius: theme.radius.control }]}
          >
            <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>
              {loadingOlder ? 'Loading earlier messages…' : 'Load earlier messages'}
            </Text>
          </Pressable>
        ) : null}

        {view !== null && view.messages.length === 0 ? (
          <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta, textAlign: 'center', marginTop: 24 }}>
            This thread has no messages yet.
          </Text>
        ) : null}

        {view !== null
          ? view.messages.map(message => (
              <View key={message.id} style={styles.message}>
                <View style={styles.messageHead}>
                  <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>{message.authorLabel}</Text>
                  <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>{clock(message.createdAt)}</Text>
                </View>
                <View
                  style={[
                    styles.bubble,
                    { backgroundColor: theme.colors.bubble, borderColor: theme.colors.border, borderRadius: theme.radius.control }
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: theme.text.body, lineHeight: 21 }}>
                    {message.withdrawn ? 'This message was withdrawn.' : message.body}
                  </Text>
                </View>
              </View>
            ))
          : null}

        {live && activity !== null && activity.activeRuns.length > 0 ? (
          <View
            testID="thread-active-work"
            style={[styles.approval, { backgroundColor: theme.colors.card, borderColor: theme.colors.border, borderRadius: theme.radius.surface }]}
          >
            <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta, letterSpacing: 0.6 }}>ACTIVE WORK</Text>
            <Text style={{ color: theme.colors.text, fontSize: theme.text.body, fontWeight: '600' }}>
              {activity.activeRuns.length === 1
                ? 'One run is still in progress.'
                : `${activity.activeRuns.length} runs are still in progress.`}
            </Text>
            {activity.activeRuns.map(run => (
              <Text key={run.id} style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>
                {`${run.agentName ?? run.agentId ?? 'Active run'} · ${run.status}`}
              </Text>
            ))}
          </View>
        ) : null}

        {!live && view !== null ? (
          <View style={[styles.notice, { borderColor: theme.colors.border, borderRadius: theme.radius.control }]}>
            <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>
              Offline — active work and approvals are hidden until the Host reconnects.
            </Text>
          </View>
        ) : null}

        {live && view !== null && liveView && activity === null ? (
          <View style={[styles.notice, { borderColor: theme.colors.border, borderRadius: theme.radius.control }]}>
            <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>
              Active work could not be read; messages and approvals are still usable.
            </Text>
          </View>
        ) : null}

        {live && view !== null && !liveView ? (
          <View style={[styles.notice, { borderColor: theme.colors.border, borderRadius: theme.radius.control }]}>
            <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>
              Reconnected — pull to refresh to reload active work and approvals.
            </Text>
          </View>
        ) : null}

        {live && liveView && view !== null
          ? view.approvals.map(card => (
              <View
                key={card.id}
                style={[styles.approval, { backgroundColor: theme.colors.card, borderColor: theme.colors.border, borderRadius: theme.radius.surface }]}
              >
                <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta, letterSpacing: 0.6 }}>{card.actionKind.toUpperCase()}</Text>
                <Text style={{ color: theme.colors.text, fontSize: theme.text.body, fontWeight: '600' }}>{card.summary}</Text>
                {card.reason !== null ? (
                  <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>{card.reason}</Text>
                ) : null}
                {card.options.map(option => {
                  const destructive = option.kind === 'deny' || option.kind === 'cancel'
                  const busy = deciding === option.optionId
                  return (
                    <Pressable
                      key={option.optionId}
                      onPress={() => {
                        void decide(card, option)
                      }}
                      disabled={deciding !== null}
                      accessibilityRole="button"
                      accessibilityLabel={option.label}
                      style={[
                        styles.option,
                        {
                          borderColor: destructive ? theme.colors.danger : theme.colors.border,
                          borderRadius: theme.radius.control,
                          opacity: deciding === null || busy ? 1 : 0.5
                        }
                      ]}
                    >
                      <Text style={{ color: destructive ? theme.colors.danger : theme.colors.text, fontSize: theme.text.body, fontWeight: '600' }}>
                        {option.label}
                      </Text>
                      <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>{option.consequence}</Text>
                    </Pressable>
                  )
                })}
              </View>
            ))
          : null}

        {questionsError !== null ? (
          <View style={[styles.notice, { borderColor: theme.colors.border, borderRadius: theme.radius.control }]}>
            <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>{questionsError}</Text>
          </View>
        ) : null}

        {questions.map(question => {
          const key: string = piQuestionKey(question)
          const request = question.request
          const unavailable: string | null = piQuestionUnavailable(question.status)
          const busy = answering === key
          const blocked = busy || answering !== null || unavailable !== null
          const answer = answers[key] ?? request.prefill ?? ''
          const asking = request.method === 'input' || request.method === 'editor'
          return (
            <View
              key={key}
              testID={`question-${request.id}`}
              style={[styles.approval, { backgroundColor: theme.colors.card, borderColor: theme.colors.border, borderRadius: theme.radius.surface }]}
            >
              <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta, letterSpacing: 0.6 }}>WAITING FOR YOUR ANSWER</Text>
              <Text style={{ color: theme.colors.text, fontSize: theme.text.body, fontWeight: '600' }}>{request.title}</Text>
              {request.message !== null ? (
                <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta }}>{request.message}</Text>
              ) : null}
              {unavailable !== null ? (
                <Text style={{ color: theme.colors.danger, fontSize: theme.text.meta }}>{unavailable}</Text>
              ) : null}
              {asking && unavailable === null ? (
                <PiAnswerInput
                  testID={`question-input-${request.id}`}
                  value={answer}
                  onChangeText={next => setAnswers(current => ({ ...current, [key]: next }))}
                  placeholder={request.placeholder ?? ''}
                  placeholderTextColor={theme.colors.muted}
                  multiline={request.method === 'editor'}
                  editable={!busy}
                  style={[
                    styles.questionInput,
                    {
                      backgroundColor: theme.colors.background,
                      borderColor: theme.colors.border,
                      color: theme.colors.text,
                      fontSize: theme.text.body,
                      borderRadius: theme.radius.control
                    }
                  ]}
                />
              ) : null}
              <View style={styles.pendingActions}>
                {request.method === 'select' && unavailable === null
                  ? request.options.map(option => (
                      <Pressable
                        key={option}
                        testID={`question-option-${option}`}
                        onPress={() => {
                          void answerQuestion(question, { value: option })
                        }}
                        disabled={blocked}
                        accessibilityRole="button"
                        accessibilityLabel={option}
                        style={[styles.pendingButton, { borderColor: theme.colors.border, borderRadius: theme.radius.control, opacity: blocked ? 0.5 : 1 }]}
                      >
                        <Text style={{ color: theme.colors.text, fontSize: theme.text.body }}>{option}</Text>
                      </Pressable>
                    ))
                  : null}
                {request.method === 'confirm' && unavailable === null ? (
                  <>
                    <Pressable
                      testID={`question-yes-${request.id}`}
                      onPress={() => {
                        void answerQuestion(question, { confirmed: true })
                      }}
                      disabled={blocked}
                      accessibilityRole="button"
                      accessibilityLabel="Yes"
                      style={[styles.pendingButton, { borderColor: theme.colors.border, borderRadius: theme.radius.control, opacity: blocked ? 0.5 : 1 }]}
                    >
                      <Text style={{ color: theme.colors.text, fontSize: theme.text.body }}>Yes</Text>
                    </Pressable>
                    <Pressable
                      testID={`question-no-${request.id}`}
                      onPress={() => {
                        void answerQuestion(question, { confirmed: false })
                      }}
                      disabled={blocked}
                      accessibilityRole="button"
                      accessibilityLabel="No"
                      style={[styles.pendingButton, { borderColor: theme.colors.border, borderRadius: theme.radius.control, opacity: blocked ? 0.5 : 1 }]}
                    >
                      <Text style={{ color: theme.colors.text, fontSize: theme.text.body }}>No</Text>
                    </Pressable>
                  </>
                ) : null}
                {asking && unavailable === null ? (
                  <Pressable
                    testID={`question-submit-${request.id}`}
                    onPress={() => {
                      void answerQuestion(question, { value: answer })
                    }}
                    disabled={blocked}
                    accessibilityRole="button"
                    accessibilityLabel="Send answer"
                    style={[
                      styles.pendingButton,
                      { borderColor: theme.colors.accent, borderRadius: theme.radius.control, opacity: blocked ? 0.5 : 1 }
                    ]}
                  >
                    <Text style={{ color: theme.colors.accent, fontSize: theme.text.body }}>Send answer</Text>
                  </Pressable>
                ) : null}
                {unavailable === null ? (
                  <Pressable
                    testID={`question-cancel-${request.id}`}
                    onPress={() => {
                      void answerQuestion(question, { cancelled: true })
                    }}
                    disabled={blocked}
                    accessibilityRole="button"
                    accessibilityLabel="Decline this question"
                    style={[styles.pendingButton, { borderColor: theme.colors.border, borderRadius: theme.radius.control, opacity: blocked ? 0.5 : 1 }]}
                  >
                    <Text style={{ color: theme.colors.muted, fontSize: theme.text.body }}>Decline</Text>
                  </Pressable>
                ) : null}
                {busy ? <ActivityIndicator color={theme.colors.muted} /> : null}
              </View>
            </View>
          )
        })}

        {pendingApprovals.map(item => (
          <PendingNotice key={item.key} {...notice(item)} />
        ))}
      </ScrollView>

      {note !== null ? (
        <View style={[styles.noteBar, { borderTopColor: theme.colors.border }]}>
          <Text style={{ color: theme.colors.muted, fontSize: theme.text.meta, flex: 1 }}>{note}</Text>
          <Pressable onPress={() => setNote(null)} accessibilityRole="button" hitSlop={8}>
            <Text style={{ color: theme.colors.accent, fontSize: theme.text.meta }}>Dismiss</Text>
          </Pressable>
        </View>
      ) : null}

      {pendingSend !== null ? <PendingNotice {...notice(pendingSend)} /> : null}

      <View
        style={[
          styles.composer,
          {
            borderTopColor: theme.colors.border,
            backgroundColor: theme.colors.chrome,
            paddingBottom: insets.bottom + theme.spacing.sm
          }
        ]}
      >
        <TextInput
          testID="thread-composer"
          value={draft}
          onChangeText={setDraft}
          placeholder={
            view === null ? 'This thread is not loaded yet' : pendingSend !== null ? 'Waiting for the last message to be confirmed' : 'Message this thread'
          }
          placeholderTextColor={theme.colors.muted}
          multiline
          editable={view !== null && !sending}
          style={[
            styles.composerInput,
            {
              backgroundColor: theme.colors.background,
              borderColor: theme.colors.border,
              color: theme.colors.text,
              fontSize: theme.text.body,
              borderRadius: theme.radius.control
            }
          ]}
        />
        <Pressable
          testID="thread-send"
          onPress={() => {
            void send()
          }}
          disabled={sending || draft.trim() === '' || view === null || pendingSend !== null}
          accessibilityRole="button"
          accessibilityLabel="Send message"
          style={[
            styles.sendButton,
            {
              backgroundColor: theme.colors.accent,
              borderRadius: theme.radius.control,
              opacity: sending || draft.trim() === '' || view === null || pendingSend !== null ? 0.5 : 1
            }
          ]}
        >
          {sending ? (
            <ActivityIndicator color={theme.colors.onAccent} />
          ) : (
            <Text style={{ color: theme.colors.onAccent, fontSize: theme.text.body, fontWeight: '600' }}>Send</Text>
          )}
        </Pressable>
      </View>
    </KeyboardAvoidingView>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  center: { paddingVertical: 32, alignItems: 'center' },
  header: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
    paddingHorizontal: 12,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  back: { width: 48 },
  timeline: { paddingHorizontal: 14, paddingTop: 14, gap: 12 },
  notice: { borderWidth: StyleSheet.hairlineWidth, padding: 12 },
  older: { alignSelf: 'center', borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 14, paddingVertical: 8 },
  message: { gap: 4 },
  messageHead: { flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: 2 },
  bubble: { borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, paddingVertical: 10 },
  approval: { borderWidth: StyleSheet.hairlineWidth, padding: 14, gap: 8 },
  questionInput: { borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, paddingVertical: 10, maxHeight: 120 },
  option: { borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, paddingVertical: 10, gap: 3 },
  pending: { borderWidth: StyleSheet.hairlineWidth, padding: 12, gap: 6, marginHorizontal: 12 },
  pendingBlock: { gap: 6 },
  pendingActions: { flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
  pendingButton: { borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 9 },
  noteBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth
  },
  composer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
    paddingHorizontal: 12,
    paddingTop: 8,
    borderTopWidth: StyleSheet.hairlineWidth
  },
  composerInput: { flex: 1, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, paddingVertical: 10, maxHeight: 120 },
  sendButton: { paddingHorizontal: 18, paddingVertical: 12, minWidth: 68, alignItems: 'center', justifyContent: 'center' }
})
