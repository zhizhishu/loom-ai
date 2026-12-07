// resources/shower/upstream/cua-driver.js
// LOOM-WAVE3B COMPATIBILITY MODULE — NOT PiBot upstream source (see ../UPSTREAM.md §4).
// PiBot resolves its optional cua-driver-rs MCP binary here. LOOM Wave3B vendors the
// virtual screen only, so both exports fail closed with SHOWER_UNSUPPORTED and no
// native binary is fabricated. Only `backend.cua()` reaches this module, and it does so
// before spawning anything; the virtual screen paths never import it.
import { messageError } from './message-protocol.js';

/** PiBot: absolute path of the pinned cua-driver-rs binary. LOOM: refused, never a fallback. */
export function resolveCuaDriverPath() {
  throw messageError('SHOWER_UNSUPPORTED', 'cua driver is not vendored in LOOM Wave3B (Shower virtual screen only)');
}

/** PiBot: read-only `describe` metadata for the CUA tool inventory. LOOM: refused. */
export function loadCuaToolInventory() {
  throw messageError('SHOWER_UNSUPPORTED', 'cua tool inventory is not vendored in LOOM Wave3B (Shower virtual screen only)');
}
