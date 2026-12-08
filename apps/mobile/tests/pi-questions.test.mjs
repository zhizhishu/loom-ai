/** Loom mobile Pi questions: the Host's list, the closed answer body, and the queue's
 * expiry/dedupe rules.
 *
 * Node only: `node --test apps/mobile/tests/pi-questions.test.mjs`.
 * No dependency is installed and no external host is contacted; the transport case runs
 * against an owned `127.0.0.1` server, the same harness style the client contract suite uses.
 *
 * The rules asserted here come from the two sources this screen was built from:
 * - reference/mikka-current/hooks/use-factory-questions.ts:48-63,123 — `open`/`waiting_user`
 *   are answerable, `expired` is its own answer, everything else is closed, an identical
 *   retry must address the same answer, and a *different* answer must first read the ledger;
 * - apps/desktop/src/renderer/src/loom-native/pi-questions.ts:16-25 — the question identity
 *   and the `pi.extensionUi.respond` parameter contract, whose Rust owner is
 *   `crates/loom-core/src/pi/extension_ui.rs` (`deny_unknown_fields`).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  HOST_WEB_PROTOCOL_VERSION,
  LoomMobileClient,
  LoomProtocolError,
  LoomRequestError,
  PI_QUESTION_METHODS,
  piAnswerParams,
  piQuestionBlocked,
  piQuestionKey,
  piQuestionUnavailable,
  readPiQuestions
} from '../src/loom/client.mjs';

const MOBILE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'a'.repeat(64);

/** One `pending_ui` item exactly as `crates/loom-core/src/pi/host.rs` composes it. */
function hostQuestion(overrides = {}, request = {}) {
  return {
    threadId: 'loomcamp_thread',
    agentRunId: 'run-1',
    executionEpoch: 2,
    hostInstanceId: 'host-1',
    status: 'waiting_for_user',
    request: { id: 'dialog-1', method: 'select', title: 'Which file?', options: ['A', 'B'], ...request },
    ...overrides
  };
}

function keys(value) {
  return Object.keys(value).sort();
}

function throwsCode(code) {
  return error => error instanceof LoomProtocolError && error.code === code;
}

function session(overrides = {}) {
  return {
    protocolVersion: HOST_WEB_PROTOCOL_VERSION,
    token: TOKEN,
    clientId: 'b'.repeat(64),
    editorProof: 'c'.repeat(64),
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
      const record = { url: request.url, body: raw ? JSON.parse(raw) : null };
      requests.push(record);
      Promise.resolve(handler(record, response)).catch(error => {
        if (!response.headersSent) response.writeHead(500, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { code: 'test_handler_failed', message: String(error) } }));
      });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      server.close();
      await once(server, 'close');
    }
  };
}

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

// ------------------------------------------------------------- identity

test('one question is identified by host, run, epoch and dialog id — never by its text', () => {
  const question = hostQuestion();
  assert.equal(piQuestionKey({ ...question }), piQuestionKey(question));
  // The same dialog id on another epoch is a different question: a re-used id must not
  // collapse two runs into one card.
  assert.notEqual(piQuestionKey({ ...question, executionEpoch: 3 }), piQuestionKey(question));
  assert.notEqual(piQuestionKey({ ...question, agentRunId: 'run-2' }), piQuestionKey(question));
  assert.notEqual(piQuestionKey({ ...question, hostInstanceId: 'host-2' }), piQuestionKey(question));
  assert.notEqual(piQuestionKey({ ...question, request: { ...question.request, id: 'dialog-2' } }), piQuestionKey(question));
  // The title is not identity.
  assert.equal(
    piQuestionKey({ ...question, request: { ...question.request, title: 'Something else' } }),
    piQuestionKey(question)
  );
  assert.equal(typeof piQuestionKey(null), 'string');
});

// ---------------------------------------------------------------- listing

