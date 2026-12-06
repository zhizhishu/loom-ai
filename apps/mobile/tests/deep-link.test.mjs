/** Loom mobile deep-link reader tests.
 *
 * Node only: `node --test apps/mobile/tests/deep-link.test.mjs`.
 * No dependency is installed and nothing outside this process is touched.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseLoomDeepLink, INVALID_DEEP_LINK_REASON, MAX_THREAD_ID_LENGTH } from '../src/loom/deep-link.mjs';

const INVALID = { kind: 'invalid', reason: INVALID_DEEP_LINK_REASON };

test('both home spellings are home, and nothing else is', () => {
  assert.deepEqual(parseLoomDeepLink('loom://'), { kind: 'home' });
  assert.deepEqual(parseLoomDeepLink('loom:///'), { kind: 'home' });
  for (const rejected of ['loom://home', 'loom:////', 'loom:///x', 'loom:///thread/t1']) {
    assert.deepEqual(parseLoomDeepLink(rejected), INVALID, rejected);
  }
});

test('sign-in is one literal route', () => {
  assert.deepEqual(parseLoomDeepLink('loom://sign-in'), { kind: 'sign-in' });
  for (const rejected of ['loom://sign-in/', 'loom://sign-in/x', 'loom://sign_in', 'loom://signin', 'loom:///sign-in', 'loom://SIGN-IN']) {
    assert.deepEqual(parseLoomDeepLink(rejected), INVALID, rejected);
  }
});

test('a thread id is ASCII alnum first, then alnum dot underscore hyphen, at most 128', () => {
  assert.equal(MAX_THREAD_ID_LENGTH, 128);
  assert.deepEqual(parseLoomDeepLink('loom://thread/t1'), { kind: 'thread', threadId: 't1' });
  assert.deepEqual(parseLoomDeepLink('loom://thread/9'), { kind: 'thread', threadId: '9' });
  assert.deepEqual(parseLoomDeepLink('loom://thread/a.b_c-D9'), { kind: 'thread', threadId: 'a.b_c-D9' });

  const longest = 'a'.repeat(MAX_THREAD_ID_LENGTH);
  assert.deepEqual(parseLoomDeepLink(`loom://thread/${longest}`), { kind: 'thread', threadId: longest });
  assert.deepEqual(parseLoomDeepLink(`loom://thread/${longest}a`), INVALID);

  // The id is handed on verbatim: no case folding, no decoding, no trimming.
  assert.deepEqual(parseLoomDeepLink('loom://thread/T1.Ab_C'), { kind: 'thread', threadId: 'T1.Ab_C' });
  for (const rejected of [
    'loom://thread', 'loom://thread/', 'loom://thread/.', 'loom://thread/..', 'loom://thread/.a',
    'loom://thread/_a', 'loom://thread/-a', 'loom://thread/t 1', 'loom://thread/t1é', 'loom://thread/线程',
  ]) {
    assert.deepEqual(parseLoomDeepLink(rejected), INVALID, rejected);
  }
});

test('a canonical loomcamp_ Thread ID is one route carrying the exact id', () => {
  // `loomcamp_` plus 26 canonical base32 characters is the whole Thread ID the
  // Host mints (35 characters). The router never re-decodes it, so the spelling
  // the Host minted is the spelling the thread screen receives; the canonical
  // suffix rule itself stays the Host parser's, not a second grammar here.
  const id = 'loomcamp_01h47kvsy5fk1shh6w1g60eec0';
  assert.equal(id.length, 35);
  assert.deepEqual(parseLoomDeepLink(`loom://thread/${id}`), { kind: 'thread', threadId: id });
  // No case folding and no prefix stripping on the way through.
  assert.deepEqual(parseLoomDeepLink(`loom://thread/${id.toUpperCase()}`), { kind: 'thread', threadId: id.toUpperCase() });

  // The id is one segment: a suffix, a query, a fragment or a doubled separator
  // is not a route rather than a repaired id.
  for (const rejected of [
    `loom://thread/${id}/extra`,
    `loom://thread/${id}?x=1`,
    `loom://thread/${id}#frag`,
    `loom://thread//${id}`,
    `loom://thread/${id} extra`,
  ]) {
    assert.deepEqual(parseLoomDeepLink(rejected), INVALID, rejected);
  }

  // The 128-character thread-id bound is unchanged, so a canonical Thread ID has
  // ample room and a runaway one is still refused.
  const longest = id.padEnd(MAX_THREAD_ID_LENGTH, 'a');
  assert.deepEqual(parseLoomDeepLink(`loom://thread/${longest}`), { kind: 'thread', threadId: longest });
  assert.deepEqual(parseLoomDeepLink(`loom://thread/${id.padEnd(MAX_THREAD_ID_LENGTH + 1, 'a')}`), INVALID);
});

test('userinfo, escapes, traversal, query, fragment and extra segments are refused, not repaired', () => {
  for (const rejected of [
    'loom://user@thread/t1',
    'loom://user:pass@thread/t1',
    'loom://@thread/t1',
    'loom://thread/t1?x=1',
    'loom://thread/t1?',
    'loom://thread/t1#frag',
    'loom://thread/t1#',
    'loom://thread/a%2Fb',
    'loom://thread/%2e%2e',
    'loom://thread/t%31',
    'loom://thread/a\\b',
    'loom://thread/../t1',
    'loom://thread/t1/..',
    'loom://thread/./t1',
    'loom://thread/t1/',
    'loom://thread/a/b',
    'loom://thread//t1',
    'loom://thread/t1 extra',
    'loom://thread:8080/t1',
    'loom://evil.example/thread/t1',
  ]) {
    assert.deepEqual(parseLoomDeepLink(rejected), INVALID, rejected);
  }
});

test('only a loom:// link can be a route', () => {
  assert.deepEqual(parseLoomDeepLink('LOOM://thread/t1'), { kind: 'thread', threadId: 't1' });
  assert.deepEqual(parseLoomDeepLink('LoOm://'), { kind: 'home' });
  // The scheme is a case-insensitive URL token; the route behind it is not.
  assert.deepEqual(parseLoomDeepLink('loom://Thread/t1'), INVALID);
  for (const rejected of [
    '', 'not a link', 'https://thread/t1', 'loom:thread/t1', 'loom:/thread/t1', 'loomx://thread/t1',
    'LOOM://thread/t1/', 'javascript:loom://sign-in',
  ]) {
    assert.deepEqual(parseLoomDeepLink(rejected), INVALID, rejected);
  }
});

test('whitespace and control characters are never smuggling aids', () => {
  for (const rejected of [
    'loom://sig\tn-in', 'loom://sign-in\n', 'loom://sign-\rin', ' loom://sign-in', 'loom://sign-in ',
    'loom://thread/t1\n', 'loom://thread\t/t1', 'loom://thread/t1\t',
  ]) {
    assert.deepEqual(parseLoomDeepLink(rejected), INVALID, JSON.stringify(rejected));
  }
});

test('anything that is not a string, or is unreasonably long, is not a link', () => {
  for (const rejected of [undefined, null, 42, true, {}, [], { toString: () => 'loom://sign-in' }]) {
    assert.deepEqual(parseLoomDeepLink(rejected), INVALID);
  }
  assert.deepEqual(parseLoomDeepLink(`loom://thread/${'a'.repeat(4096)}`), INVALID);
  assert.deepEqual(parseLoomDeepLink(`loom://${'a'.repeat(4096)}`), INVALID);
});

test('a refusal is one fixed reason that never quotes the link', () => {
  assert.equal(INVALID_DEEP_LINK_REASON, 'Not a Loom app link.');
  for (const raw of [
    'loom://thread/t1?token=s3cret', 'loom://user:s3cret@thread/t1', 'https://elsewhere.example/s3cret',
    `loom://thread/${'a'.repeat(200)}`, 'loom://sign-in#s3cret',
  ]) {
    const result = parseLoomDeepLink(raw);
    assert.deepEqual(result, INVALID, raw);
    assert.equal(JSON.stringify(result).includes('s3cret'), false, raw);
  }
});

test('every kind has exactly the fields it owns', () => {
  assert.deepEqual(Object.keys(parseLoomDeepLink('loom://')), ['kind']);
  assert.deepEqual(Object.keys(parseLoomDeepLink('loom://sign-in')), ['kind']);
  assert.deepEqual(Object.keys(parseLoomDeepLink('loom://thread/t1')), ['kind', 'threadId']);
  assert.deepEqual(Object.keys(parseLoomDeepLink('loom://thread/t1/')), ['kind', 'reason']);
  assert.equal(parseLoomDeepLink('loom://sign-in').threadId, undefined);
  assert.equal(parseLoomDeepLink('loom://').threadId, undefined);
});
