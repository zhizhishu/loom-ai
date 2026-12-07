/**
 * Desktop Main's fixed-route HostWorkbench transport behind `loom:workbench`.
 *
 * The renderer names one operation from a closed list and its fields; Main owns the
 * Host origin, the session and every URL. Routes and bodies mirror the Web adapter
 * (`apps/web/src/client.ts`, `readonly workbench`). Failures are a Host error code or
 * one of the codes the renderer already localizes.
 */
import {
  ensureSession,
  hostErrorCode,
  readJson,
  NodeChannelError,
  type NodeChannelSession,
  type NodeCore,
  type NodeFetch,
  type NodeSession
} from './node-channel'

export type WorkbenchResult = { ok: true; value: unknown } | { ok: false; code: string }

export type WorkbenchScreenBounds = { x: number; y: number; width: number; height: number }

/** A frame crosses IPC as bytes, never a Blob: `Uint8Array` is structured-cloneable
 *  and the renderer owns the object URL. */
export type WorkbenchFrame = {
  bytes: Uint8Array
  bounds: WorkbenchScreenBounds
  width: number
  height: number
  seq: number
  capturedAt: number
}

/** Exactly what `HostWorkbench.computerNodes` promises: paired rows with their
 *  computer capability, never the raw registry record (runs, CLIs, tokens). */
export type WorkbenchComputerNode = {
  nodeId: string
  displayName: string
  status: string
  computerProtocolVersions: number[]
  os: string | null
}

export const WORKBENCH_OPERATIONS = [
  'catalog',
  'preview',
  'importMcp',
  'computerNodes',
  'status',
  'startView',
  'frame',
  'acquire',
  'heartbeat',
  'release',
  'stop',
  'input',
  'agentsList',
  'agentsGrant',
  'agentsRevoke',
  'agentModeStatus',
  'agentSetMode',
  'agentApprovalsList',
  'agentDecideApproval',
  // Tenant device sharing. The same four routes the Web adapter calls; the node id is
  // the only caller-supplied route segment and it is validated here.
  'sharesList',
  'sharesCreate',
  'sharesRevoke',
  'sharedComputerNodes'
] as const

export type WorkbenchOperation = (typeof WORKBENCH_OPERATIONS)[number]

// The deadlines the Web adapter gives the same routes; no request may hang forever.
const DISCOVERY_TIMEOUT_MS = 25_000
const AGENT_TIMEOUT_MS = 45_000
const REQUEST_TIMEOUT_MS = 10_000
// `acquire` always asks for the same short lease the Web adapter asks for.
const AGENT_CONTROL_LEASE_SECONDS = 30
// Host-enforced bounds repeated here so Main never buffers a frame the page cannot show.
const MAX_FRAME_BYTES = 4 * 1024 * 1024
const MAX_FRAME_DIMENSION = 4096
const MAX_TEXT_CODEPOINTS = 2048
// One browser wheel event is a notch, never a pixel scroll: bounded integer detents.
const MAX_WHEEL_DETENTS = 20
const MAX_COORDINATE = 2_147_483_647
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const
// Codes `hostFeatureError` already localizes, so no renderer table entry is needed.
const UNAVAILABLE = 'computer_unavailable'
const REQUEST_INVALID = 'computer_input_invalid'

type WorkbenchPlan =
  | { kind: 'json'; path: string; body: Record<string, unknown>; deadlineMs: number }
  | { kind: 'frame'; path: string; body: Record<string, unknown>; deadlineMs: number }
  | { kind: 'nodes'; path: string; deadlineMs: number }
  /** A plain authenticated read: GET, no body, the Host's own JSON passed through. */
  | { kind: 'read'; path: string; deadlineMs: number }

type Lease = { viewId: string; controlId: string; generation: number }

/** Thrown by the validators; `planWorkbenchRequest` turns it into a refusal, so a
 *  malformed request never reaches the Host. */
const INVALID: unique symbol = Symbol('computer_input_invalid')

function invalid(): never {
  throw INVALID
}

function plainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

/** An opaque Host id: non-empty, bounded, free of control characters. Not narrower
 *  than that — the Host defines its own view/control/device/source/approval ids. */
function token(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return invalid()
  return /[\u0000-\u001f\u007f]/.test(value) ? invalid() : value
}

/** Optional id, omitted exactly where the Web adapter omits it (a falsy value). */
function optionalToken(value: unknown): string | undefined {
  return value === undefined || value === null || value === '' ? undefined : token(value)
}

function threadField(value: unknown): { threadId?: string } {
  const threadId = optionalToken(value)
  return threadId === undefined ? {} : { threadId }
}

