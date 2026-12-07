import { describe, expect, it } from 'vitest'
import type { NodeChannelSession, NodeCore, NodeFetch } from './node-channel'
import { WORKBENCH_OPERATIONS, workbenchChannelCall, type WorkbenchFrame } from './workbench-channel'

const origin = 'http://127.0.0.1:8767'
const administratorToken = 'a'.repeat(64)
const sessionToken = 'session-token'
const digest = 'd'.repeat(64)
const MAX_FRAME_BYTES = 4 * 1024 * 1024

type Call = { method: string; url: string; headers: Headers; body: string; init: RequestInit | undefined }

function hostCore(enabled = true): NodeCore {
  return {
    async request(method) {
      if (method === 'host.web.status') {
        return enabled ? { enabled: true, listen: '127.0.0.1:8767', addresses: [{ origin }] } : { enabled: false, sessions: 0 }
      }
      if (method === 'host.web.token') return { administratorToken }
      throw new Error(method)
    }
  }
}

/** A Host whose login always succeeds; `respond` sees every non-login call. */
function host(respond: (call: Call, operations: number) => Response | Promise<Response>) {
  const calls: Call[] = []
  let operations = 0
  const isLogin = (call: Call): boolean => call.url.endsWith('/api/v1/login')
  const fetchImpl: NodeFetch = async (input, init) => {
    const body: unknown = init?.body
    const call: Call = {
      method: init?.method ?? 'GET',
      url: String(input),
      headers: new Headers(init?.headers),
      body: typeof body === 'string' ? body : '',
      init
    }
    calls.push(call)
    if (isLogin(call)) return Response.json({ token: sessionToken })
    operations += 1
    return respond(call, operations)
  }
  return { calls, fetchImpl, operationCalls: (): Call[] => calls.filter(call => !isLogin(call)) }
}

const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])

const frameHeaders: Record<string, string> = {
  'Content-Type': 'image/png',
  'x-loom-computer-bounds': '0,0,1920,1080',
  'x-loom-computer-width': '960',
  'x-loom-computer-height': '540',
  'x-loom-computer-frame-seq': '7',
  'x-loom-computer-captured-at': '1767225600000'
}

/** A frame answer; an empty header value means "the Host did not send it". */
function png(overrides: Record<string, string> = {}, bytes: Uint8Array = pngBytes): Response {
  const headers: Record<string, string> = { ...frameHeaders, ...overrides }
  for (const [name, value] of Object.entries(headers)) if (value === '') delete headers[name]
  return new Response(new Uint8Array(bytes), { headers })
}

function oversizedPng(): Response {
  const chunk = new Uint8Array(64 * 1024)
  let sent = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      sent += 1
      if (sent > 65) {
        controller.close()
        return
      }
      controller.enqueue(chunk)
    }
  })
  return new Response(stream, { headers: { ...frameHeaders } })
}

type RouteCase = [operation: string, method: string, path: string, input: unknown, body: Record<string, unknown> | null]

