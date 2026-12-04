import fs from 'node:fs';
import { readExecSpec, verifyExecSpec, managedStreamProof, writeRawFinal, writeManagedReceipt, managedLaunchDirectory, preparedReceipt, sha256, verifiedProjectedInvocation, isCodexAppServerArgs } from './managed-contract.mjs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { computePorcelainDelta, gitBranch, gitPorcelain, wrapPrompt } from './envelope.mjs';
import { getDriver } from './drivers/index.mjs';
import { COSPAN_BIN_PATH } from './installer-templates.mjs';
import { processIdentity, runStreaming } from './stream-worker.mjs';
import {
  buildSpawnCommand,
  loadEffectiveConfig,
  resolveEffectivePermissions,
  resolveJobModelAndEffort,
  resolveTargetBinary,
} from './targets.mjs';
import { die, durationToMs, JOB_EXIT_CODES, setWorkerMode } from './cli-args.mjs';
import { diagnosticPacket, isTimeoutReason, readObservation } from './job-diagnostics.mjs';
import {
  finishJob,
  loadState,
  makeJobId,
  repoRoot,
  updateJob,
  updateState,
  workspaceStateDir,
} from './job-store.mjs';

function buildJobArtifactPaths(jobsDir, id) {
  return {
    spec_file: path.join(jobsDir, `${id}.spec.json`),
    events_file: path.join(jobsDir, `${id}.events.jsonl`),
    progress_file: path.join(jobsDir, `${id}.progress.json`),
    result_file: path.join(jobsDir, `${id}.result.md`),
    log_file: path.join(jobsDir, `${id}.log`),
  };
}

function spawnDetachedWorkerProcess(id, cwd, logFile) {
  const logFd = fs.openSync(logFile, 'a');
  try {
    const child = spawn(process.execPath, [COSPAN_BIN_PATH, '_worker', id], {
      cwd,
      env: process.env,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd],
    });
    child.unref();
    return child;
  } finally {
    fs.closeSync(logFd);
  }
}

function buildInitialJobRecord({
  id,
  driverId,
  baseMeta,
  pid,
  conversationId,
  continuedFrom,
  restartedFrom,
  paths,
}) {
  return {
    id,
    target: driverId,
    ...baseMeta,
    status: 'running',
    pid,
    worker_identity: processIdentity(pid),
    started_at: new Date().toISOString(),
    conversation_id: conversationId,
    ...(continuedFrom ? { continued_from: continuedFrom } : {}),
    ...(restartedFrom ? { restarted_from: restartedFrom } : {}),
    ...paths,
  };
}

function resolveCallerAttribution(callerHost, callerSessionId) {
  return {
    caller_host: callerHost || process.env.COSPAN_CALLER_HOST || null,
    caller_session_id:
      callerSessionId ||
      process.env.COSPAN_CALLER_SESSION_ID ||
      process.env.ANTIGRAVITY_CONVERSATION_ID ||
      null,
  };
}

