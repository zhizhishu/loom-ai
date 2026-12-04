import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { createParser, excerpt, boundSnapshot } from './observation.mjs';
import { replaceFile } from './state-lock.mjs';
import {
  isInspectionUnavailable,
  matchesProcessIdentity,
  processTable,
  stopExecution,
  tree,
} from './process-tree.mjs';

export {
  bornAfterParent,
  parseBorn,
  parseWindowsProcessTable,
  processIdentity,
  processTable,
  signalGroup,
  stopExecution,
  tree,
  windowsProcessTable,
} from './process-tree.mjs';

export function atomicJSON(file, value) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value) + '\n');
  replaceFile(tmp, file);
}

// Linux starttime (field 22) is the kernel identity, not ps's second-resolution
// display timestamp. A failed/partial inspection must never prove reclamation.
export function inspectExecutionProcesses() {
  if (process.platform!=='linux') return processTable();
  try {
    const rows=[];
    for (const name of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat=fs.readFileSync(`/proc/${name}/stat`,'utf8');
        const fields=stat.slice(stat.lastIndexOf(')')+2).trim().split(/\s+/);
        if (!fields[19]) return null;
        rows.push({pid:Number(name),parent:Number(fields[1]),group:Number(fields[2]),born:fields[19],state:fields[0]});
      } catch (error) { if (!['ENOENT','ESRCH'].includes(error.code)) return null; }
    }
    return rows;
  } catch { return null; }
}

export function cleanupReceipt(root, known, rows) {
  const binding=root ? {pid:root.pid,processStartTime:root.born} : {};
  if (!root || !root.born || root.born==='unknown' || !rows || known.some(row=>!row.born || row.born==='unknown'))
    return {...binding,status:'unproven',detail:'process identity or inspection unavailable'};
  const identities=[root,...known];
  const reused=rows.some(row=>row.pid===root.pid && row.born!==root.born);
  const remaining=rows.filter(row=>!['Z','X'].includes(row.state) && (
    identities.some(old=>old.pid===row.pid && old.born===row.born) || (!reused && row.group===root.pid)
  ));
  return {...binding,status:remaining.length ? 'unproven' : 'proven',remainingDescendants:remaining.filter(row=>row.pid!==root.pid).length,
    detail:remaining.length ? 'recorded process or process-group member remains' : 'recorded identities and process group absent or exited'};
}

function createDescendantTracker(getChildPid) {
  let root = null;
  const tracked = new Map();
  const track = () => {
    const rows = inspectExecutionProcesses();
    if (!rows) return;
    const childPid = getChildPid();
    if (!root && childPid) root = rows.find((row) => row.pid === childPid) || null;
    if (matchesProcessIdentity(rows, root)) {
      for (const row of tree(root.pid, rows)) tracked.set(row.pid, row);
    }
    if (root && !rows.some((row) => row.pid === root.pid && row.born !== root.born)) {
      for (const row of rows) {
        if (row.pid !== root.pid && row.group === root.pid) tracked.set(row.pid, row);
      }
    }
  };
  return {
    track,
    getRoot: () => root,
    getKnown: () => [...tracked.values()],
  };
}

export async function drainChildStreams(child, closed, session, displayName) {
  let drainTimer;
  const drained = await Promise.race([
    closed.then(() => true),
    new Promise((resolve) => {
      drainTimer = setTimeout(() => resolve(false), 500);
    }),
  ]);
  clearTimeout(drainTimer);
  if (!drained) {
    session.warn(
      `${displayName} exited but inherited output pipes did not close; output drain was bounded.`
    );
    child.stdout.destroy();
    child.stderr.destroy();
  }
  return drained;
}