/** A lease counter (`generation`, `seq`): a non-negative safe integer. */
function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : invalid()
}

/** The paired node that owns the device; absent means this Host's own screen.
 *  Same shape the Host itself accepts for a node route segment. */
function nodeIdOf(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) return invalid()
  return value
}

/** `/api/v1/computer` for this Host, `/api/v1/computer/nodes/{nodeId}` for a paired
 *  node: the two bases the Web adapter builds every computer route from. */
function computerPath(nodeId: string | null, suffix = ''): string {
  return `${nodeId === null ? 'computer' : `computer/nodes/${nodeId}`}${suffix}`
}

function json(path: string, body: Record<string, unknown>, deadlineMs: number): WorkbenchPlan {
  return { kind: 'json', path, body, deadlineMs }
}

function read(path: string, deadlineMs: number): WorkbenchPlan {
  return { kind: 'read', path, deadlineMs }
}

function coordinate(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && Math.abs(value) <= MAX_COORDINATE ? value : invalid()
}

/** Wheel deltas are detents: a small non-zero integer, never pixels. */
function detent(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value !== 0 && Math.abs(value) <= MAX_WHEEL_DETENTS
    ? value
    : invalid()
}

function typedText(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return invalid()
  return [...value].length <= MAX_TEXT_CODEPOINTS ? value : invalid()
}

/** Only the fields this event kind has, so no caller can smuggle extra ones through. */
function eventOf(value: unknown): Record<string, unknown> {
  const event = plainObject(value) ?? invalid()
  switch (event.kind) {
    case 'pointer': {
      const action = event.action === 'click' || event.action === 'move' ? event.action : invalid()
      const button = event.button === undefined || event.button === null
        ? undefined
        : event.button === 'left' || event.button === 'right' || event.button === 'middle' ? event.button : invalid()
      return {
        kind: 'pointer',
        action,
        x: coordinate(event.x),
        y: coordinate(event.y),
        ...(button === undefined ? {} : { button })
      }
    }
    case 'wheel':
      return { kind: 'wheel', x: coordinate(event.x), y: coordinate(event.y), delta: detent(event.delta) }
    case 'key':
      return { kind: 'key', key: token(event.key) }
    case 'text':
      return { kind: 'text', text: typedText(event.text) }
    default:
      return invalid()
  }
}

function lease(input: Record<string, unknown>): Lease {
  return { viewId: token(input.viewId), controlId: token(input.controlId), generation: count(input.generation) }
}

function agentScope(value: unknown): 'view' | 'control' {
  return value === 'view' || value === 'control' ? value : invalid()
}

function agentMode(value: unknown): 'ask' | 'full' {
  return value === 'ask' || value === 'full' ? value : invalid()
}

function approvalDecision(value: unknown): 'approve' | 'deny' {
  return value === 'approve' || value === 'deny' ? value : invalid()
}

function approvalScope(value: unknown): 'once' | 'run' {
  return value === 'once' || value === 'run' ? value : invalid()
}

/** The three device-sharing scopes, each at most once. Their names are the only ones
 *  the Host accepts here; `view`/`control` from the assistant grant family are a
 *  different contract and are never accepted or translated into these. */
const SHARE_SCOPES = ['computer.view', 'computer.control', 'computer.agent_control'] as const

function shareScopes(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > SHARE_SCOPES.length) return invalid()
  const scopes: string[] = []
  for (const entry of value) {
    const scope = SHARE_SCOPES.find(candidate => candidate === entry)
    if (scope === undefined || scopes.includes(scope)) return invalid()
    scopes.push(scope)
  }
  return scopes
}

/** Absent means "the Host's own default", `null` means "no expiry", a number is an
 *  absolute epoch-ms instant. Anything else is refused before it reaches the Host. */
function shareExpiry(value: unknown): { expiresAt?: number | null } {
  if (value === undefined) return {}
  if (value === null) return { expiresAt: null }
  return { expiresAt: count(value) }
}

/** A share operation is always per device, so a missing node id is a refusal. */
function requiredNode(nodeId: string | null): string {
  return nodeId === null ? invalid() : nodeId
}

/** The two assistant-grant families: node-scoped for a paired device, Owner-only otherwise. */
function agentsBase(nodeId: string | null): string {
  return nodeId === null ? 'computer/agents' : `computer/nodes/${nodeId}/agents`
}

/** The whole allowlist: one `case` per operation, each body assembled field by
 *  field. Nothing from `input` is ever forwarded wholesale. */
