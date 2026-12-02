// Core's Linux native DSH transport. Keep this entry standalone: no workspace
// module lookup, CLI config, scheduler, RPC parsing, trace logs, or second PID.
// Core must screen the Node startup environment *before* invoking Node and
// choose a trusted node, a verified embedded DSH bundle and its own private
// patch from outside its authorized workspace.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

// Bundle vocabulary frozen with Core's `loom-dsh-runtime` reader
// (resources/dsh-runtime/verify.mjs, crates/loom-core embedded_dsh.rs). A tree
// spelled any other way is not this bundle and is never launched.
const manifestName = 'dsh-runtime-bundle.json';
const launcherName = 'dsh';
const nodeName = 'node/node';
const entryName = 'node_modules/@deepseek-ai/dsh/lib/bin.js';
const maxManifestBytes = 8 * 1024 * 1024;

function refuse() { throw new Error('managed dsh native stdio launch refused'); }
function digest(fd) {
  const hash = createHash('sha256');
  const buf = Buffer.alloc(64 * 1024);
  for (;;) {
    const n = fs.readSync(fd, buf, 0, buf.length, null);
    if (!n) break;
    hash.update(buf.subarray(0, n));
  }
  return hash.digest('hex');
}
// O_NOFOLLOW makes the kernel refuse a final-component symbolic link; the
// canonical components are checked separately, so no admitted byte is ever read
// through a redirect or a late swap.
function open(name) {
  return fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
}
// Resolve one bundle member from an already canonical root: every segment must be
// a real directory entry and the canonical target must still be that exact child.
function admit(root, name) {
  let current = root;
  for (const part of name.split('/')) {
    current = path.join(current, part);
    if (fs.lstatSync(current).isSymbolicLink() || fs.realpathSync.native(current) !== current) refuse();
  }
  if (current !== root + path.sep + name) refuse();
  return current;
}
function verified(name, expected, allowed) {
  const fd = open(name);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !allowed(stat)) refuse();
    if (digest(fd) !== expected) refuse();
  } finally { fs.closeSync(fd); }
}
// The workspace is Core's authorized shell root. A bundle or patch inside it is
// writable by the very agent this process is about to become, so both must sit
// strictly outside, exactly as the Codex bridge requires.
function outsideWorkspace(canonical) {
  const relative = path.relative(fs.realpathSync.native(process.cwd()), canonical);
  return relative === '..' || relative.startsWith('../');
}
function main() {
  const [target, bundleRoot, manifestSha, launcherSha, nodeSha, entrySha, patchPath, patchSha] = process.argv.slice(2);
  if (process.platform !== 'linux' || typeof process.execve !== 'function' ||
      process.argv.length !== 10 || target !== 'dsh') refuse();
  const expected = [manifestSha, launcherSha, nodeSha, entrySha, patchSha];
  if (!expected.every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))) refuse();
  if (typeof bundleRoot !== 'string' || typeof patchPath !== 'string' ||
      !path.isAbsolute(bundleRoot) || !path.isAbsolute(patchPath)) refuse();
  // Core and this process must agree on one spelling: a relocated or symlinked
  // argument is refused instead of silently redirected elsewhere.
  if (fs.realpathSync.native(bundleRoot) !== bundleRoot || fs.realpathSync.native(patchPath) !== patchPath) refuse();
  if (!outsideWorkspace(bundleRoot) || !outsideWorkspace(patchPath)) refuse();

  // The manifest is the trust root: its own bytes must match Core's digest
  // before any of its fields are believed.
  const manifestPath = admit(bundleRoot, manifestName);
  const manifestFd = open(manifestPath);
  let manifestBytes;
  try {
    const stat = fs.fstatSync(manifestFd);
    if (!stat.isFile() || stat.size > maxManifestBytes) refuse();
    manifestBytes = fs.readFileSync(manifestFd);
  } finally { fs.closeSync(manifestFd); }
  if (createHash('sha256').update(manifestBytes).digest('hex') !== manifestSha) refuse();
  let manifest;
  try { manifest = JSON.parse(manifestBytes.toString('utf8')); } catch { refuse(); }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) refuse();
  if (manifest.schemaVersion !== 1 || manifest.kind !== 'loom-dsh-runtime' ||
      manifest.platform !== 'linux' || manifest.closureComplete !== true ||
      manifest.installScripts !== false || manifest.launcher !== launcherName ||
      manifest.node !== nodeName || manifest.entry !== entryName) refuse();
  if (!Array.isArray(manifest.files)) refuse();
  // The official closure never ships the [dsh-purge] sandbox bypass the local
  // hook executor refuses; the ledger decides, so no member can argue past it.
  if (manifest.files.some(row => !row || typeof row.path !== 'string' || row.path.includes('dsh-purge'))) refuse();
  // Each launched member must be the exact file Core hashed, not merely present.
  for (const [name, sha] of [[launcherName, launcherSha], [nodeName, nodeSha], [entryName, entrySha]]) {
    const rows = manifest.files.filter(row => row.path === name);
    if (rows.length !== 1 || typeof rows[0].sha256 !== 'string' || rows[0].sha256.toLowerCase() !== sha) refuse();
  }

  const launcher = admit(bundleRoot, launcherName);
  const node = admit(bundleRoot, nodeName);
  const entry = admit(bundleRoot, entryName);
  // Executable, non-setid launcher; the JS entry is read as data by the node we
  // verified, so it only has to be the same regular file Core pinned. Core's own
  // private patch must have no group/other access bits (matching Core's 0o077 check).
  verified(launcher, launcherSha, stat => (stat.mode & 0o111) !== 0 && (stat.mode & 0o6000) === 0);
  verified(entry, entrySha, () => true);
  verified(patchPath, patchSha, stat => (stat.mode & 0o077) === 0);
  const nodeFd = open(node);
  try {
    const stat = fs.fstatSync(nodeFd);
    const magic = Buffer.alloc(4);
    // Only native ELF. Never resolve a shebang interpreter or Node wrapper from
    // PATH, and never let a setuid payload inherit Core's identity.
    if (!stat.isFile() || (stat.mode & 0o111) === 0 || (stat.mode & 0o6000) !== 0) refuse();
    if (fs.readSync(nodeFd, magic, 0, 4, 0) !== 4 || magic.readUInt32BE(0) !== 0x7f454c46) refuse();
    if (digest(nodeFd) !== nodeSha) refuse();
    // Identical stdio, environment, process group and OS handle as the launcher.
    // The verified descriptor stays open, so the payload cannot be swapped
    // between the hash and the exec. No ACP frames are interpreted here.
    process.execve(`/proc/self/fd/${nodeFd}`, [node, entry, '--profile', 'acp', '--patch', patchPath], process.env);
    refuse();
  } finally { fs.closeSync(nodeFd); }
}
try { main(); } catch { process.stderr.write('managed dsh native stdio launch refused\n'); process.exitCode = 1; }