export function launchDetachedJob({
  target,
  prompt,
  readonly,
  permissions = null,
  explicitConfigPath = null,
  raw,
  model,
  effort,
  timeout,
  prior = null,
  conversationId = null,
  continuedFrom = null,
  restartedFrom = null,
  execSpecPath,
  callerHost = null,
  callerSessionId = null,
  cwd = process.cwd(),
}) {
  const driver = getDriver(target);
  const root = repoRoot(cwd);
  const managed = execSpecPath !== undefined;
  if (managed && (process.env.COSPAN_LOOM_MANAGED !== '1' || permissions !== 'restricted' || effort !== undefined || (model != null && (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/.test(model))))) throw new Error('invalid managed dispatch');
  const frozen = managed ? readExecSpec(execSpecPath, process.env.COSPAN_HOME) : null;
  // Initial resume authority can only come from the private frozen Core spec. A
  // continuation must additionally match the previous job's attested live session.
  if (managed && !continuedFrom) conversationId = frozen?.nativeSessionId ?? null;
  const execSpec = managed ? verifyExecSpec(frozen, {target:driver.id,permissions,workspace:root,prompt,conversationId,model,readonly}) : null;
  if (managed && continuedFrom && (prior?.input_acceptance?.native_session_id !== conversationId || prior?.input_acceptance?.agent_run_id !== (execSpec.runId??execSpec.agentRunId) || prior?.input_acceptance?.execution_epoch !== execSpec.executionEpoch)) throw new Error('unproven continuation');
  const binary = execSpec ? execSpec.executablePath : resolveTargetBinary(driver.id);
  if (!binary) {
    const hint = driver.installHint || '';
    die(`target CLI "${driver.id}" is not installed or not found on PATH.\n${hint}`);
  }
  const { config } = loadEffectiveConfig({ workspaceRoot: root, explicitConfigPath });
  const effectivePermissions = resolveEffectivePermissions(config, driver.id, {
    restricted: permissions === 'restricted', unrestricted: permissions === 'unrestricted',
  });
  const resolvedCfg = managed ? { model: execSpec.contractVersion==='cospan-managed-detached:v2' ? execSpec.model : model ?? null, effort: null } : resolveJobModelAndEffort({ driver, model, effort, config, prior });
  const id = makeJobId(driver.id);
  const paths = buildJobArtifactPaths(path.join(workspaceStateDir(root), 'jobs'), id);

  const baseMeta = {
    readonly: Boolean(readonly),
    permissions: effectivePermissions,
    raw: Boolean(raw),
    model: resolvedCfg.model,
    effort: resolvedCfg.effort,
    model_inherit: resolvedCfg.model === null,
    effort_inherit: driver.id !== 'agy' && resolvedCfg.effort === null,
    timeout,
    cwd,
    ...resolveCallerAttribution(callerHost, callerSessionId),
  };
  const spec = {
    id,
    target: driver.id,
    binary,
    ...(managed ? { execSpec } : {}),
    prompt,
    ...baseMeta,
    conversation_id: conversationId,
    continued_from: continuedFrom,
    restarted_from: restartedFrom,
    root,
    created_at: new Date().toISOString(),
  };
  fs.writeFileSync(paths.spec_file, JSON.stringify(spec, null, 2) + '\n', {flag:'wx',mode:0o600});

  // Publish the recovery point before dispatch can launch a worker or lose its
  // reply. Never overwrite another dispatch's launch identity.
  const launchDir=execSpec?.contractVersion==='cospan-managed-detached:v2' ? managedLaunchDirectory(process.env.COSPAN_HOME,execSpec) : null;
  if (managed) {
    if (launchDir) fs.writeFileSync(path.join(launchDir,'dispatch.claim'),id,{flag:'wx',mode:0o600});
    writeManagedReceipt(path.dirname(paths.spec_file),id,preparedReceipt(execSpec,id),launchDir);
  }
  let child;
  try { child = spawnDetachedWorkerProcess(id, cwd, paths.log_file); }
  catch (error) {
    if (managed) {
      const receipt=preparedReceipt(execSpec,id);
      receipt.stage='terminal'; receipt.cleanup={status:'unproven',detail:'worker launch failed; no process identity evidence'};
      writeRawFinal(path.dirname(paths.spec_file),id,Buffer.alloc(0),launchDir);
      receipt.terminal={exitCode:null,signal:null,streamsDrained:false,finalBytesPath:path.join(launchDir??path.join(path.dirname(paths.spec_file),id),'managed-final.bin'),finalByteLength:0,finalSha256:sha256(Buffer.alloc(0)),truncated:false,errorCode:'WORKER_SPAWN_ERROR'};
      writeManagedReceipt(path.dirname(paths.spec_file),id,receipt,launchDir);
    }
    throw error;
  }
  const record = buildInitialJobRecord({
    id,
    driverId: driver.id,
    baseMeta,
    pid: child.pid,
    conversationId,
    continuedFrom,
    restartedFrom,
    paths,
  });

  updateState((state) => {
    state.jobs.push(record);
  }, root);

  return record;
}