function buildPlan(name: WorkbenchOperation, input: Record<string, unknown>): WorkbenchPlan {
  const nodeId = input.nodeId === undefined || input.nodeId === null ? null : nodeIdOf(input.nodeId)
  switch (name) {
    case 'catalog':
      return json('native-discovery', threadField(input.threadId), DISCOVERY_TIMEOUT_MS)
    case 'preview':
      return json('native-discovery/preview', {
        sourceId: token(input.sourceId),
        expectedDigest: token(input.expectedDigest),
        ...threadField(input.threadId)
      }, DISCOVERY_TIMEOUT_MS)
    case 'importMcp':
      return json('native-discovery/import-mcp', {
        sourceId: token(input.sourceId),
        expectedDigest: token(input.expectedDigest),
        expectedConfigDigest: token(input.expectedConfigDigest),
        consent: true,
        ...threadField(input.threadId)
      }, DISCOVERY_TIMEOUT_MS)
    case 'computerNodes':
      return { kind: 'nodes', path: 'nodes', deadlineMs: REQUEST_TIMEOUT_MS }
    case 'status':
      return json(nodeId === null ? computerPath(null, '/status') : computerPath(nodeId), {}, REQUEST_TIMEOUT_MS)
    case 'startView':
      return json(computerPath(nodeId, '/view'), { deviceId: token(input.deviceId), consent: true }, REQUEST_TIMEOUT_MS)
    case 'frame':
      return {
        kind: 'frame',
        path: computerPath(nodeId, '/frame'),
        body: { viewId: token(input.viewId), consent: true },
        deadlineMs: REQUEST_TIMEOUT_MS
      }
    case 'acquire':
      return json(computerPath(nodeId, '/control'), {
        viewId: token(input.viewId),
        deviceId: token(input.deviceId),
        consent: true,
        ttlSeconds: AGENT_CONTROL_LEASE_SECONDS
      }, REQUEST_TIMEOUT_MS)
    case 'heartbeat':
      return json(computerPath(nodeId, '/control/heartbeat'), { ...lease(input), consent: true }, REQUEST_TIMEOUT_MS)
    case 'release':
      return json(computerPath(nodeId, '/control/release'), lease(input), REQUEST_TIMEOUT_MS)
    case 'stop':
      return json(computerPath(nodeId, '/view/stop'), { viewId: token(input.viewId) }, REQUEST_TIMEOUT_MS)
    case 'input':
      return json(computerPath(nodeId, '/input'), {
        ...lease(input),
        seq: count(input.seq),
        event: eventOf(input.event),
        consent: true
      }, REQUEST_TIMEOUT_MS)
    // Agent tooling follows the device: with a node id the Member-scoped
    // `…/nodes/{id}/agents/*` family is used (a tenant that reached the device through a
    // share may only call those); without one the Owner-only `computer/agents/*` family.
    // The approval queue is not node-scoped on the Host, so it always stays on the tenant route.
    case 'agentsList':
      return json(`${agentsBase(nodeId)}/list`, {}, AGENT_TIMEOUT_MS)
    case 'agentsGrant':
      return json(`${agentsBase(nodeId)}/grant`, {
        assistantId: token(input.assistantId),
        deviceId: token(input.deviceId),
        scope: agentScope(input.scope),
        expectedConfigDigest: token(input.expectedConfigDigest),
        // An unsigned count of seconds: 0 asks the Host for its own default grant length,
        // and the Host clamps anything longer. Not narrower than the wire type.
        ttlSeconds: count(input.ttlSeconds),
        ...(nodeId === null ? {} : { nodeId }),
        consent: true
      }, AGENT_TIMEOUT_MS)
    case 'agentsRevoke':
      return json(`${agentsBase(nodeId)}/revoke`, { grantId: token(input.grantId) }, AGENT_TIMEOUT_MS)
    case 'agentModeStatus':
      return json(`${agentsBase(nodeId)}/mode/status`, { assistantId: token(input.assistantId) }, AGENT_TIMEOUT_MS)
    case 'agentSetMode':
      return json(`${agentsBase(nodeId)}/mode`, {
        assistantId: token(input.assistantId),
        mode: agentMode(input.mode)
      }, AGENT_TIMEOUT_MS)
    case 'agentApprovalsList': {
      const assistantId = optionalToken(input.assistantId)
      return json('computer/agents/approvals/list', assistantId === undefined ? {} : { assistantId }, AGENT_TIMEOUT_MS)
    }
    case 'agentDecideApproval': {
      const digest = optionalToken(input.digest)
      const scope = input.scope === undefined || input.scope === null ? 'once' : approvalScope(input.scope)
      return json('computer/agents/approvals/decide', {
        approvalId: token(input.approvalId),
        decision: approvalDecision(input.decision),
        scope,
        ...(digest === undefined ? {} : { digest })
      }, AGENT_TIMEOUT_MS)
    }
    // Device sharing stays on the node routes: the same `/nodes/{id}/shares` family the
    // Web adapter calls, plus the one read that lists what other tenants shared here.
    case 'sharesList':
      return read(`nodes/${requiredNode(nodeId)}/shares`, REQUEST_TIMEOUT_MS)
    case 'sharesCreate':
      return json(`nodes/${requiredNode(nodeId)}/shares`, {
        granteeTenantId: token(input.granteeTenantId),
        scopes: shareScopes(input.scopes),
        ...shareExpiry(input.expiresAt)
      }, REQUEST_TIMEOUT_MS)
    case 'sharesRevoke':
      return json(`nodes/${requiredNode(nodeId)}/shares/${token(input.grantId)}/revoke`, {}, REQUEST_TIMEOUT_MS)
    case 'sharedComputerNodes':
      return read('computer/shared-nodes', REQUEST_TIMEOUT_MS)
    default:
      return invalid()
  }
}