test('a question the Host lists reads as one verified card', () => {
  const read = readPiQuestions([hostQuestion({ agentId: 'agent_2' }, { message: 'Pick one', placeholder: 'x', prefill: 'A' })], 'loomcamp_thread');
  assert.equal(read.ok, true);
  assert.deepEqual(read.value, [
    {
      threadId: 'loomcamp_thread',
      agentRunId: 'run-1',
      executionEpoch: 2,
      hostInstanceId: 'host-1',
      agentId: 'agent_2',
      status: 'waiting_for_user',
      request: {
        id: 'dialog-1',
        method: 'select',
        title: 'Which file?',
        options: ['A', 'B'],
        message: 'Pick one',
        placeholder: 'x',
        prefill: 'A'
      }
    }
  ]);

  // Whatever the Host did not state is null, never invented: no `agentId`, no optional text.
  const bare = readPiQuestions([hostQuestion({}, { id: 'dialog-2', method: 'confirm', title: 'Continue?', options: [] })]);
  assert.equal(bare.ok, true);
  assert.equal(bare.value[0].agentId, null);
  assert.equal(bare.value[0].request.message, null);
  assert.equal(bare.value[0].request.placeholder, null);
  assert.equal(bare.value[0].request.prefill, null);
  assert.deepEqual(bare.value[0].request.options, []);
  // A dialog that stated no options at all reads as none.
  const noOptions = readPiQuestions([{
    threadId: 'loomcamp_thread', agentRunId: 'run-1', executionEpoch: 2, hostInstanceId: 'host-1',
    status: 'waiting_for_user', request: { id: 'dialog-3', method: 'confirm', title: 'Continue?' }
  }]);
  assert.equal(noOptions.ok, true);
  assert.deepEqual(noOptions.value[0].request.options, []);
  // A field of the wrong type is ignored, not coerced.
  const odd = readPiQuestions([hostQuestion({}, { message: 7 })]);
  assert.equal(odd.ok, true);
  assert.equal(odd.value[0].request.message, null);
});

test('another thread’s question is never listed here, and one identity is listed once', () => {
  const read = readPiQuestions([
    hostQuestion(),
    hostQuestion({ threadId: 'loomcamp_other' }),
    // The same identity twice: the first occurrence wins, even with a different title.
    hostQuestion({}, { title: 'Second title' })
  ], 'loomcamp_thread');
  assert.equal(read.ok, true);
  assert.equal(read.value.length, 1);
  assert.equal(read.value[0].request.title, 'Which file?');

  // Without a thread filter every listed question is kept, still deduped by identity.
  const all = readPiQuestions([hostQuestion(), hostQuestion({ threadId: 'loomcamp_other', agentRunId: 'run-2' })]);
  assert.equal(all.value.length, 2);
  // A blank filter is not a thread.
  assert.equal(readPiQuestions([hostQuestion()], '').value.length, 1);
});

test('a list this app cannot read fails whole instead of showing a smaller queue', () => {
  const rejects = [
    null,
    {},
    [null],
    [hostQuestion({ status: '' })],
    [hostQuestion({ status: 7 })],
    [hostQuestion({ threadId: '' })],
    [hostQuestion({ hostInstanceId: '' })],
    [hostQuestion({ executionEpoch: 1.5 })],
    [hostQuestion({ executionEpoch: -1 })],
    [hostQuestion({ executionEpoch: '2' })],
    [hostQuestion({ request: null })],
    [hostQuestion({}, { id: '' })],
    [hostQuestion({}, { title: ' ' })],
    [hostQuestion({}, { method: 'form' })],
    [hostQuestion({}, { method: undefined })],
    [hostQuestion({}, { options: [] })], // select with nothing to select
    [hostQuestion({}, { options: Array.from({ length: 65 }, (_, index) => `o${index}`) })],
    [hostQuestion({}, { options: ['A', ''] })]
  ];
  for (const raw of rejects) {
    const read = readPiQuestions(raw);
    assert.equal(read.ok, false, JSON.stringify(raw));
    assert.match(read.error, /cannot read the question/i);
  }
  // One malformed item fails a list that also holds a good one.
  assert.equal(readPiQuestions([hostQuestion(), hostQuestion({ status: null })]).ok, false);
  // An empty list is a real answer.
  assert.deepEqual(readPiQuestions([], 'loomcamp_thread'), { ok: true, value: [] });
});

// ---------------------------------------------------------------- expiry

test('only a waiting question is answerable, and expiry is its own answer', () => {
  assert.equal(piQuestionUnavailable('waiting_for_user'), null);
  assert.equal(piQuestionUnavailable('open'), null);
  assert.equal(piQuestionUnavailable('waiting_user'), null);
  assert.match(piQuestionUnavailable('expired'), /expired/i);
  assert.match(piQuestionUnavailable('closed'), /closed/i);
  assert.match(piQuestionUnavailable('answered'), /closed/i);
  // Nothing unknown is ever assumed answerable.
  assert.match(piQuestionUnavailable(undefined), /cannot be answered/i);
  assert.match(piQuestionUnavailable(''), /cannot be answered/i);
  assert.match(piQuestionUnavailable(7), /cannot be answered/i);
  for (const method of PI_QUESTION_METHODS) assert.equal(typeof method, 'string');
});