function buildMissingResultError({ driver, job, outcome, stdoutTail, stderr, native }) {
  let message =
    `${driver.id} did not return a parseable JSON result ` +
    `(exit ${outcome.exit}, signal ${outcome.killedSignal || 'none'}). ` +
    `stdout: see ${job.events_file}\nstderr: ${stderr || '(empty)'}`;
  if (/operation not permitted/i.test(stderr)) {
    message +=
      '\nThis looks like a harness command sandbox blocking the target CLI. ' +
      'Run unsandboxed or via the cospan MCP wrapper.';
  }
  return Object.assign(new Error(message), {
    reason: 'missing_result',
    diagnosticText: `${stdoutTail}\n${stderr}`,
    native,
  });
}

function evaluateFinalizedStream({
  driver,
  binary,
  job,
  session,
  finalized,
  outcome,
  reason,
  spawnError,
  streamError,
  stdoutTail,
  stderr,
}) {
  if (streamError)
    throw Object.assign(streamError, { reason: 'stream_error', native: finalized.native });

  let nextStderr = stderr;
  const hasResponse =
    typeof finalized.payload?.response === 'string' && Boolean(finalized.payload.response.trim());
  if (reason === 'hard_timeout' && hasResponse) {
    const warning =
      'Worker hard execution limit reached after a response was received; ' +
      'delivering the response with a cleanup warning.';
    session.warn(warning);
    nextStderr = `${nextStderr}\n${warning}`.trim();
    process.stderr.write(`cospan warning: ${warning}\n`);
  } else if (reason) {
    const msg =
      reason === 'hard_timeout' ? 'Worker hard execution limit reached.' : 'Execution canceled.';
    throw Object.assign(new Error(msg), { reason, native: finalized.native });
  }

  if (spawnError) {
    const hint = spawnError.code === 'ENOENT' ? `\n${driver.installHint || ''}` : '';
    throw Object.assign(
      new Error(`failed to launch ${driver.id} (${binary}): ${spawnError.message}${hint}`),
      {
        reason: 'launch_error',
        native: finalized.native,
      }
    );
  }
  if (finalized.streamFailure) {
    throw Object.assign(new Error(finalized.streamFailure), {
      reason: 'target_error',
      diagnosticText: `${stdoutTail}\n${nextStderr}`,
      native: finalized.native,
    });
  }
  if (!finalized.payload) {
    throw buildMissingResultError({
      driver,
      job,
      outcome,
      stdoutTail,
      stderr: nextStderr,
      native: finalized.native,
    });
  }

  return {
    payload: finalized.payload,
    stderr: nextStderr,
    exit: outcome.exit ?? 1,
    observationWarnings: session.snapshot().warnings,
    native: finalized.native,
  };
}

