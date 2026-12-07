/** Loom mobile: a paired node's screen over this app's own Session.
 *
 * Node only: `node --test apps/mobile/tests/computer-node-client.test.mjs`.
 *
 * Every case runs against an owned `127.0.0.1` server on an ephemeral port, which is the
 * only place this suite speaks plaintext. What is proved here is the wiring a phone needs:
 * the node list and every computer call ride the one Session Bearer this client already
 * holds, the bodies are the Host's own closed DTOs, a real PNG answer becomes a picture, and
 * a 401 drops authentication instead of inventing a retry.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';

import { LoomMobileClient, LoomSessionRequired, HOST_WEB_PROTOCOL_VERSION } from '../src/loom/client.mjs';
import { toPngDataUrl } from '../src/loom/computer.mjs';

const TOKEN = 'a'.repeat(64);
const EDITOR = { clientId: 'b'.repeat(64), proof: 'c'.repeat(64) };
const NODE = 'node_a-1';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function session(overrides = {}) {
  return {
    protocolVersion: HOST_WEB_PROTOCOL_VERSION,
    token: TOKEN,
    clientId: EDITOR.clientId,
    editorProof: EDITOR.proof,
    ownerId: 'owner-1',
    ...overrides
  };
}

/** An owned loopback server; `requests` keeps every body so a test can assert what was sent. */
async function loopback(handler) {
  const requests = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const record = { method: request.method, url: request.url, headers: request.headers, raw, body: raw ? JSON.parse(raw) : null };
      requests.push(record);
      try {
        handler(record, response, requests);
      } catch (error) {
        if (!response.headersSent) response.writeHead(500, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { code: 'test_handler_failed', message: String(error) } }));
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: async () => { server.closeAllConnections?.(); server.close(); await once(server, 'close'); }
  };
}

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

function png(response, headers = {}, bytes = PNG) {
  response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(bytes.length), ...headers });
  response.end(bytes);
}

const FRAME_HEADERS = {
  'x-loom-computer-bounds': '0,0,1920,1080',
  'x-loom-computer-width': '960',
  'x-loom-computer-height': '540',
  'x-loom-computer-frame-seq': '3',
  'x-loom-computer-captured-at': '1700000000000'
};