/** Validate the operation and its input into a route, or `null` for a refusal that
 *  never touches the Host. An omitted input is the empty operation input. */
function planWorkbenchRequest(operation: unknown, input: unknown): WorkbenchPlan | null {
  if (typeof operation !== 'string' || !(WORKBENCH_OPERATIONS as readonly string[]).includes(operation)) return null
  if (input !== undefined && input !== null && !plainObject(input)) return null
  try {
    return buildPlan(operation as WorkbenchOperation, plainObject(input) ?? {})
  } catch (error) {
    if (error === INVALID) return null
    throw error
  }
}

function requestInit(plan: WorkbenchPlan, bearer: string): RequestInit {
  const headers: Record<string, string> = {
    Accept: plan.kind === 'frame' ? 'image/png' : 'application/json',
    Authorization: `Bearer ${bearer}`
  }
  // Only the two write plans carry a body; `nodes` and `read` are plain GETs.
  const body = plan.kind === 'json' ? JSON.stringify(plan.body) : plan.kind === 'frame' ? JSON.stringify(plan.body) : undefined
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  return {
    method: plan.kind === 'json' || plan.kind === 'frame' ? 'POST' : 'GET',
    headers,
    ...(body === undefined ? {} : { body }),
    // The token rides in the header, so nothing else may follow the request:
    // no ambient credentials, no redirect that could carry it elsewhere, no cache.
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(plan.deadlineMs)
  }
}

function failureCode(body: unknown, status: number): string {
  return hostErrorCode(body) ?? (status === 401 ? 'session_required' : UNAVAILABLE)
}

/** Paired rows in the shape `HostWorkbench.computerNodes` returns, never the raw
 *  registry record. */
function readComputerNodes(body: unknown): WorkbenchComputerNode[] | null {
  const record = plainObject(body)
  const rows = record?.nodes
  if (!Array.isArray(rows)) return null
  const nodes: WorkbenchComputerNode[] = []
  for (const entry of rows) {
    const row = plainObject(entry)
    if (!row || typeof row.nodeId !== 'string' || row.nodeId.length === 0) continue
    const computer = plainObject(row.computer)
    const advertised = computer?.advertised === true
    const version = computer?.version
    nodes.push({
      nodeId: row.nodeId,
      displayName: typeof row.displayName === 'string' ? row.displayName : row.nodeId,
      status: typeof row.status === 'string' ? row.status : 'unknown',
      computerProtocolVersions: advertised && Number.isInteger(version) ? [version as number] : [],
      os: typeof row.os === 'string' ? row.os : null
    })
  }
  return nodes
}

function headerInteger(response: Response, name: string): number | null {
  const raw = response.headers.get(name)?.trim()
  if (raw === undefined || !/^-?\d{1,16}$/.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) ? value : null
}

function headerBounds(response: Response): WorkbenchScreenBounds | null {
  const parts = (response.headers.get('x-loom-computer-bounds') ?? '').split(',')
  if (parts.length !== 4) return null
  const numbers = parts.map(part => /^-?\d{1,16}$/.test(part.trim()) ? Number(part) : Number.NaN)
  if (!numbers.every(value => Number.isSafeInteger(value))) return null
  const [x, y, width, height] = numbers as [number, number, number, number]
  return width > 0 && height > 0 ? { x, y, width, height } : null
}

function isPng(bytes: Uint8Array): boolean {
  return bytes.byteLength >= PNG_SIGNATURE.length && PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)
}

/** Stream the PNG and stop the moment it exceeds the bound: a frame the page can
 *  never display must not be buffered in the main process first. */