function spawnTargetChild(binary, args, { cwd, env, stdinText, codexAppServer = false }) {
  const interactive = stdinText !== null || codexAppServer;
  const child = spawn(binary, args, {
    cwd,
    env,
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: [interactive ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  if (interactive && child.stdin) {
    child.stdin.on('error', () => {});
    // The app-server keeps stdin open for the initialize/thread/turn RPC sequence.
    if (!codexAppServer) child.stdin.end(stdinText, 'utf8');
  }
  return child;
}

function rpcError(message) {
  return Object.assign(new Error(message), { code: 'RPC_ERROR' });
}

function rpcErrorDetail(error) {
  const message =
    error && typeof error === 'object' && typeof error.message === 'string' && error.message
      ? error.message
      : 'RPC error';
  const code =
    error && typeof error === 'object' && error.code !== undefined ? ` (${error.code})` : '';
  return excerpt(`${message}${code}`, 512).text;
}

/**
 * Minimal managed detached Codex app-server client. It only drives
 * initialize -> thread/start -> turn/start over the existing native child's
 * stdin and refuses every server-initiated request; native evidence still
 * comes from the raw notifications handed to managedProof separately.
 */
function createCodexAppServerRpc({ opts, state }) {
  const config =
    opts.codexAppServer && typeof opts.codexAppServer === 'object' ? opts.codexAppServer : {};
  const cwd = typeof config.cwd === 'string' && config.cwd ? config.cwd : opts.cwd;
  const model = typeof config.model === 'string' && config.model ? config.model : null;
  const prompt = config.prompt ?? opts.stdinText;
  let stage = 'initialize';
  let closed = false;

  const write = (message) => {
    if (state.stopping || closed) return;
    const stdin = state.child?.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded)
      throw rpcError('Codex app-server stdin is unavailable');
    try {
      stdin.write(`${JSON.stringify(message)}\n`, 'utf8');
    } catch (error) {
      if (state.stopping || closed) return;
      throw rpcError(`Codex app-server write failed: ${error.message}`);
    }
  };

  const closeInput = () => {
    if (closed) return;
    closed = true;
    stage = 'done';
    try {
      state.child?.stdin?.end();
    } catch {}
  };

  const handle = (event) => {
    if (!event || typeof event !== 'object') return;
    // A cancel/timeout/stream stop owns the terminal reason; later frames may
    // still reach managedProof, but must not change protocol state or evidence.
    if (state.stopping) return;
    if (typeof event.method === 'string') {
      // Managed detached runs never approve or execute server-initiated work.
      if (event.id !== undefined) {
        write({
          id: event.id,
          error: { code: -32601, message: 'unsupported managed detached request' },
        });
        return;
      }
      // The native terminal notification closes stdin so the child can exit.
      if (event.method === 'turn/completed') closeInput();
      return;
    }
    if (event.id === undefined) return;
    // Any RPC error response, including an unknown or late id, fails closed.
    if (event.error !== undefined)
      throw rpcError(`Codex app-server RPC failed: ${rpcErrorDetail(event.error)}`);
    if (event.id === 1 && stage === 'initialize') {
      write({ method: 'initialized', params: {} });
      const params = {
        cwd,
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: 'workspace-write',
        ephemeral: true,
      };
      if (model) params.model = model;
      write({ id: 2, method: 'thread/start', params });
      stage = 'thread';
      return;
    }
    if (event.id === 2 && stage === 'thread') {
      const threadId = event.result?.thread?.id;
      if (typeof threadId !== 'string' || threadId.length === 0)
        throw rpcError('Codex app-server thread/start did not return thread.id');
      write({
        id: 3,
        method: 'turn/start',
        params: {
          threadId,
          input: [{ type: 'text', text: prompt, text_elements: [] }],
        },
      });
      stage = 'turn';
      return;
    }
    if (event.id === 3 && stage === 'turn') {
      // A normal response without result.turn.id is not an early failure: the
      // remaining notifications decide attestation (unproven -> UNATTESTED_FINAL).
      stage = 'running';
    }
  };

  return {
    start() {
      write({
        id: 1,
        method: 'initialize',
        params: {
          clientInfo: { name: 'rovai', title: 'LOOM', version: '0.1.0' },
          capabilities: { experimentalApi: true },
        },
      });
    },
    handle,
    closeInput,
  };
}

export function createStreamLifecycle({ job, driver, session, procTracker, state, onCleanup:optsCleanup=()=>{} }) {
  const publish = () => {
    state.lastPublish = Date.now();
    atomicJSON(
      job.progress_file,
      boundSnapshot({ job_id: job.id, target: driver.id, ...session.snapshot() })
    );
  };
  const cleanup = async () => {
    state.appServer?.closeInput();
    if (
      !procTracker.getRoot() &&
      state.child?.exitCode === null &&
      state.child.signalCode === null
    ) {
      state.child.kill('SIGTERM');
    }
    await stopExecution(procTracker.getRoot(), procTracker.getKnown(), inspectExecutionProcesses);
    if (state.child?.exitCode === null && state.child.signalCode === null)
      state.child.kill('SIGKILL');
    const deadline=Date.now()+500;
    do {
      state.cleanup=cleanupReceipt(procTracker.getRoot(),procTracker.getKnown(),inspectExecutionProcesses());
      if (state.cleanup.status==='proven') break;
      await new Promise(resolve=>setTimeout(resolve,25));
    } while (Date.now()<deadline);
    optsCleanup(state.cleanup);
    return state.cleanup;
  };
  const stop = (why) => {
    if (why === 'canceled') state.reason = why;
    if (state.stopping) return;
    state.reason = why;
    clearInterval(state.trackingTimer);
    procTracker.track();
    state.stopping = cleanup();
  };
  const safely = (action) => {
    try {
      action();
    } catch (error) {
      state.streamError ||= error;
      stop('stream_error');
    }
  };
  return { publish, cleanup, stop, abort: () => stop('canceled'), safely };
}

function wireChildOutputPipes({ child, rawFd, session, procTracker, state, publish, safely, managedProof }) {
  const parser = createParser(
    (event) => {
      if (managedProof) managedProof.event(event);
      if (state.appServer) state.appServer.handle(event);
      if (session.acceptEvent(event)) procTracker.track();
      if (Date.now() - state.lastPublish >= 100) publish();
      else if (!state.publishTimer) {
        state.publishTimer = setTimeout(() => {
          state.publishTimer = null;
          safely(publish);
        }, 100);
      }
    },
    managedProof ? () => { throw new Error('invalid or oversized managed protocol frame'); } : session.warn,
    64 * 1024 * 1024
  );
  child.stdout.on('data', (chunk) =>
    safely(() => {
      fs.writeSync(rawFd, chunk);
      state.stdoutTail = excerpt(state.stdoutTail + chunk.toString('utf8'), 8192, true).text;
      parser.write(chunk);
    })
  );
  child.stderr.on('data', (chunk) =>
    safely(() => {
      process.stderr.write(chunk);
      session.writeStderr(chunk);
      state.stderr = excerpt(state.stderr + chunk.toString('utf8'), 8192, true).text;
    })
  );
  return parser;
}

function createStreamState() {
  return {
    exitCode: null,
    stderr: '',
    stdoutTail: '',
    lastPublish: 0,
    child: null,
    deadline: null,
    publishTimer: null,
    trackingTimer: null,
    stopping: null,
    reason: null,
    spawnError: null,
    streamError: null,
    cleanup: {status:'pending'},
    terminal: null,
    appServer: null,
  };
}

function observeChildLifecycle(child, state) {
  const exited = new Promise((resolve) => {
    child.once('error', (error) => {
      state.spawnError = error;
      resolve({ exit: null, killedSignal: null });
    });
    child.once('exit', (exit, killedSignal) => resolve({ exit, killedSignal }));
  });
  const closed = new Promise((resolve) => child.once('close', resolve));
  return { exited, closed };
}

function startChildTracking(opts, ctx, hardDeadline) {
  const { binary, args, stdinText = null, cwd, env = process.env, update, signal } = opts;
  const { state, procTracker, abort, stop } = ctx;
  opts.beforeSpawn?.();
  state.child = spawnTargetChild(binary, args, {
    cwd,
    env,
    stdinText,
    codexAppServer: Boolean(opts.codexAppServer),
  });
  const lifecycle = observeChildLifecycle(state.child, state);
  procTracker.track();
  opts.onSpawn?.(procTracker.getRoot()??(state.child.pid ? {pid:state.child.pid} : null));
  state.trackingTimer = setInterval(procTracker.track, process.platform === 'win32' ? 5000 : 50);
  update({
    target_pid: state.child.pid,
    execution_started_at: new Date().toISOString(),
    hard_deadline_at: new Date(hardDeadline).toISOString(),
  });
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  state.deadline = setTimeout(() => stop('hard_timeout'), Math.max(0, hardDeadline - Date.now()));
  return lifecycle;
}

export async function finishChildExecution(opts, ctx, { exited, closed, parser }) {
  const { driver, binary, job } = opts;
  const { state, session, procTracker, publish, cleanup, safely } = ctx;
  const outcome = await exited;
  state.exitCode = outcome.exit;
  clearTimeout(state.deadline);
  clearInterval(state.trackingTimer);
  const drained=drainChildStreams(state.child, closed, session, driver.displayName);
  if (!state.stopping) {
    procTracker.track();
    state.stopping = cleanup();
  }
  await state.stopping;
  const streamsDrained=await drained;
  safely(() => parser.end());
  state.terminal={exitCode:outcome.exit,signal:outcome.killedSignal,streamsDrained};
  if (opts.managedProof) {
    const errorCode=state.streamError?.code || (state.streamError ? 'STREAM_ERROR' : state.spawnError ? 'SPAWN_ERROR' : state.reason ? state.reason.toUpperCase() : !streamsDrained ? 'STREAM_DRAIN_TIMEOUT' : outcome.killedSignal ? 'SIGNALED' : outcome.exit!==0 ? 'NONZERO_EXIT' : undefined);
    if (errorCode) {
      state.terminal.errorCode=errorCode;
      throw Object.assign(new Error(`managed command failed: ${errorCode}`),{reason:state.reason??'target_error'});
    }
    // The managed proof, not the driver's display-text heuristics, attests final
    // output (including a legitimate empty message).
    const bytes=opts.managedProof.final();
    clearTimeout(state.publishTimer);
    publish();
    return {payload:{response:bytes.toString('utf8')},exit:outcome.exit,...state.terminal,terminal:state.terminal,cleanup:state.cleanup,observationWarnings:session.snapshot().warnings};
  }
  const finalized = session.finalize(state.exitCode);
  clearTimeout(state.publishTimer);
  if (isInspectionUnavailable()) {
    session.warn(
      'Process-tree inspection unavailable; ' +
        'verify descendant cleanup from the original unsandboxed context.'
    );
  }
  publish();
  return {...evaluateFinalizedStream({ ...state, driver, binary, job, session, finalized, outcome }),...state.terminal,terminal:state.terminal,cleanup:state.cleanup};
}

/**
 * Execute a target harness CLI in a detached process group, streaming NDJSON
 * events through `driver.createStreamSession` while tracking descendant PIDs.
 */
export async function runStreaming(opts) {
  const { driver, job, budget, signal, conversation } = opts;
  const hardDeadline = Date.now() + Math.max(0, budget);
  const rawFd = fs.openSync(job.events_file, 'a');
  const session = driver.createStreamSession({ onConversation: conversation });
  const state = createStreamState();
  state.appServer = opts.codexAppServer ? createCodexAppServerRpc({ opts, state }) : null;
  const procTracker = createDescendantTracker(() => state.child?.pid);
  const life = createStreamLifecycle({ job, driver, session, procTracker, state, onCleanup:opts.onCleanup });
  const ctx = { state, session, procTracker, managedProof:opts.managedProof, ...life };

  try {
    life.publish();
    const { exited, closed } = startChildTracking(opts, ctx, hardDeadline);
    const parser = wireChildOutputPipes({ child: state.child, rawFd, ...ctx });
    state.appServer?.start();
    return await finishChildExecution(opts, ctx, { exited, closed, parser });
  } catch (error) {
    if (!state.stopping && state.child?.pid) await life.cleanup();
    else if (state.stopping) await state.stopping;
    error.terminal=state.terminal ?? {exitCode:state.child?.exitCode??null,signal:state.child?.signalCode??null,streamsDrained:false,errorCode:error.code??'EXECUTION_ERROR'};
    if (opts.managedProof) error.terminal.errorCode ??= error.code ?? 'EXECUTION_ERROR';
    if (state.cleanup.status==='pending') state.cleanup={status:'unproven',detail:'no process identity or completed cleanup inspection'};
    error.cleanup=state.cleanup;
    if (!error.native) {
      try {
        error.native = session.finalize(state.exitCode).native;
      } catch {}
    }
    throw error;
  } finally {
    clearInterval(state.trackingTimer);
    clearTimeout(state.deadline);
    clearTimeout(state.publishTimer);
    signal.removeEventListener('abort', life.abort);
    fs.closeSync(rawFd);
  }
}
