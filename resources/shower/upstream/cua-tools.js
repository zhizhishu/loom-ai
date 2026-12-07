// resources/shower/upstream/cua-tools.js
// LOOM-WAVE3B EXCLUSION MARKER — the PiBot upstream file at this path was NOT vendored.
//
// The upstream `host-core/cua-tools.js` of the copied PiBot set registers one tool per
// cua-driver-rs inventory entry through PiBot's Harness/agent layer: it imports
// `typebox`, `@earendil-works/pi-durable` (`defineTool`), `@earendil-works/pi-mcp`
// (`toLlmContent`), `cua-driver.js` (`loadCuaToolInventory`) and `shower-tools.js`
// (`resolveIdentity`, screenshot/model helpers), and it takes PiBot's `getHarness`
// Harness handle as a factory argument. LOOM Wave3B is a
// sidecar process with no Harness, no Center and no agent registry, so carrying this
// file would mean shipping a second Harness library — explicitly out of scope. It was
// therefore replaced by this comment-only marker instead of being left importable in
// the deliverable.
//
// Consequences, all fail closed:
//   - No CUA tool surface is registered anywhere; there is nothing to call.
//   - `cua-driver.js` and `cua-mcp.js` (LOOM-written, see their headers) keep the
//     upstream export names and throw SHOWER_UNSUPPORTED for the optional CUA path.
//   - The virtual screen (frame/input/launch/release) never imports this file.
// See ../UPSTREAM.md §4 for the removal record and how to restore CUA later.
export {};
