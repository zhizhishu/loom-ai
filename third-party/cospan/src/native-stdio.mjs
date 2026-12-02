// Core's Linux native host transport. Keep this entry standalone: no workspace
// module lookup, CLI config, scheduler, RPC parsing, trace logs, or second PID.
// Core must screen the Node startup environment *before* invoking Node and
// choose a trusted node + this entry from outside its authorized workspace.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

function refuse() { throw new Error('managed native stdio launch refused'); }
function main() {
  const [target, executable, expected, kind] = process.argv.slice(2);
  if (process.platform !== 'linux' || typeof process.execve !== 'function' ||
      process.argv.length !== 6 || target !== 'codex' || kind !== 'builtin' ||
      !path.isAbsolute(executable) || !/^[a-f0-9]{64}$/.test(expected)) refuse();
  const canonical = fs.realpathSync.native(executable);
  const relative = path.relative(fs.realpathSync.native(process.cwd()), canonical);
  if (executable !== canonical || !(relative === '..' || relative.startsWith('../'))) refuse();
  const fd = fs.openSync(canonical, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !(stat.mode & 0o111) || stat.mode & 0o6000) refuse();
    const buf = Buffer.alloc(64 * 1024);
    // Only native ELF. Never resolve a shebang interpreter or Node wrapper from PATH.
    if (fs.readSync(fd, buf, 0, 4, 0) !== 4 || buf.readUInt32BE(0) !== 0x7f454c46) refuse();
    const hash = createHash('sha256');
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      hash.update(buf.subarray(0, n));
    }
    if (hash.digest('hex') !== expected) refuse();
    // Identical to the builtin Codex host. Reuse its stdio RPCs, environment,
    // process group, native auth/policy checks and OS handle. Never read stdin.
    const argv = [canonical,
      '-c', 'allow_login_shell=false',
      '-c', 'features.shell_snapshot=false',
      '-c', 'features.memories=false',
      '-c', 'memories.generate_memories=false',
      '-c', 'memories.use_memories=false',
      'app-server', '--listen', 'stdio://'];
    process.execve(`/proc/self/fd/${fd}`, argv, process.env);
    refuse();
  } finally { fs.closeSync(fd); }
}
try { main(); } catch { process.stderr.write('managed native stdio launch refused\n'); process.exitCode = 1; }