test('an expired, answered or no-longer-listed question is blocked before anything is composed', () => {
  const question = hostQuestion();
  const listed = [question];
  assert.equal(piQuestionBlocked(question, { listed, settled: [] }), null);

  // The card on screen says `expired` while an older listing still carries it: never sent.
  assert.match(piQuestionBlocked({ ...question, status: 'expired' }, { listed, settled: [] }), /expired/i);
  // This screen already answered it: never sent again.
  assert.match(piQuestionBlocked(question, { listed, settled: [piQuestionKey(question)] }), /already answered/i);
  // A stale card the Host's latest read no longer lists: nothing is sent.
  assert.match(piQuestionBlocked(question, { listed: [], settled: [] }), /no longer lists/i);
  assert.match(piQuestionBlocked(question, { listed: [hostQuestion({}, { id: 'another' })], settled: [] }), /no longer lists/i);
  // A blocked question is never answerable just because the caller passed nothing.
  assert.match(piQuestionBlocked(question), /no longer lists/i);
  assert.match(piQuestionBlocked(undefined, { listed }), /cannot be answered/i);

  // A question still listed and still waiting passes, whatever else is settled.
  assert.equal(
    piQuestionBlocked(question, { listed: [question], settled: [piQuestionKey(hostQuestion({}, { id: 'other' }))] }),
    null
  );
});

// ------------------------------------------------------------ answer body

test('a select answer is exactly the closed ExtensionUiAnswer body, and a real option', () => {
  const question = hostQuestion();
  const body = piAnswerParams(question, { value: 'B' });
  assert.deepEqual(keys(body), ['agentRunId', 'executionEpoch', 'hostInstanceId', 'requestId', 'threadId', 'value']);
  assert.deepEqual(body, {
    threadId: 'loomcamp_thread',
    agentRunId: 'run-1',
    executionEpoch: 2,
    hostInstanceId: 'host-1',
    requestId: 'dialog-1',
    value: 'B'
  });
  // An option the question never offered is refused here, before the wire.
  assert.throws(() => piAnswerParams(question, { value: 'C' }), throwsCode('invalid_payload'));
  assert.throws(() => piAnswerParams(question, { value: 2 }), throwsCode('invalid_payload'));
  assert.throws(() => piAnswerParams(question, { value: 'A', confirmed: true }), throwsCode('invalid_payload'));
  // Nothing but the closed fields rides along.
  assert.deepEqual(keys(piAnswerParams(question, { value: 'A', extra: 'ignored' })), [
    'agentRunId', 'executionEpoch', 'hostInstanceId', 'requestId', 'threadId', 'value'
  ]);
});

test('confirm, input and editor answers carry exactly their own field', () => {
  const confirm = hostQuestion({}, { id: 'dialog-c', method: 'confirm', title: 'Continue?', options: [] });
  assert.deepEqual(piAnswerParams(confirm, { confirmed: false }), {
    threadId: 'loomcamp_thread', agentRunId: 'run-1', executionEpoch: 2, hostInstanceId: 'host-1', requestId: 'dialog-c', confirmed: false
  });
  assert.throws(() => piAnswerParams(confirm, { value: 'yes' }), throwsCode('invalid_payload'));
  assert.throws(() => piAnswerParams(confirm, { confirmed: 'yes' }), throwsCode('invalid_payload'));

  for (const method of ['input', 'editor']) {
    const question = hostQuestion({}, { id: `dialog-${method}`, method, title: 'Name?', options: [] });
    assert.deepEqual(piAnswerParams(question, { value: '' }), {
      threadId: 'loomcamp_thread', agentRunId: 'run-1', executionEpoch: 2, hostInstanceId: 'host-1', requestId: `dialog-${method}`, value: ''
    });
    assert.throws(() => piAnswerParams(question, { confirmed: true }), throwsCode('invalid_payload'));
  }
});