// Every route and body the Web adapter sends, including the remote-node bases.
const routeCases: RouteCase[] = [
  ['catalog', 'POST', 'native-discovery', {}, {}],
  ['catalog', 'POST', 'native-discovery', { threadId: 'thread-1' }, { threadId: 'thread-1' }],
  // A node id on a route with no remote variant changes nothing: the field is dropped.
  ['catalog', 'POST', 'native-discovery', { nodeId: 'node_remote-1' }, {}],
  ['preview', 'POST', 'native-discovery/preview', { sourceId: 'native:mcp:one', expectedDigest: digest }, { sourceId: 'native:mcp:one', expectedDigest: digest }],
  ['preview', 'POST', 'native-discovery/preview', { sourceId: 'native:mcp:one', expectedDigest: digest, threadId: 'thread-1' }, { sourceId: 'native:mcp:one', expectedDigest: digest, threadId: 'thread-1' }],
  ['importMcp', 'POST', 'native-discovery/import-mcp', { sourceId: 'native:mcp:one', expectedDigest: digest, expectedConfigDigest: `sha256:${digest}` }, { sourceId: 'native:mcp:one', expectedDigest: digest, expectedConfigDigest: `sha256:${digest}`, consent: true }],
  ['computerNodes', 'GET', 'nodes', {}, null],
  ['status', 'POST', 'computer/status', {}, {}],
  ['status', 'POST', 'computer/nodes/node_remote-1', { nodeId: 'node_remote-1' }, {}],
  ['startView', 'POST', 'computer/view', { deviceId: 'screen-1' }, { deviceId: 'screen-1', consent: true }],
  ['startView', 'POST', 'computer/nodes/node_remote-1/view', { deviceId: 'screen-1', nodeId: 'node_remote-1' }, { deviceId: 'screen-1', consent: true }],
  ['frame', 'POST', 'computer/frame', { viewId: 'view-1' }, { viewId: 'view-1', consent: true }],
  ['frame', 'POST', 'computer/nodes/node_remote-1/frame', { viewId: 'view-1', nodeId: 'node_remote-1' }, { viewId: 'view-1', consent: true }],
  ['acquire', 'POST', 'computer/control', { viewId: 'view-1', deviceId: 'screen-1' }, { viewId: 'view-1', deviceId: 'screen-1', consent: true, ttlSeconds: 30 }],
  ['acquire', 'POST', 'computer/nodes/node_remote-1/control', { viewId: 'view-1', deviceId: 'screen-1', nodeId: 'node_remote-1' }, { viewId: 'view-1', deviceId: 'screen-1', consent: true, ttlSeconds: 30 }],
  ['heartbeat', 'POST', 'computer/control/heartbeat', { viewId: 'view-1', controlId: 'control-1', generation: 2 }, { viewId: 'view-1', controlId: 'control-1', generation: 2, consent: true }],
  ['heartbeat', 'POST', 'computer/nodes/node_remote-1/control/heartbeat', { viewId: 'view-1', controlId: 'control-1', generation: 2, nodeId: 'node_remote-1' }, { viewId: 'view-1', controlId: 'control-1', generation: 2, consent: true }],
  ['release', 'POST', 'computer/control/release', { viewId: 'view-1', controlId: 'control-1', generation: 2 }, { viewId: 'view-1', controlId: 'control-1', generation: 2 }],
  ['release', 'POST', 'computer/nodes/node_remote-1/control/release', { viewId: 'view-1', controlId: 'control-1', generation: 2, nodeId: 'node_remote-1' }, { viewId: 'view-1', controlId: 'control-1', generation: 2 }],
  ['stop', 'POST', 'computer/view/stop', { viewId: 'view-1' }, { viewId: 'view-1' }],
  ['stop', 'POST', 'computer/nodes/node_remote-1/view/stop', { viewId: 'view-1', nodeId: 'node_remote-1' }, { viewId: 'view-1' }],
  ['input', 'POST', 'computer/input', { viewId: 'view-1', controlId: 'control-1', generation: 2, seq: 9, event: { kind: 'pointer', action: 'click', x: 12, y: 34, button: 'left' } }, { viewId: 'view-1', controlId: 'control-1', generation: 2, seq: 9, event: { kind: 'pointer', action: 'click', x: 12, y: 34, button: 'left' }, consent: true }],
  ['input', 'POST', 'computer/nodes/node_remote-1/input', { viewId: 'view-1', controlId: 'control-1', generation: 2, seq: 10, event: { kind: 'wheel', x: 5, y: 6, delta: -3 }, nodeId: 'node_remote-1' }, { viewId: 'view-1', controlId: 'control-1', generation: 2, seq: 10, event: { kind: 'wheel', x: 5, y: 6, delta: -3 }, consent: true }],
  ['input', 'POST', 'computer/input', { viewId: 'view-1', controlId: 'control-1', generation: 2, seq: 11, event: { kind: 'key', key: 'enter' } }, { viewId: 'view-1', controlId: 'control-1', generation: 2, seq: 11, event: { kind: 'key', key: 'enter' }, consent: true }],
  ['input', 'POST', 'computer/input', { viewId: 'view-1', controlId: 'control-1', generation: 2, seq: 12, event: { kind: 'text', text: '你好 loom' } }, { viewId: 'view-1', controlId: 'control-1', generation: 2, seq: 12, event: { kind: 'text', text: '你好 loom' }, consent: true }],
  ['agentsList', 'POST', 'computer/agents/list', {}, {}],
  // A node id moves the whole assistant family to the Member-scoped node routes, exactly
  // where the Web adapter puts it; approvals stay on the tenant route either way.
  ['agentsList', 'POST', 'computer/nodes/node_remote-1/agents/list', { nodeId: 'node_remote-1' }, {}],
  ['agentsGrant', 'POST', 'computer/agents/grant', { assistantId: 'member-1', deviceId: 'screen-1', scope: 'control', expectedConfigDigest: digest, ttlSeconds: 600 }, { assistantId: 'member-1', deviceId: 'screen-1', scope: 'control', expectedConfigDigest: digest, ttlSeconds: 600, consent: true }],
  ['agentsGrant', 'POST', 'computer/nodes/node_remote-1/agents/grant', { assistantId: 'member-1', deviceId: 'screen-1', scope: 'view', expectedConfigDigest: `sha256:${digest}`, ttlSeconds: 60, nodeId: 'node_remote-1' }, { assistantId: 'member-1', deviceId: 'screen-1', scope: 'view', expectedConfigDigest: `sha256:${digest}`, ttlSeconds: 60, nodeId: 'node_remote-1', consent: true }],
  // 0 is the Host's own default grant length, exactly as the wire type allows.
  ['agentsGrant', 'POST', 'computer/agents/grant', { assistantId: 'member-1', deviceId: 'screen-1', scope: 'control', expectedConfigDigest: digest, ttlSeconds: 0 }, { assistantId: 'member-1', deviceId: 'screen-1', scope: 'control', expectedConfigDigest: digest, ttlSeconds: 0, consent: true }],
  ['agentsRevoke', 'POST', 'computer/agents/revoke', { grantId: 'grant-1' }, { grantId: 'grant-1' }],
  ['agentsRevoke', 'POST', 'computer/nodes/node_remote-1/agents/revoke', { grantId: 'grant-1', nodeId: 'node_remote-1' }, { grantId: 'grant-1' }],
  ['agentModeStatus', 'POST', 'computer/agents/mode/status', { assistantId: 'member-1' }, { assistantId: 'member-1' }],
  ['agentModeStatus', 'POST', 'computer/nodes/node_remote-1/agents/mode/status', { assistantId: 'member-1', nodeId: 'node_remote-1' }, { assistantId: 'member-1' }],
  ['agentSetMode', 'POST', 'computer/agents/mode', { assistantId: 'member-1', mode: 'full' }, { assistantId: 'member-1', mode: 'full' }],
  ['agentSetMode', 'POST', 'computer/nodes/node_remote-1/agents/mode', { assistantId: 'member-1', mode: 'full', nodeId: 'node_remote-1' }, { assistantId: 'member-1', mode: 'full' }],
  ['agentApprovalsList', 'POST', 'computer/agents/approvals/list', {}, {}],
  ['agentApprovalsList', 'POST', 'computer/agents/approvals/list', { assistantId: 'member-1' }, { assistantId: 'member-1' }],
  ['agentDecideApproval', 'POST', 'computer/agents/approvals/decide', { approvalId: 'approval-1', decision: 'approve' }, { approvalId: 'approval-1', decision: 'approve', scope: 'once' }],
  ['agentDecideApproval', 'POST', 'computer/agents/approvals/decide', { approvalId: 'approval-1', decision: 'deny', scope: 'run', digest }, { approvalId: 'approval-1', decision: 'deny', scope: 'run', digest }],
  // Device sharing: the same node routes the Web adapter calls, plus the one read that
  // lists what other tenants shared here. Both reads are plain GETs without a body.
  ['sharesList', 'GET', 'nodes/node_remote-1/shares', { nodeId: 'node_remote-1' }, null],
  ['sharesCreate', 'POST', 'nodes/node_remote-1/shares', { nodeId: 'node_remote-1', granteeTenantId: 'tenant-b', scopes: ['computer.view'] }, { granteeTenantId: 'tenant-b', scopes: ['computer.view'] }],
  // Each device scope stands alone: control and assistant control are separate requests,
  // never added because another scope was ticked.
  ['sharesCreate', 'POST', 'nodes/node_remote-1/shares', { nodeId: 'node_remote-1', granteeTenantId: 'tenant-b', scopes: ['computer.control'] }, { granteeTenantId: 'tenant-b', scopes: ['computer.control'] }],
  ['sharesCreate', 'POST', 'nodes/node_remote-1/shares', { nodeId: 'node_remote-1', granteeTenantId: 'tenant-b', scopes: ['computer.view', 'computer.control', 'computer.agent_control'], expiresAt: 1767225600000 }, { granteeTenantId: 'tenant-b', scopes: ['computer.view', 'computer.control', 'computer.agent_control'], expiresAt: 1767225600000 }],
  ['sharesCreate', 'POST', 'nodes/node_remote-1/shares', { nodeId: 'node_remote-1', granteeTenantId: 'tenant-b', scopes: ['computer.view'], expiresAt: null }, { granteeTenantId: 'tenant-b', scopes: ['computer.view'], expiresAt: null }],
  ['sharesRevoke', 'POST', 'nodes/node_remote-1/shares/grant-1/revoke', { nodeId: 'node_remote-1', grantId: 'grant-1' }, {}],
  ['sharedComputerNodes', 'GET', 'computer/shared-nodes', {}, null]
]

