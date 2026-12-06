/** Hermes secure-random regression tests: the gap filler, and the fail-closed gate it feeds.
 *
 * Node only, install-free: `node --test apps/mobile/tests/ensure-crypto.test.mjs`.
 * No simulator, no Xcode and no dependency is touched: the shipped
 * `src/ui/ensure-crypto.mjs` is driven with a fake global and an injected provider, and
 * the REAL `newCommandId()` from `src/loom/client.mjs` is called against the result.
 *
 * A runtime here is a plain object, so the pure cases never touch this process. The four
 * cases that must go through `newCommandId()` — which reads `globalThis.crypto` — swap
 * that property, prove the swap took hold (a silent no-op would make every assertion
 * vacuous), and restore the exact original descriptor in `finally`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ensureSecureCrypto } from '../src/ui/ensure-crypto.mjs';
import { LoomProtocolError, newCommandId } from '../src/loom/client.mjs';

const MOBILE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(MOBILE_ROOT, relative), 'utf8');

/** The shape `commands.reconcile` will recognise; `src/loom/client.mjs` COMMAND_ID. */
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const INJECTED_UUID = '3f9a4c1e-7b2d-4a55-9c1f-0d8e6b4a2c11';

const providerUUID = () => INJECTED_UUID;
const providerBytes = (bytes) => { bytes.fill(0xab); return bytes; };

/** The original `globalThis.crypto` descriptor, restored by every swap below. */
const NATIVE_CRYPTO = Object.getOwnPropertyDescriptor(globalThis, 'crypto');

/** Runs `body` with `globalThis.crypto` replaced, restoring the exact descriptor after. */
function withGlobalCrypto(value, body) {
  Object.defineProperty(globalThis, 'crypto', { value, configurable: true, writable: true, enumerable: false });
  try {
    assert.equal(globalThis.crypto, value, 'the runtime simulation must actually take hold');
    return body();
  } finally {
    if (NATIVE_CRYPTO) Object.defineProperty(globalThis, 'crypto', NATIVE_CRYPTO);
    else delete globalThis.crypto;
  }
}

/** The code `newCommandId()` refuses with, or null when it minted an id. */
function refusalCode() {
  try {
    newCommandId();
    return null;
  } catch (error) {
    return error?.code ?? error?.name ?? String(error);
  }
}

// ---- filling the gap --------------------------------------------------------

test('Hermes with no crypto at all: the injected provider lets newCommandId mint a v4', () => {
  withGlobalCrypto(undefined, () => {
    // The fixture is a genuine no-secure-random runtime before anything is installed.
    assert.equal(refusalCode(), 'no_secure_random');

    const installed = ensureSecureCrypto(globalThis, { randomUUID: providerUUID, getRandomValues: providerBytes });

    assert.equal(globalThis.crypto, installed, 'the runtime now carries the filled crypto object');
    assert.equal(installed.randomUUID, providerUUID, 'the provider function itself is installed, unwrapped');
    assert.equal(installed.getRandomValues, providerBytes);
    // randomUUID is preferred by newCommandId, so the injected value is returned verbatim.
    assert.equal(newCommandId(), INJECTED_UUID);
  });
});

test('a getRandomValues-only provider still yields a v4 command id through newCommandId', () => {
  withGlobalCrypto(undefined, () => {
    const installed = ensureSecureCrypto(globalThis, { getRandomValues: providerBytes });

    assert.equal('randomUUID' in installed, false, 'nothing is invented for the missing method');
    const id = newCommandId();
    // 0xab everywhere, with the version and variant nibbles the Host requires.
    assert.equal(id, 'abababab-abab-4bab-abab-abababababab');
    assert.match(id, UUID_V4);
  });
});

test('an existing crypto.getRandomValues is never replaced; only the missing method is filled', () => {
  const calls = [];
  const existing = {
    getRandomValues(bytes) { calls.push('runtime'); bytes.fill(0x11); return bytes; }
  };
  const world = { crypto: existing };
  const injectedUUID = () => { calls.push('provider'); return INJECTED_UUID; };

  const installed = ensureSecureCrypto(world, {
    getRandomValues(bytes) { calls.push('provider'); return bytes; },
    randomUUID: injectedUUID
  });

  assert.equal(installed, existing, 'the crypto object is the runtime\'s own, not a rebuilt copy');
  assert.equal(world.crypto, existing);
  assert.equal(world.crypto.getRandomValues, existing.getRandomValues, 'an existing method is untouched');
  assert.equal(world.crypto.randomUUID, injectedUUID, 'only the absent method was filled');
  assert.deepEqual(calls, [], 'filling never calls the provider');
});