test('a cancellation is a bare cancelled: true, and a broken question is never answered', () => {
  const question = hostQuestion();
  assert.deepEqual(piAnswerParams(question, { cancelled: true }), {
    threadId: 'loomcamp_thread', agentRunId: 'run-1', executionEpoch: 2, hostInstanceId: 'host-1', requestId: 'dialog-1', cancelled: true
  });
  assert.throws(() => piAnswerParams(question, { cancelled: true, value: 'A' }), throwsCode('invalid_payload'));
  assert.throws(() => piAnswerParams(question, { cancelled: false }), throwsCode('invalid_payload'));
  assert.throws(() => piAnswerParams(question, {}), throwsCode('invalid_payload'));
  assert.throws(() => piAnswerParams(question, null), throwsCode('invalid_payload'));

  // The identity and epoch must be real before an answer exists at all.
  assert.throws(() => piAnswerParams({ ...question, threadId: '' }, { value: 'A' }), throwsCode('invalid_payload'));
  assert.throws(() => piAnswerParams({ ...question, hostInstanceId: '  ' }, { value: 'A' }), throwsCode('invalid_payload'));
  assert.throws(() => piAnswerParams({ ...question, request: { ...question.request, id: '' } }, { value: 'A' }), throwsCode('invalid_payload'));
  assert.throws(() => piAnswerParams({ ...question, executionEpoch: 1.5 }, { value: 'A' }), throwsCode('invalid_payload'));
  assert.throws(() => piAnswerParams({ ...question, executionEpoch: -2 }, { value: 'A' }), throwsCode('invalid_payload'));
  assert.throws(() => piAnswerParams({ ...question, request: { ...question.request, method: 'form' } }, { value: 'A' }), throwsCode('invalid_payload'));
  assert.throws(() => piAnswerParams(null, { value: 'A' }), throwsCode('invalid_payload'));
});

// -------------------------------------------------------------- transport

test('the client reads and answers questions with the Host’s own two operations', async () => {
  const question = hostQuestion();
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session());
    if (request.body.operation === 'pi.extensionUi.pending') return json(response, 200, { result: [question] });
    return json(response, 200, { result: { status: 'sent' } });
  });
  try {
    const client = new LoomMobileClient(server.origin);
    await client.login(TOKEN);

    assert.deepEqual(await client.listPiQuestions('loomcamp_thread'), [question]);
    assert.equal(server.requests[1].body.operation, 'pi.extensionUi.pending');
    assert.deepEqual(server.requests[1].body.params, { threadId: 'loomcamp_thread' });

    // No thread named: the Host's whole pending set, with no invented param.
    await client.listPiQuestions();
    assert.deepEqual(server.requests[2].body.params, {});

    assert.deepEqual(await client.respondPiQuestion(question, { value: 'B' }), { status: 'sent' });
    assert.equal(server.requests[3].body.operation, 'pi.extensionUi.respond');
    // The wire body is asserted literally, not by re-calling the builder.
    assert.deepEqual(server.requests[3].body.params, {
      threadId: 'loomcamp_thread',
      agentRunId: 'run-1',
      executionEpoch: 2,
      hostInstanceId: 'host-1',
      requestId: 'dialog-1',
      value: 'B'
    });
  } finally {
    await server.close();
  }
});

test('a refused answer is reported once and never retried', async () => {
  const question = hostQuestion();
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session());
    return json(response, 200, { error: { code: 'request_failed', message: 'Pi dialog expired' } });
  });
  try {
    const client = new LoomMobileClient(server.origin);
    await client.login(TOKEN);
    const error = await client.respondPiQuestion(question, { value: 'A' }).then(() => null, failure => failure);
    assert.ok(error instanceof LoomRequestError, String(error));
    assert.equal(error.message, 'Pi dialog expired');
    // Exactly one attempt: an expired or consumed dialog is never answered twice.
    assert.equal(server.requests.filter(entry => entry.body?.operation === 'pi.extensionUi.respond').length, 1);
    // A body this app cannot vouch for never reaches the wire at all.
    const before = server.requests.length;
    await assert.rejects(client.respondPiQuestion(question, { value: 'not offered' }), throwsCode('invalid_payload'));
    assert.equal(server.requests.length, before);
  } finally {
    await server.close();
  }
});

// ----------------------------------------------------------------- screen

test('the thread screen answers through the client contract and the queue gate only', () => {
  const source = fs.readFileSync(path.join(MOBILE_ROOT, 'app/thread/[id].tsx'), 'utf8');
  assert.match(source, /readPiQuestions\(await client\.listPiQuestions\(threadId\), threadId\)/);
  assert.match(source, /piQuestionBlocked\(question, \{/);
  assert.match(source, /await client\.respondPiQuestion\(question, response\)/);
  // The operation names live in the transport; a screen never spells them.
  assert.doesNotMatch(source, /pi\.extensionUi\./);
  // A settled question is remembered, so a late listing cannot offer it again.
  assert.match(source, /answeredQuestions\.current\.add\(key\)/);
  // No timer is invented: the list is re-read on Host invalidations only.
  assert.doesNotMatch(source, /setInterval\([^)]*loadQuestions/);
});