function appendWorkspaceDeltaReport(baseDeliverable, spec, delta, initialWarnings) {
  let deliverable = baseDeliverable;
  let hasWarnings = initialWarnings;
  if (spec.readonly && delta.length > 0) {
    hasWarnings = true;
    deliverable +=
      '\n\n---\n[cospan warning] Job ran with --readonly, ' +
      'but working-tree changes were detected during execution:\n' +
      delta.map((d) => `- ${d}`).join('\n');
  } else if (!spec.readonly && !spec.raw && delta.length > 0) {
    deliverable +=
      `\n\n---\n[cospan workspace delta]\n` +
      delta
        .slice(0, 50)
        .map((d) => `- ${d}`)
        .join('\n') +
      (delta.length > 50 ? `\n- ... (${delta.length - 50} more)` : '');
  }
  return { deliverable, hasWarnings };
}

function classifyFailedStatus(job, reason) {
  if (job.status === 'canceled' || reason === 'canceled') return 'canceled';
  if (isTimeoutReason(reason) && job.conversation_id) return 'attention';
  return 'error';
}

function recordWorkerFailure(jobId, error, root) {
  const existing = loadState(root).jobs?.find((j) => j.id === jobId);
  if (!existing) throw error;
  const reason = existing.cancel_requested_at ? 'canceled' : error.reason || 'target_error';
  const status = classifyFailedStatus(existing, reason);
  const job = finishJob(
    jobId,
    (completed) => {
      const report = {
        ...diagnosticPacket(completed),
        result_exists: true,
        reason: completed.reason,
        last_snapshot: readObservation(completed),
      };
      const heading = completed.status === 'attention' ? 'Job needs attention' : 'Job failed';
      const detail = completed.reason === 'canceled' ? 'Execution canceled.' : error.message;
      return `${heading}:\n${detail}\n\n${JSON.stringify(report, null, 2)}\n`;
    },
    (current) => ({
      ...(current.cancel_requested_at
        ? { status: 'canceled', reason: 'canceled' }
        : { status, reason }),
      ...(error.native ? { native: error.native } : {}),
      ...(error.terminal ? {terminal:error.terminal,cleanup:error.cleanup} : {}),
    }),
    root
  );
  process.exitCode = JOB_EXIT_CODES[job.status] ?? 1;
}

function finalizeCompletedWorkerJob({
  jobId,
  spec,
  driver,
  started,
  beforePorcelain,
  runResult,
  root,
}) {
  const delta = computePorcelainDelta(beforePorcelain, gitPorcelain(spec.cwd));
  const { deliverable, hasWarnings } = appendWorkspaceDeltaReport(
    (runResult.payload?.response || '').trimEnd(),
    spec,
    delta,
    Boolean(runResult.observationWarnings?.length)
  );
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  const effortTag = spec.effort ? ` effort=${spec.effort}` : '';
  const permTag = spec.permissions || 'unrestricted';
  const sessionTag = runResult.payload?.conversation_id || 'none';
  process.stderr.write(
    `[cospan] target=${driver.id} model=${spec.model || 'default'}${effortTag} ` +
      `permissions=${permTag} duration=${elapsed}s session=${sessionTag}\n`
  );

  const job = finishJob(
    jobId,
    deliverable + '\n',
    {
      status: 'done',
      warnings: hasWarnings,
      native: runResult.native,
      ...(runResult.terminal ? {terminal:runResult.terminal,cleanup:runResult.cleanup} : {}),
      ...(runResult.payload?.usage ? { usage: runResult.payload.usage } : {}),
    },
    root
  );
  if (job.status === 'done' && !job.warnings && job.progress_file) {
    try {
      fs.unlinkSync(job.progress_file);
    } catch {}
  }
}

