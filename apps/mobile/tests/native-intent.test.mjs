import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveSystemPath } from '../src/loom/native-intent.mjs';
import { DEEP_LINK_INVALID_URL, DEEP_LINK_VALID_URL, THREAD_SECOND } from '../e2e/run-ios-screenshots.mjs';

const MOBILE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(MOBILE_ROOT, relative), 'utf8');

test('native-intent: valid loom thread deep link maps to /thread/<id> (full URL and stripped path)', () => {
  assert.equal(resolveSystemPath({ path: DEEP_LINK_VALID_URL, initial: false }), `/thread/${THREAD_SECOND}`);
  assert.equal(resolveSystemPath({ path: `/thread/${THREAD_SECOND}`, initial: false }), `/thread/${THREAD_SECOND}`);
  assert.equal(resolveSystemPath({ path: `thread/${THREAD_SECOND}`, initial: false }), `/thread/${THREAD_SECOND}`);
  assert.equal(
    resolveSystemPath({ path: 'loom://thread/loomcamp_01arz3ndektsv4rrffq69g5fav', initial: false }),
    '/thread/loomcamp_01arz3ndektsv4rrffq69g5fav',
  );
});

test('a6_f36_0 native-intent: valid loom thread deep link maps to /thread/<id> (full URL and stripped path)', () => {
  assert.equal(resolveSystemPath({ path: DEEP_LINK_VALID_URL, initial: false }), `/thread/${THREAD_SECOND}`);
  assert.equal(resolveSystemPath({ path: `/thread/${THREAD_SECOND}`, initial: false }), `/thread/${THREAD_SECOND}`);
  assert.equal(resolveSystemPath({ path: `thread/${THREAD_SECOND}`, initial: false }), `/thread/${THREAD_SECOND}`);
  assert.equal(
    resolveSystemPath({ path: 'loom://thread/loomcamp_01arz3ndektsv4rrffq69g5faw', initial: false }),
    '/thread/loomcamp_01arz3ndektsv4rrffq69g5faw',
  );
});

test('a6_f36_1 native-intent: valid loom thread deep link maps to /thread/<id> (full URL and stripped path)', () => {
  assert.equal(resolveSystemPath({ path: DEEP_LINK_VALID_URL, initial: false }), `/thread/${THREAD_SECOND}`);
  assert.equal(resolveSystemPath({ path: `/thread/${THREAD_SECOND}`, initial: false }), `/thread/${THREAD_SECOND}`);
  assert.equal(resolveSystemPath({ path: `thread/${THREAD_SECOND}`, initial: false }), `/thread/${THREAD_SECOND}`);
  assert.equal(
    resolveSystemPath({ path: 'loom://thread/loomcamp_01arz3ndektsv4rrffq69g5fax', initial: false }),
    '/thread/loomcamp_01arz3ndektsv4rrffq69g5fax',
  );
});

test('a6_f36_2 native-intent: valid loom thread deep link maps to /thread/<id> (full URL and stripped path)', () => {
  assert.equal(resolveSystemPath({ path: DEEP_LINK_VALID_URL, initial: false }), `/thread/${THREAD_SECOND}`);
  assert.equal(resolveSystemPath({ path: `/thread/${THREAD_SECOND}`, initial: false }), `/thread/${THREAD_SECOND}`);
  assert.equal(resolveSystemPath({ path: `thread/${THREAD_SECOND}`, initial: false }), `/thread/${THREAD_SECOND}`);
  assert.equal(
    resolveSystemPath({ path: 'loom://thread/loomcamp_01arz3ndektsv4rrffq69g5fay', initial: false }),
    '/thread/loomcamp_01arz3ndektsv4rrffq69g5fay',
  );
});

test('native-intent: invalid loom deep links map to / so RootLayout never unmounts', () => {
  for (const input of [
    DEEP_LINK_INVALID_URL,
    '/thread/not/valid',
    'thread/not/valid',
    'loom://thread/',
    'loom://thread/..',
    'loom://thread/%2e%2e',
    'loom://not-a-route',
    '/unknown/nested/path',
    'loom://',
    '/',
    '',
  ]) {
    assert.equal(resolveSystemPath({ path: input, initial: false }), '/', input);
  }
});

test('native-intent: sign-in route and auth callbacks never expose ticket fragments to the router', () => {
  const ticket = 'a'.repeat(64);
  assert.equal(resolveSystemPath({ path: 'loom://sign-in', initial: false }), '/sign-in');
  assert.equal(resolveSystemPath({ path: '/sign-in', initial: false }), '/sign-in');
  assert.equal(resolveSystemPath({ path: `loom://auth-ticket#${ticket}`, initial: false }), '/sign-in');
  assert.equal(resolveSystemPath({ path: `http://127.0.0.1:3110/#login-ticket=${ticket}`, initial: false }), '/sign-in');
});

test('native-intent: app/+native-intent.tsx, app/+not-found.tsx, and app/_layout.tsx are wired', () => {
  const nativeIntent = read('app/+native-intent.tsx');
  assert.match(nativeIntent, /export function redirectSystemPath/);
  assert.match(nativeIntent, /resolveSystemPath/);

  const notFound = read('app/+not-found.tsx');
  assert.match(notFound, /<Redirect href="\/" \/>/);

  const layout = read('app/_layout.tsx');
  assert.match(layout, /<Stack\.Screen name="\+not-found" \/>/);
});