describe('desktop workbench channel', () => {
  it.each(routeCases)('%s %s /api/v1/%s', async (operation, method, path, input, body) => {
    const calls = host(call => {
      if (call.url.endsWith('/api/v1/nodes')) return Response.json({ nodes: [] })
      if (call.url.includes('/frame')) return png()
      return Response.json({ ok: true })
    })
    const result = await workbenchChannelCall(hostCore(), { current: null }, operation, input, calls.fetchImpl)
    expect(result.ok).toBe(true)
    expect(calls.operationCalls()).toHaveLength(1)
    const [operationCall] = calls.operationCalls()
    expect(operationCall.method).toBe(method)
    expect(operationCall.url).toBe(`${origin}/api/v1/${path}`)
    expect(operationCall.headers.get('Authorization')).toBe(`Bearer ${sessionToken}`)
    expect(operationCall.init?.credentials).toBe('omit')
    expect(operationCall.init?.redirect).toBe('error')
    expect(operationCall.init?.cache).toBe('no-store')
    expect(operationCall.init?.signal?.aborted).toBe(false)
    if (body === null) {
      expect(operationCall.body).toBe('')
      expect(operationCall.headers.get('Content-Type')).toBeNull()
    } else {
      expect(operationCall.headers.get('Content-Type')).toBe('application/json')
      expect(JSON.parse(operationCall.body)).toEqual(body)
    }
  })

  it('covers every operation the preload may name', () => {
    const covered = new Set(routeCases.map(route => route[0]))
    expect([...WORKBENCH_OPERATIONS].filter(operation => !covered.has(operation))).toEqual([])
  })

  it('keeps the administrator token and the session in Main', async () => {
    const calls = host(() => Response.json({ protocolVersion: 1, items: [] }))
    const result = await workbenchChannelCall(hostCore(), { current: null }, 'catalog', {
      // Everything below is a renderer attempt to steer the transport itself.
      url: 'https://evil.example/steal',
      path: '../../../../etc/passwd',
      origin: 'https://evil.example',
      method: 'DELETE',
      token: 'leak',
      headers: { 'X-Evil': '1' }
    }, calls.fetchImpl)
    expect(result).toEqual({ ok: true, value: { protocolVersion: 1, items: [] } })
    expect(calls.operationCalls()).toHaveLength(1)
    const [operationCall] = calls.operationCalls()
    expect(operationCall.url).toBe(`${origin}/api/v1/native-discovery`)
    expect(operationCall.method).toBe('POST')
    expect(operationCall.headers.get('X-Evil')).toBeNull()
    expect(JSON.parse(operationCall.body)).toEqual({})
    // The only call that ever carries the administrator token is Main's own login,
    // and that login is fenced like every other Host request.
    expect(calls.calls.filter(call => call.body.includes(administratorToken))).toHaveLength(1)
    const loginCall = calls.calls.find(call => call.url.endsWith('/api/v1/login'))
    expect(loginCall?.body).toContain(administratorToken)
    expect(loginCall?.url).toBe(`${origin}/api/v1/login`)
    expect(loginCall?.init?.credentials).toBe('omit')
    expect(loginCall?.init?.redirect).toBe('error')
    expect(loginCall?.init?.cache).toBe('no-store')
    expect(loginCall?.init?.signal?.aborted).toBe(false)
    for (const call of calls.operationCalls()) {
      expect(call.body.includes(administratorToken)).toBe(false)
      expect(call.body.includes(sessionToken)).toBe(false)
      expect(call.headers.get('Authorization')).toBe(`Bearer ${sessionToken}`)
    }
    expect(JSON.stringify(result)).not.toContain(administratorToken)
    expect(JSON.stringify(result)).not.toContain(sessionToken)
  })

  it('rejects a malformed operation or input before it touches the Host', async () => {
    const rejected: [string, unknown][] = [
      ['status/../../nodes', {}],
      ['catalog;url=https://evil.example', {}],
      ['native-discovery', { sourceId: 'native:mcp:one', expectedDigest: digest }],
      ['', {}],
      ['status', 'https://evil.example/'],
      ['status', ['node_remote-1']],
      ['status', { nodeId: '../node_remote-1' }],
      ['status', { nodeId: 'node_remote-1/../../login' }],
      ['status', { nodeId: 'node remote' }],
      ['status', { nodeId: 42 }],
      ['status', { nodeId: `node_${'a'.repeat(128)}` }],
      ['startView', { deviceId: '' }],
      ['heartbeat', { viewId: 'view-1', controlId: 'control-1', generation: 1.5 }],
      ['heartbeat', { viewId: 'view-1', controlId: 'control-1', generation: -1 }],
      ['acquire', { viewId: 'view-1' }],
      ['input', { viewId: 'view-1', controlId: 'control-1', generation: 1, seq: -1, event: { kind: 'key', key: 'enter' } }],
      ['input', { viewId: 'view-1', controlId: 'control-1', generation: 1, seq: 1, event: { kind: 'wheel', x: 1, y: 2, delta: 0 } }],
      ['input', { viewId: 'view-1', controlId: 'control-1', generation: 1, seq: 1, event: { kind: 'wheel', x: 1, y: 2, delta: 21 } }],
      ['input', { viewId: 'view-1', controlId: 'control-1', generation: 1, seq: 1, event: { kind: 'wheel', x: 1, y: 2, delta: 0.5 } }],
      ['input', { viewId: 'view-1', controlId: 'control-1', generation: 1, seq: 1, event: { kind: 'pointer', action: 'click', x: Number.POSITIVE_INFINITY, y: 2 } }],
      ['input', { viewId: 'view-1', controlId: 'control-1', generation: 1, seq: 1, event: { kind: 'pointer', action: 'click', x: 1, y: Number.NaN } }],
      ['input', { viewId: 'view-1', controlId: 'control-1', generation: 1, seq: 1, event: { kind: 'pointer', action: 'double', x: 1, y: 2 } }],
      ['input', { viewId: 'view-1', controlId: 'control-1', generation: 1, seq: 1, event: { kind: 'pointer', action: 'click', x: 1, y: 2, button: 'back' } }],
      ['input', { viewId: 'view-1', controlId: 'control-1', generation: 1, seq: 1, event: { kind: 'text', text: '' } }],
      ['input', { viewId: 'view-1', controlId: 'control-1', generation: 1, seq: 1, event: { kind: 'chord', keys: ['ctrl', 'c'] } }],
      ['input', { viewId: '', controlId: 'control-1', generation: 1, seq: 1, event: { kind: 'key', key: 'enter' } }],
      ['agentsGrant', { assistantId: 'member-1', deviceId: 'screen-1', scope: 'all', expectedConfigDigest: digest, ttlSeconds: 60 }],
      ['agentsGrant', { assistantId: 'member-1', deviceId: 'screen-1', scope: 'view', expectedConfigDigest: digest, ttlSeconds: -5 }],
      ['agentsGrant', { assistantId: 'member-1', deviceId: 'screen-1', scope: 'view', expectedConfigDigest: digest, ttlSeconds: 1.5 }],
      ['agentsGrant', { assistantId: 'member-1', deviceId: 'screen-1', scope: 'view', expectedConfigDigest: digest }],
      ['agentsGrant', { assistantId: 'member-1', deviceId: 'screen-1', scope: 'view', ttlSeconds: 60 }],
      ['agentsRevoke', {}],
      ['agentSetMode', { assistantId: 'member-1', mode: 'root' }],
      ['agentDecideApproval', { approvalId: 'approval-1', decision: 'maybe' }],
      ['agentDecideApproval', { approvalId: 'approval-1', decision: 'deny', scope: 'forever' }],
      // Sharing: no node id, no scopes, an unknown scope, a duplicate, the assistant
      // grant family's own `view`/`control` names, and an unusable expiry are all refused
      // in Main before any Host request exists.
      ['sharesList', {}],
      ['sharesList', { nodeId: '../node_remote-1' }],
      ['sharesCreate', { granteeTenantId: 'tenant-b', scopes: ['computer.view'] }],
      ['sharesCreate', { nodeId: 'node_remote-1', scopes: ['computer.view'] }],
      ['sharesCreate', { nodeId: 'node_remote-1', granteeTenantId: '', scopes: ['computer.view'] }],
      ['sharesCreate', { nodeId: 'node_remote-1', granteeTenantId: 'tenant-b', scopes: [] }],
      ['sharesCreate', { nodeId: 'node_remote-1', granteeTenantId: 'tenant-b', scopes: 'computer.view' }],
      ['sharesCreate', { nodeId: 'node_remote-1', granteeTenantId: 'tenant-b', scopes: ['computer.view', 'computer.view'] }],
      ['sharesCreate', { nodeId: 'node_remote-1', granteeTenantId: 'tenant-b', scopes: ['view'] }],
      ['sharesCreate', { nodeId: 'node_remote-1', granteeTenantId: 'tenant-b', scopes: ['control'] }],
      ['sharesCreate', { nodeId: 'node_remote-1', granteeTenantId: 'tenant-b', scopes: ['computer.view'], expiresAt: -1 }],
      ['sharesCreate', { nodeId: 'node_remote-1', granteeTenantId: 'tenant-b', scopes: ['computer.view'], expiresAt: 1.5 }],
      ['sharesCreate', { nodeId: 'node_remote-1', granteeTenantId: 'tenant-b', scopes: ['computer.view'], expiresAt: 'tomorrow' }],
      ['sharesRevoke', { nodeId: 'node_remote-1' }],
      ['sharesRevoke', { nodeId: 'node_remote-1', grantId: '' }]
    ]
    for (const [operation, input] of rejected) {
      const calls = host(() => Response.json({ ok: true }))
      expect([operation, await workbenchChannelCall(hostCore(), { current: null }, operation, input, calls.fetchImpl)])
        .toEqual([operation, { ok: false, code: 'computer_input_invalid' }])
      expect(calls.calls).toEqual([])
    }
  })

  it('returns frame bytes with validated bounds and metadata', async () => {
    const calls = host(() => png())
    const session: NodeChannelSession = { current: null }
    const result = await workbenchChannelCall(hostCore(), session, 'frame', { viewId: 'view-1' }, calls.fetchImpl)
    expect(result.ok).toBe(true)
    const frame = result.ok ? result.value as WorkbenchFrame : null
    expect(frame?.bytes).toBeInstanceOf(Uint8Array)
    expect(Array.from(frame?.bytes ?? [])).toEqual(Array.from(pngBytes))
    expect(frame?.bounds).toEqual({ x: 0, y: 0, width: 1920, height: 1080 })
    expect(frame).toMatchObject({ width: 960, height: 540, seq: 7, capturedAt: 1767225600000 })
    expect(calls.operationCalls()[0].headers.get('Accept')).toBe('image/png')
  })

  it('refuses a frame the page could not display', async () => {
    const refused: [string, Response][] = [
      ['a non-PNG content type', png({ 'Content-Type': 'application/json' })],
      ['a declared length beyond the bound', png({ 'Content-Length': String(MAX_FRAME_BYTES + 1) })],
      ['a streamed body beyond the bound', oversizedPng()],
      ['a body without the PNG signature', png({}, new TextEncoder().encode('<html>not a frame</html>'))],
      ['an empty body', png({}, new Uint8Array())],
      ['bounds that are not safe integers', png({ 'x-loom-computer-bounds': '0,0,1920,99999999999999999999' })],
      ['bounds without a positive size', png({ 'x-loom-computer-bounds': '0,0,0,1080' })],
      ['a missing bounds header', png({ 'x-loom-computer-bounds': '' })],
      ['a zero-width image', png({ 'x-loom-computer-width': '0' })],
      ['an image wider than the Host limit', png({ 'x-loom-computer-width': '4097' })],
      ['a negative frame sequence', png({ 'x-loom-computer-frame-seq': '-1' })],
      ['a missing capture time', png({ 'x-loom-computer-captured-at': '' })]
    ]
    for (const [label, response] of refused) {
      const calls = host(() => response)
      expect([label, await workbenchChannelCall(hostCore(), { current: null }, 'frame', { viewId: 'view-1' }, calls.fetchImpl)])
        .toEqual([label, { ok: false, code: 'computer_unavailable' }])
    }
  })

  it('maps paired rows to the computerNodes output and nothing else', async () => {
    const calls = host(() => Response.json({
      nodes: [
        { nodeId: 'node_remote-1', displayName: 'Studio', status: 'online', os: 'windows', role: 'worker', revocable: true, activeRuns: [{ runId: 'run-1' }], clis: [{ name: 'codex' }], computer: { advertised: true, version: 1 } },
        { nodeId: 'node_remote-2', displayName: 'Mac mini', status: 'offline', os: null, role: 'worker', revocable: true, activeRuns: [], clis: [], computer: { advertised: false, version: 1 } },
        { nodeId: 'node_remote-3', displayName: 'Old node', status: 'online', os: 'linux', role: 'worker', revocable: true, activeRuns: [], clis: [], computer: { advertised: true } }
      ]
    }))
    const result = await workbenchChannelCall(hostCore(), { current: null }, 'computerNodes', {}, calls.fetchImpl)
    expect(result).toEqual({
      ok: true,
      value: [
        { nodeId: 'node_remote-1', displayName: 'Studio', status: 'online', computerProtocolVersions: [1], os: 'windows' },
        { nodeId: 'node_remote-2', displayName: 'Mac mini', status: 'offline', computerProtocolVersions: [], os: null },
        { nodeId: 'node_remote-3', displayName: 'Old node', status: 'online', computerProtocolVersions: [], os: 'linux' }
      ]
    })
    expect(JSON.stringify(result)).not.toContain('clis')
    expect(JSON.stringify(result)).not.toContain('activeRuns')
    expect(JSON.stringify(result)).not.toContain('revocable')
  })

  it('fails closed when the node registry answer has no rows', async () => {
    const calls = host(() => Response.json({}))
    expect(await workbenchChannelCall(hostCore(), { current: null }, 'computerNodes', {}, calls.fetchImpl))
      .toEqual({ ok: false, code: 'computer_unavailable' })
  })

  it('reuses the shared node channel session for every route', async () => {
    const calls = host(() => Response.json({ configured: true }))
    const session: NodeChannelSession = { current: null }
    await workbenchChannelCall(hostCore(), session, 'status', {}, calls.fetchImpl)
    await workbenchChannelCall(hostCore(), session, 'agentsList', {}, calls.fetchImpl)
    expect(calls.calls.filter(call => call.url.endsWith('/api/v1/login'))).toHaveLength(1)
    expect(session.current).toEqual({ origin, token: sessionToken })
  })

  it('re-authenticates at most once after a 401 and replays the same input', async () => {
    const calls = host((_call, operations) => operations === 1
      ? new Response(JSON.stringify({ error: { code: 'session_required' } }), { status: 401 })
      : Response.json({ applied: true, seq: 9, generation: 2 }))
    const session: NodeChannelSession = { current: null }
    const input = { viewId: 'view-1', controlId: 'control-1', generation: 2, seq: 9, event: { kind: 'key', key: 'enter' } }
    expect(await workbenchChannelCall(hostCore(), session, 'input', input, calls.fetchImpl))
      .toEqual({ ok: true, value: { applied: true, seq: 9, generation: 2 } })
    expect(calls.calls.filter(call => call.url.endsWith('/api/v1/login'))).toHaveLength(2)
    const attempts = calls.operationCalls()
    expect(attempts).toHaveLength(2)
    expect(attempts[1].body).toBe(attempts[0].body)
    expect(attempts[1].headers.get('Authorization')).toBe(`Bearer ${sessionToken}`)
    expect(session.current).toEqual({ origin, token: sessionToken })
  })

  it('never replays an input whose transport outcome is unknown', async () => {
    const failures = [new TypeError('fetch failed'), Object.assign(new Error('deadline elapsed'), { name: 'TimeoutError' })]
    for (const failure of failures) {
      let attempts = 0
      const fetchImpl: NodeFetch = async (input) => {
        if (String(input).endsWith('/api/v1/login')) return Response.json({ token: sessionToken })
        attempts += 1
        throw failure
      }
      const session: NodeChannelSession = { current: null }
      const input = { viewId: 'view-1', controlId: 'control-1', generation: 2, seq: 9, event: { kind: 'key', key: 'enter' } }
      expect(await workbenchChannelCall(hostCore(), session, 'input', input, fetchImpl))
        .toEqual({ ok: false, code: 'computer_unavailable' })
      expect(attempts).toBe(1)
      // A known-good session is not thrown away because one request timed out.
      expect(session.current).toEqual({ origin, token: sessionToken })
    }
  })

  it('does not replay when the error body cannot be read', async () => {
    let attempts = 0
    const fetchImpl: NodeFetch = async (input) => {
      if (String(input).endsWith('/api/v1/login')) return Response.json({ token: sessionToken })
      attempts += 1
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new TypeError('socket closed'))
        }
      }), { status: 502 })
    }
    expect(await workbenchChannelCall(hostCore(), { current: null }, 'agentsList', {}, fetchImpl))
      .toEqual({ ok: false, code: 'computer_unavailable' })
    expect(attempts).toBe(1)
  })

  it('reports session_required when the fresh session is rejected too', async () => {
    const calls = host(() => new Response(JSON.stringify({ error: { code: 'session_required' } }), { status: 401 }))
    const session: NodeChannelSession = { current: null }
    expect(await workbenchChannelCall(hostCore(), session, 'status', {}, calls.fetchImpl))
      .toEqual({ ok: false, code: 'session_required' })
    expect(calls.operationCalls()).toHaveLength(2)
    expect(session.current).toBeNull()
  })

  it('forwards a well-formed Host code and sanitizes the rest', async () => {
    const held = host(() => new Response(JSON.stringify({ error: { code: 'computer_control_held' } }), { status: 409 }))
    expect(await workbenchChannelCall(hostCore(), { current: null }, 'acquire', { viewId: 'view-1', deviceId: 'screen-1' }, held.fetchImpl))
      .toEqual({ ok: false, code: 'computer_control_held' })
    const leaked = host(() => new Response(JSON.stringify({
      error: { code: 'Computer unavailable: /etc/passwd', message: `token=${sessionToken}` }
    }), { status: 500 }))
    expect(await workbenchChannelCall(hostCore(), { current: null }, 'agentsList', {}, leaked.fetchImpl))
      .toEqual({ ok: false, code: 'computer_unavailable' })
    const notJson = host(() => new Response(`<html>boom ${administratorToken}</html>`, { status: 502 }))
    expect(await workbenchChannelCall(hostCore(), { current: null }, 'catalog', {}, notJson.fetchImpl))
      .toEqual({ ok: false, code: 'computer_unavailable' })
  })

  it('reports a closed Host web service as an unavailable computer without fetching anything', async () => {
    const fetchImpl: NodeFetch = async (input) => {
      throw new Error(`unexpected fetch ${String(input)}`)
    }
    expect(await workbenchChannelCall(hostCore(false), { current: null }, 'status', {}, fetchImpl))
      .toEqual({ ok: false, code: 'computer_unavailable' })
  })
})