function rememberWorkerSession(jobId, driverId, convId, root) {
  updateState((state) => {
    const j = state.jobs.find((x) => x.id === jobId);
    if (j) j.conversation_id = convId;
    state.sessions[jobId] = {
      target: driverId,
      conversation_id: convId,
      updated_at: new Date().toISOString(),
    };
  }, root);
}

async function waitForJobRecord(jobId, root, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  const readRecord = () => (loadState(root).jobs || []).find((j) => j.id === jobId) || null;
  let job = readRecord();
  while (!job && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
    job = readRecord();
  }
  if (!job) throw new Error(`Worker could not find job "${jobId}" in state.`);
  return job;
}

export async function cmdWorker(jobId) {
  setWorkerMode(true);
  const started = Date.now();
  const root = repoRoot();
  const job = await waitForJobRecord(jobId, root);
  const spec = JSON.parse(fs.readFileSync(job.spec_file, 'utf8'));
  const driver = getDriver(spec.target);
  const controller = new AbortController();

  const checkCancel = () => {
    if (fs.existsSync(job.spec_file + '.cancel')) controller.abort();
  };
  const onSignal = () => controller.abort();
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  const cancelTimer = setInterval(checkCancel, 100);

  updateJob(jobId, { worker_started_at: new Date().toISOString() }, root);
  const launchDir=spec.execSpec?.contractVersion==='cospan-managed-detached:v2' ? managedLaunchDirectory(process.env.COSPAN_HOME,spec.execSpec) : null;
  let receipt=spec.execSpec ? preparedReceipt(spec.execSpec,jobId) : null;
  let proof=null, terminalWritten=false;
  const persist=()=>writeManagedReceipt(path.dirname(job.spec_file),jobId,receipt,launchDir);
  const terminalReceipt=(outcome,cleanup,error) => {
    receipt.stage='terminal';
    receipt.acceptance=proof?.acceptance()??{proven:false,reason:'missing native acceptance event'};
    receipt.cleanup=cleanup??{status:'unproven',detail:'execution inspection unavailable'};
    const bytes=proof?.bytes()??Buffer.alloc(0);
    const metadata=writeRawFinal(path.dirname(job.spec_file),jobId,bytes,launchDir);
    receipt.terminal={exitCode:outcome?.exitCode??null,signal:outcome?.signal??null,streamsDrained:outcome?.streamsDrained??false,
      finalBytesPath:path.join(launchDir??path.join(path.dirname(job.spec_file),jobId),'managed-final.bin'),finalByteLength:bytes.length,finalSha256:sha256(bytes),truncated:error?.code==='FINAL_TOO_LARGE'||outcome?.errorCode==='FINAL_TOO_LARGE',
      ...(error || outcome?.errorCode ? {errorCode:outcome?.errorCode??error?.code??error?.reason??'UNATTESTED_FINAL'} : {})};
    persist(); terminalWritten=true;
    updateJob(jobId,{...metadata,terminal:receipt.terminal,cleanup:receipt.cleanup},root);
    if (error) { error.terminal=receipt.terminal; error.cleanup=receipt.cleanup; }
  };

  try {
    checkCancel();
    if (controller.signal.aborted)
      throw Object.assign(new Error('Execution canceled.'), { reason: 'canceled' });

    const beforePorcelain = gitPorcelain(spec.cwd);
    const wrappedPrompt = spec.execSpec ? spec.prompt : wrapPrompt({
      prompt: spec.prompt,
      cwd: spec.cwd,
      branch: gitBranch(spec.cwd),
      readonly: spec.readonly,
      preExistingPorcelain: beforePorcelain,
      isContinuation: Boolean(spec.conversation_id),
      raw: spec.raw,
    });
    const projected = spec.execSpec?.toolProjection?.mode==='verified_manifest';
    const inv = projected ? {...verifiedProjectedInvocation(spec.execSpec,{readonly:spec.readonly}),stdinText:spec.prompt} : driver.buildInvocation({
      kind: 'send',
      prompt: wrappedPrompt,
      model: spec.model,
      effort: spec.effort,
      timeout: spec.timeout,
      workspace: spec.root,
      readonly: spec.readonly,
      permissions: spec.permissions || 'unrestricted',
      conversationId: spec.conversation_id,
    });
    const managed = spec.execSpec ? verifyExecSpec(spec.execSpec,{target:driver.id,permissions:spec.permissions,workspace:root,prompt:inv.stdinText,conversationId:spec.conversation_id,model:spec.model,readonly:spec.readonly}) : null;
    if (managed && (process.env.COSPAN_LOOM_MANAGED!=='1' || inv.cwd!==spec.root || spec.root!==root || spec.binary!==managed.executablePath)) throw new Error('invalid managed worker spec');
    const spawnCmd = buildSpawnCommand(managed?.executablePath ?? spec.binary, inv.args);
    proof = managed && managedStreamProof(managed,jobId,fields=>{
      receipt.stage='input_accepted';
      receipt.acceptance={proven:true,nativeSessionId:fields.input_acceptance.native_session_id,nativeTurnId:fields.input_acceptance.native_turn_id,inputSha256:fields.input_acceptance.input_digest};
      receipt.binding.nativeSessionId=receipt.acceptance.nativeSessionId;
      receipt.binding.nativeTurnId=receipt.acceptance.nativeTurnId;
      persist();
      updateJob(jobId,fields,root);
    });
    const rememberSession = (convId) => { if (!managed) rememberWorkerSession(jobId, driver.id, convId, root); };

    if (managed) updateJob(jobId,{verified_executable_sha256:managed.executableSha256},root);
    const runResult = await runStreaming({
      driver,
      binary: spawnCmd.cmd,
      args: spawnCmd.args,
      stdinText: managed && isCodexAppServerArgs(spec.target,inv.args) ? null : inv.stdinText,
      ...(managed && isCodexAppServerArgs(spec.target,inv.args) ? {codexAppServer:{cwd:inv.cwd||spec.cwd,model:managed.model??null,prompt:inv.stdinText}} : {}),
      cwd: inv.cwd || spec.cwd,
      ...(projected ? {env:inv.env} : {}),
      job,
      budget: durationToMs(spec.timeout) - (Date.now() - started),
      signal: controller.signal,
      update: (fields) => updateJob(jobId, fields, root),
      managedProof:proof,
      beforeSpawn: managed ? ()=>verifyExecSpec(managed,{target:driver.id,permissions:spec.permissions,workspace:root,prompt:inv.stdinText,conversationId:spec.conversation_id,model:spec.model,readonly:spec.readonly}) : undefined,
      onSpawn: managed ? identity=>{
        receipt.stage='spawned';
        receipt.cleanup={status:'pending',...(identity ? {pid:identity.pid,processStartTime:identity.born} : {})};
        persist();
      } : undefined,
      onCleanup: managed ? cleanup=>{receipt.cleanup=cleanup;persist();} : undefined,
      conversation: rememberSession,
    });
    if (runResult.payload?.conversation_id) rememberSession(runResult.payload.conversation_id);
    if (controller.signal.aborted) {
      throw Object.assign(new Error('Execution canceled.'), {
        reason: 'canceled',
        native: runResult.native,
        terminal:runResult.terminal,cleanup:runResult.cleanup,
      });
    }
    if(managed) {
      proof.final();
      terminalReceipt(runResult.terminal,runResult.cleanup);
      runResult.terminal=receipt.terminal;
    }
    finalizeCompletedWorkerJob({ jobId, spec, driver, started, beforePorcelain, runResult, root });
  } catch (error) {
    if (receipt && !terminalWritten) {
      try { terminalReceipt(error.terminal,error.cleanup,error); }
      catch (receiptError) { process.stderr.write(`managed terminal receipt persistence failed: ${receiptError.message}\n`); }
    }
    recordWorkerFailure(jobId, error, root);
  } finally {
    clearInterval(cancelTimer);
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
  }
}