test('this process\'s Node crypto is left exactly as it is', () => {
  const before = globalThis.crypto;
  const { randomUUID, getRandomValues } = before;
  assert.equal(typeof randomUUID, 'function');
  assert.equal(typeof getRandomValues, 'function');

  const installed = ensureSecureCrypto(globalThis, {
    randomUUID: () => { throw new Error('the native crypto must be preferred'); },
    getRandomValues: () => { throw new Error('the native crypto must be preferred'); }
  });

  // Also proves the swap helper above restored the real descriptor.
  assert.equal(installed, before);
  assert.equal(globalThis.crypto, before);
  assert.equal(globalThis.crypto.randomUUID, randomUUID);
  assert.equal(globalThis.crypto.getRandomValues, getRandomValues);

  const first = newCommandId();
  const second = newCommandId();
  assert.match(first, UUID_V4);
  assert.match(second, UUID_V4);
  assert.notEqual(first, second);
});

// ---- staying fail-closed ----------------------------------------------------

test('no provider at all stays fail-closed: no_secure_random, and no container is invented', () => {
  withGlobalCrypto(undefined, () => {
    assert.equal(ensureSecureCrypto(globalThis), undefined);
    assert.equal(ensureSecureCrypto(globalThis, {}), undefined);
    assert.equal(globalThis.crypto, undefined, 'an unfillable runtime is not given an empty crypto object');
    assert.equal(refusalCode(), 'no_secure_random');
    assert.throws(() => newCommandId(), LoomProtocolError);
  });
});

test('provider members that are not functions install nothing', () => {
  withGlobalCrypto(undefined, () => {
    assert.equal(ensureSecureCrypto(globalThis, { randomUUID: INJECTED_UUID, getRandomValues: null }), undefined);
    assert.equal(globalThis.crypto, undefined);
    assert.equal(refusalCode(), 'no_secure_random');
  });
});

test('a target that refuses the write is a silent no-op, not a throw', () => {
  const frozenContainer = Object.freeze({});
  const world = Object.freeze({ crypto: frozenContainer });
  const installed = ensureSecureCrypto(world, { randomUUID: providerUUID, getRandomValues: providerBytes });
  assert.equal(installed, frozenContainer);
  assert.equal('randomUUID' in frozenContainer, false);
  assert.equal('getRandomValues' in frozenContainer, false);

  const frozenWorld = Object.freeze({});
  assert.equal(ensureSecureCrypto(frozenWorld, { randomUUID: providerUUID }), undefined);
  assert.equal('crypto' in frozenWorld, false);
});

// ---- the shipped wiring -----------------------------------------------------

test('app/_layout.tsx imports the installer first, and the installer is expo-crypto only', () => {
  const layout = read('app/_layout.tsx');
  const firstImport = layout.split('\n').find((line) => /^\s*import\s/.test(line));
  assert.equal(firstImport?.trim(), "import '../src/ui/install-secure-crypto'", 'the installer runs before every other import');
  assert.equal(layout.match(/install-secure-crypto/g)?.length, 1, 'the installer is imported exactly once');

  const installer = read('src/ui/install-secure-crypto.ts');
  assert.match(installer, /^import \* as ExpoCrypto from 'expo-crypto'$/m);
  assert.match(installer, /ensureSecureCrypto\(globalThis, \{/);
  assert.match(installer, /randomUUID: ExpoCrypto\.randomUUID/);
  assert.match(installer, /getRandomValues: ExpoCrypto\.getRandomValues/);
  assert.doesNotMatch(installer, /Math\.random/);

  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.dependencies?.['expo-crypto'], '58.0.9', 'the dependency is pinned exactly');
});

test('the secure random path invents nothing and client.mjs keeps its fail-closed gate', () => {
  const ensure = read('src/ui/ensure-crypto.mjs');
  const client = read('src/loom/client.mjs');

  assert.doesNotMatch(ensure, /Math\.random/, 'no insecure fallback source');
  assert.doesNotMatch(ensure, /^\s*import\s/m, 'the gap filler stays dependency-free, so this suite loads it as shipped');
  assert.match(client, /LoomProtocolError\('no_secure_random'/, 'the client still refuses an insecure device');
  assert.doesNotMatch(client, /Math\.random/);
});
