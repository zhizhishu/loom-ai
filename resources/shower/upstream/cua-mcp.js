// resources/shower/upstream/cua-mcp.js
// LOOM-WAVE3B COMPATIBILITY MODULE — NOT PiBot upstream source (see ../UPSTREAM.md §4).
// PiBot forwards Host-side CUA calls to the pinned cua-driver-rs MCP client from here.
// LOOM Wave3B does not vendor CUA, so the same export names fail closed instead of
// pretending to speak MCP: `validateCuaRequest()` is called first by shower-linux.js,
// and the client constructor refuses too, so no half-open client can ever be obtained.
import { messageError } from './message-protocol.js';

/** PiBot: validate one {method,params} CUA request at the process boundary. LOOM: refused. */
export function validateCuaRequest() {
  throw messageError('SHOWER_UNSUPPORTED', 'cua requests are not vendored in LOOM Wave3B (Shower virtual screen only)');
}

/** PiBot: stdin/stdout JSONL MCP client for the pinned driver. LOOM: refused. */
export class CuaMcpClient {
  constructor() {
    throw messageError('SHOWER_UNSUPPORTED', 'cua MCP client is not vendored in LOOM Wave3B (Shower virtual screen only)');
  }
}
