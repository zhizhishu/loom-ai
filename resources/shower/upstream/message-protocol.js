// resources/shower/upstream/message-protocol.js
// LOOM-WAVE3B COMPATIBILITY SHIM — this file is NOT PiBot upstream source.
// The vendored PiBot Shower modules import two boundary helpers from PiBot's
// Host layer module `host-core/message-protocol.js`. That layer (Host sessions,
// RPC envelopes, storage paths, Center links) is deliberately not vendored, so
// this file supplies only the two helpers those modules actually call, with the
// same observable contract:
//   messageError(code, message) -> Error carrying a stable string `code`
//   assertId(value, label)      -> refuses a non-identifier before it reaches
//                                 the manager, a backend or persistent state
// See ../UPSTREAM.md §3 for the exact reason this shim exists and what is
// missing on purpose (no RPC ids, no envelopes, no session records, no I/O).
const ID_MAX_LENGTH = 512;

export function messageError(code, message) {
  const error = new Error(typeof message === 'string' ? message : String(code));
  error.name = 'MessageError';
  error.code = typeof code === 'string' && code !== '' ? code : 'INTERNAL';
  return error;
}

export function assertId(value, label = 'id') {
  if (
    typeof value !== 'string'
    || value === ''
    || value.length > ID_MAX_LENGTH
    || !value.isWellFormed()
    || /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw messageError(
      'INVALID_ARGUMENT',
      `${label} must be a non-empty identifier string of at most ${ID_MAX_LENGTH} characters`,
    );
  }
  return value;
}