test('the node list and every computer call ride the one Session this client holds', async () => {
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session());
    if (request.url === '/api/v1/nodes') {
      return json(response, 200, {
        nodes: [
          { nodeId: NODE, displayName: 'Studio', status: 'online', os: 'macos', computer: { advertised: true, version: 1 }, revokedAt: null },
          { nodeId: 'node_b', displayName: 'Office', status: 'offline', os: null, computer: { advertised: true, version: 1 }, revokedAt: null }
        ]
      });
    }
    if (request.url === `/api/v1/computer/nodes/${NODE}`) {
      return json(response, 200, {
        configured: true, ready: true, reason: null,
        device: { deviceId: 'sha256:dev', platform: 'macos', bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
        limits: { minFrameIntervalMs: 200, maxTextCodepoints: 2048, controlTotalSeconds: 300 },
        nodeId: NODE, target: 'node'
      });
    }
    if (request.url === `/api/v1/computer/nodes/${NODE}/view`) {
      return json(response, 200, { viewId: 'view-1', deviceId: 'sha256:dev', platform: 'macos', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, serverTime: 1700000000000 });
    }
    if (request.url === `/api/v1/computer/nodes/${NODE}/frame`) return png(response, FRAME_HEADERS);
    if (request.url === `/api/v1/computer/nodes/${NODE}/control`) {
      return json(response, 200, { viewId: 'view-1', controlId: 'control-1', generation: 1, expiresAt: 1700000030000, totalDeadline: 1700000300000, seq: 0, serverTime: 1700000000000 });
    }
    if (request.url === `/api/v1/computer/nodes/${NODE}/control/heartbeat`) {
      return json(response, 200, { viewId: 'view-1', controlId: 'control-1', generation: 1, expiresAt: 1700000060000, totalDeadline: 1700000300000 });
    }
    if (request.url === `/api/v1/computer/nodes/${NODE}/control/release`) return json(response, 200, { released: true });
    if (request.url === `/api/v1/computer/nodes/${NODE}/view/stop`) return json(response, 200, { stopped: true });
    if (request.url === `/api/v1/computer/nodes/${NODE}/input`) return json(response, 200, { applied: true, seq: request.body.seq, generation: request.body.generation });
    return json(response, 404, { error: { code: 'unknown_route' } });
  });
  try {
    const client = new LoomMobileClient(server.origin);
    await client.login(TOKEN);

    const listed = await client.listNodes();
    assert.deepEqual(listed.nodes.map(node => [node.nodeId, node.status, node.computer.advertised]), [[NODE, 'online', true], ['node_b', 'offline', true]]);
    // A read is a GET, with the Session and no body at all.
    const read = server.requests[1];
    assert.equal(read.method, 'GET');
    assert.equal(read.url, '/api/v1/nodes');
    assert.equal(read.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(read.body, null);

    const port = client.remoteComputer(NODE);
    const status = await port.status();
    assert.equal(status.device.deviceId, 'sha256:dev');

    const view = await port.startView('sha256:dev');
    assert.equal(view.viewId, 'view-1');

    const signal = new AbortController().signal;
    const frame = await port.frame('view-1', signal);
    // A real PNG answer over HTTP: metadata read from the headers, bytes read from the body.
    assert.deepEqual(frame.bounds, { x: 0, y: 0, width: 1920, height: 1080 });
    assert.equal(frame.width, 960);
    assert.equal(frame.height, 540);
    assert.equal(frame.seq, 3);
    assert.equal(frame.capturedAt, 1700000000000);
    assert.deepEqual([...frame.bytes], [...PNG]);
    assert.ok(toPngDataUrl(frame.bytes).startsWith('data:image/png;base64,'));

    await port.acquire('view-1', 'sha256:dev');
    await port.heartbeat({ viewId: 'view-1', controlId: 'control-1', generation: 1 });
    const ack = await port.input({ viewId: 'view-1', controlId: 'control-1', generation: 1 }, 1, { kind: 'key', key: 'enter' });
    assert.deepEqual(ack, { applied: true, seq: 1, generation: 1 });
    await port.release({ viewId: 'view-1', controlId: 'control-1', generation: 1 });
    await port.stop('view-1');

    const computer = server.requests.filter(entry => entry.url.startsWith('/api/v1/computer/nodes/'));
    assert.deepEqual(computer.map(entry => entry.url), [
      `/api/v1/computer/nodes/${NODE}`,
      `/api/v1/computer/nodes/${NODE}/view`,
      `/api/v1/computer/nodes/${NODE}/frame`,
      `/api/v1/computer/nodes/${NODE}/control`,
      `/api/v1/computer/nodes/${NODE}/control/heartbeat`,
      `/api/v1/computer/nodes/${NODE}/input`,
      `/api/v1/computer/nodes/${NODE}/control/release`,
      `/api/v1/computer/nodes/${NODE}/view/stop`
    ]);
    // The Host's own closed bodies, exactly — no invented field, no second credential.
    assert.deepEqual(computer[0].body, {});
    assert.deepEqual(computer[1].body, { consent: true, deviceId: 'sha256:dev' });
    assert.deepEqual(computer[2].body, { viewId: 'view-1', consent: true });
    assert.deepEqual(computer[3].body, { viewId: 'view-1', deviceId: 'sha256:dev', consent: true, ttlSeconds: 30 });
    assert.deepEqual(computer[4].body, { viewId: 'view-1', controlId: 'control-1', generation: 1, consent: true });
    assert.deepEqual(computer[5].body, { viewId: 'view-1', controlId: 'control-1', generation: 1, seq: 1, consent: true, event: { kind: 'key', key: 'enter' } });
    assert.deepEqual(computer[6].body, { viewId: 'view-1', controlId: 'control-1', generation: 1 });
    assert.deepEqual(computer[7].body, { viewId: 'view-1' });
    for (const entry of computer) {
      assert.equal(entry.method, 'POST', entry.url);
      assert.equal(entry.headers.authorization, `Bearer ${TOKEN}`, entry.url);
      assert.equal(entry.url.includes('?'), false, 'the Host refuses any query on these routes');
    }
  } finally { await server.close(); }
});

test('a node call is refused before the wire when the node id is not addressable', async () => {
  const server = await loopback((request, response) => json(response, 200, session()));
  try {
    const client = new LoomMobileClient(server.origin);
    await client.login(TOKEN);
    const sent = server.requests.length;
    for (const bad of ['', 'a/b', '../x', 'n?x=1', 'n'.repeat(129)]) {
      assert.throws(() => client.remoteComputer(bad), error => error.code === 'invalid_node_id', bad);
    }
    assert.equal(server.requests.length, sent, 'nothing was sent for an unusable node id');
  } finally { await server.close(); }
});

test('a 401 on a node call drops this Session and is never retried', async () => {
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session());
    if (request.url === '/api/v1/nodes') return json(response, 200, { nodes: [] });
    return json(response, 401, { error: { code: 'session_expired' } });
  });
  try {
    const client = new LoomMobileClient(server.origin);
    await client.login(TOKEN);
    await client.listNodes();
    const port = client.remoteComputer(NODE);
    await assert.rejects(port.status(), LoomSessionRequired);
    assert.equal(client.authenticated, false);
    assert.equal(client.connectionState, 'unauthenticated');
    const sent = server.requests.length;
    // Signed out: the port cannot send anything at all, so no half-authenticated call exists.
    await assert.rejects(port.status(), LoomSessionRequired);
    assert.equal(server.requests.length, sent);
    assert.equal(server.requests.filter(entry => entry.url === `/api/v1/computer/nodes/${NODE}`).length, 1);
  } finally { await server.close(); }
});

test('a frame reply that is not a bounded PNG is refused, not painted', async () => {
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session());
    if (request.url === '/api/v1/nodes') return json(response, 200, { nodes: [] });
    if (request.url === `/api/v1/computer/nodes/${NODE}/frame`) return png(response, { ...FRAME_HEADERS, 'x-loom-computer-bounds': '0,0,1920' });
    return json(response, 200, {});
  });
  try {
    const client = new LoomMobileClient(server.origin);
    await client.login(TOKEN);
    const port = client.remoteComputer(NODE);
    await assert.rejects(port.frame('view-1'), error => error.code === 'computer_frame_invalid');
  } finally { await server.close(); }
});