async function readBodyWithinBound(response: Response): Promise<Uint8Array | null> {
  const stream = response.body
  if (!stream) {
    const whole = new Uint8Array(await response.arrayBuffer())
    return whole.byteLength === 0 || whole.byteLength > MAX_FRAME_BYTES ? null : whole
  }
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) break
    const part = chunk.value
    if (!part) continue
    total += part.byteLength
    if (total > MAX_FRAME_BYTES) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(part)
  }
  if (total === 0) return null
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

/** The Web adapter's frame rules, applied to bytes: PNG only, within 4 MiB, with
 *  safe-integer bounds and image metadata. `null` means "do not display this". */
async function readFrame(response: Response): Promise<WorkbenchFrame | null> {
  if (!response.headers.get('Content-Type')?.startsWith('image/png')) return null
  const declared = Number(response.headers.get('Content-Length'))
  if (Number.isFinite(declared) && declared > MAX_FRAME_BYTES) return null
  const bytes = await readBodyWithinBound(response)
  if (!bytes || !isPng(bytes)) return null
  const bounds = headerBounds(response)
  const width = headerInteger(response, 'x-loom-computer-width')
  const height = headerInteger(response, 'x-loom-computer-height')
  const seq = headerInteger(response, 'x-loom-computer-frame-seq')
  const capturedAt = headerInteger(response, 'x-loom-computer-captured-at')
  if (!bounds || width === null || height === null || seq === null || capturedAt === null) return null
  if (width <= 0 || height <= 0 || width > MAX_FRAME_DIMENSION || height > MAX_FRAME_DIMENSION || seq < 0) return null
  return { bytes, bounds, width, height, seq, capturedAt }
}

type OpenedSession = { ok: true; session: NodeSession } | { ok: false; code: string }

/** The administrator login, reduced to the transport's failure shape: a rejected
 *  session stays `session_required` (the renderer localizes it), anything else about
 *  a closed or unreachable Host becomes `computer_unavailable`. */
async function openSession(core: NodeCore, session: NodeChannelSession, fetchImpl: NodeFetch): Promise<OpenedSession> {
  try {
    return { ok: true, session: await ensureSession(core, session, fetchImpl) }
  } catch (error) {
    session.current = null
    return { ok: false, code: error instanceof NodeChannelError && error.code === 'session_required' ? error.code : UNAVAILABLE }
  }
}

/**
 * Run one fixed Host route for the renderer. The token stays in this process.
 *
 * A 401 is the only failure that is ever replayed, and only once after a fresh
 * login: the Host's session gate rejects it before any handler runs, so the replay
 * cannot duplicate an applied input. A timeout, a dropped connection or an aborted
 * body is transport-uncertain and is reported, never retried.
 */
export async function workbenchChannelCall(
  core: NodeCore,
  session: NodeChannelSession,
  operation: unknown,
  input: unknown,
  fetchImpl: NodeFetch
): Promise<WorkbenchResult> {
  const plan = planWorkbenchRequest(operation, input)
  if (!plan) return { ok: false, code: REQUEST_INVALID }
  const opened = await openSession(core, session, fetchImpl)
  if (!opened.ok) return { ok: false, code: opened.code }
  let authed = opened.session
  const send = (bearer: string): Promise<Response> =>
    fetchImpl(`${authed.origin}/api/v1/${plan.path}`, requestInit(plan, bearer))
  try {
    let response = await send(authed.token)
    if (response.status === 401) {
      session.current = null
      const again = await openSession(core, session, fetchImpl)
      if (!again.ok) return { ok: false, code: again.code }
      authed = again.session
      response = await send(authed.token)
    }
    if (plan.kind === 'frame' && response.ok) {
      const frame = await readFrame(response)
      // A frame that fails its own rules is reported as an unavailable computer: the
      // renderer's generic computer failure already says the input stopped.
      return frame ? { ok: true, value: frame } : { ok: false, code: UNAVAILABLE }
    }
    const body = await readJson(response)
    if (!response.ok) {
      if (response.status === 401) session.current = null
      return { ok: false, code: failureCode(body, response.status) }
    }
    if (plan.kind === 'nodes') {
      const nodes = readComputerNodes(body)
      return nodes ? { ok: true, value: nodes } : { ok: false, code: UNAVAILABLE }
    }
    return { ok: true, value: body }
  } catch (error) {
    if (error instanceof NodeChannelError) {
      session.current = null
      return { ok: false, code: error.code }
    }
    // Credentials, URLs, paths and raw bodies stay out of the failure: the renderer
    // only ever learns one bounded code.
    return { ok: false, code: UNAVAILABLE }
  }
}
