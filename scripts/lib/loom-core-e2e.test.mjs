import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { lstat, mkdtemp, realpath, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
// The delivery-chain seam below needs a digest, a bounded tree kill, directory setup and a
// read-only authority inspection. They are added as their own bindings so the harness the
// plan-import seam already owns stays untouched.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  coreDataDirectoryArguments,
  removeEphemeralRuntimeCampFilesRoot,
  runtimeCampFilesRootForDataDirectory
} from './runtime-camp-files-root.mjs'

const repository = resolve(import.meta.dirname, '../..')
// The crate keeps the name `rovai-core`, but the artifacts it builds are the
// renamed `loom-core` (and `loom`) bin targets, so every default and every
// command below selects the valid Cargo bin target of the current generation.
const coreProgram = process.platform === 'win32' ? 'loom-core.exe' : 'loom-core'
const binary = process.env.ROVAI_CORE_BIN ?? join(repository, 'target', 'debug', coreProgram)

// This owns the real Core seam for LOOM orchestration: binary startup -> JSON-RPC
// -> one transaction -> read model. The plan/Task state machine and every rejection
// branch stay in crates/rovai-core/src/loom.rs unit tests; no Runtime is invoked and
// no Rust-level fixture can prove the wire shapes asserted here.
test('a real Core persists one LOOM plan, its Tasks and its dependency edges inside the isolated data dir', {
  timeout: 120_000
}, async () => {
  const fixture = await realpath(await mkdtemp(join(tmpdir(), 'rovai-loom-core-')))
  const dataDir = process.platform === 'win32'
    ? JSON.parse(execFileSync(binary, ['--prepare-windows-data-root', join(fixture, 'formal')], { encoding: 'utf8' })).core
    : join(fixture, 'data')
  const skillRoot = join(dataDir, 'managed-skill-library')
  const mcpPath = join(dataDir, 'mcp.json')
  const runtimeFilesRoot = runtimeCampFilesRootForDataDirectory(dataDir)
  // A missing binary must fail as an actionable assertion, not as a Core timeout.
  assert.ok(await lstat(binary).then(() => true, () => false),
    `${coreProgram} is missing at ${binary}; build it first: cargo build -p rovai-core --bin loom-core`)
  const contained = path => {
    const offset = relative(fixture, path)
    return offset !== '' && offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset)
  }
  const core = startCore(dataDir, skillRoot, mcpPath)
  try {
    await core.ready
    await core.settled()

    // Every path Core was given resolves inside the temporary fixture, except the one
    // platform-mandated Runtime Files Root the shared helper owns on POSIX. Core refuses
    // to infer daily userData, so an unpinned path cannot slip in through argv.
    assert.deepEqual(
      core.args.filter(argument => isAbsolute(argument) && !contained(argument) && argument !== runtimeFilesRoot),
      [],
      'Core must be launched with temporary-fixture paths only')

    const agent = (await core.request('members.list')).find(profile => profile.presence === 'present')
    assert.ok(agent, 'the fixture authority must expose one present member profile')
    const created = await core.request('missions.create', {
      commandId: randomUUID(),
      command: {
        title: 'LOOM plan import fixture',
        description: 'Owns the Core plan-import seam; no Runtime is launched.',
        projectPath: '',
        projectBindingKind: 'quick_chat',
        memberAgentIds: [agent.agentId],
        defaultLeadAgentId: agent.agentId,
        tags: ['loom-core-e2e']
      }
    })
    assert.equal(created.status, 'applied', JSON.stringify(created))
    const missionId = created.payload.missionId
    assert.equal(await core.request('loom.plan.get', { missionId }), null,
      'a Mission gains orchestration facts only through an import')

    const goal = 'Ship the LOOM plan import seam'
    const criteria = [
      { criterionId: 'criterion-import', text: 'one Mission imports exactly one Plan' },
      { criterionId: 'criterion-edges', text: 'dependency edges keep their release condition' }
    ]
    const tasks = [
      { taskId: 'loom-task-author', title: 'Author the plan', description: 'First half of the fixture' },
      { taskId: 'loom-task-verify', title: 'Verify the plan', description: 'Second half of the fixture' }
    ]
    const imported = await core.request('loom.plan.import', {
      missionId,
      goal,
      acceptanceCriteriaVersion: 'ac-1',
      criteria,
      tasks,
      dependencies: [{
        upstreamTaskId: 'loom-task-author',
        downstreamTaskId: 'loom-task-verify',
        condition: 'task_done'
      }]
    })
    assert.equal(imported.missionId, missionId)
    assert.equal(imported.acceptanceCriteriaVersion, 'ac-1')
    assert.equal(typeof imported.planId, 'string')
    assert.deepEqual(imported.taskIds, tasks.map(task => task.taskId))
    assert.equal(imported.dependencyIds.length, 1)

    const plan = await core.request('loom.plan.get', { missionId })
    assert.equal(plan.planId, imported.planId)
    assert.equal(plan.missionId, missionId)
    assert.equal(plan.goal, goal)
    assert.equal(plan.revision, 1)
    // The snapshot is `{version, criteria[]}`, never a bare criterion list.
    assert.deepEqual(plan.acceptanceCriteria, { version: 'ac-1', criteria })

    const listedTasks = await core.request('loom.tasks.list', { missionId })
    assert.equal(listedTasks.length, 2)
    assert.deepEqual(listedTasks.map(task => task.taskId), ['loom-task-author', 'loom-task-verify'])
    for (const task of listedTasks) {
      // Persistence keeps DRAFT uppercase; only the wire shape is lowercase.
      assert.equal(task.status, 'draft')
      assert.equal(task.planId, imported.planId)
      assert.equal(task.revision, 1)
      assert.equal(task.assigneeAgentId, null)
      assert.equal(task.blockedReason, null)
      assert.deepEqual(task.acceptanceCriteria, { version: 'ac-1', criteria })
    }
    assert.equal(listedTasks[0].title, 'Author the plan')
    assert.equal(listedTasks[1].description, 'Second half of the fixture')

    const dependencies = await core.request('loom.dependencies.list', { missionId })
    assert.equal(dependencies.length, 1)
    const [dependency] = dependencies
    assert.equal(dependency.dependencyId, imported.dependencyIds[0])
    assert.equal(dependency.planId, imported.planId)
    assert.equal(dependency.upstreamTaskId, 'loom-task-author')
    assert.equal(dependency.downstreamTaskId, 'loom-task-verify')
    assert.equal(dependency.condition, 'task_done')
    assert.equal(dependency.resolvedArtifactId, null)
    // Nothing released this edge, so there is no frozen resolution trace.
    assert.equal(dependency.resolution, null)
    assert.equal(typeof dependency.createdAt, 'string')

    // A Mission keeps exactly one Plan: the second import is a domain rejection,
    // not a replacement plan.
    await assert.rejects(core.request('loom.plan.import', {
      missionId,
      goal: 'A second plan must not replace the first',
      acceptanceCriteriaVersion: 'ac-2',
      criteria: [{ criterionId: 'criterion-replacement', text: 'never persisted' }],
      tasks: [{ taskId: 'loom-task-replacement', title: 'Never written' }],
      dependencies: []
    }), error => error.code === 'LOOM_PLAN_EXISTS'
      && error.kind === 'domain_rejection'
      && error.retryable === false)
    // The rejected import leaves no half graph behind.
    assert.deepEqual((await core.request('loom.tasks.list', { missionId })).map(task => task.taskId),
      ['loom-task-author', 'loom-task-verify'])
    assert.equal((await core.request('loom.dependencies.list', { missionId })).length, 1)

    // The authority, and therefore every plan it stores, lives inside the fixture.
    assert.ok(await lstat(join(dataDir, 'rovai.sqlite')))
    // A recursive walk catches an escape the argv check cannot see: a link below the
    // fixture that resolves outside it.
    const escapes = []
    const walk = async (directory) => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name)
        if (!contained(await realpath(path))) escapes.push(path)
        if (entry.isDirectory() && !entry.isSymbolicLink()) await walk(path)
      }
    }
    await walk(fixture)
    assert.deepEqual(escapes, [], 'every persisted path must stay inside the temporary userData')
  } finally {
    await core.close()
    // The only path Core may materialize outside the fixture is the shared helper's
    // instance-bound Runtime Files Root (`$HOME/.rovai/instances/<key>` on POSIX,
    // where Core refuses every other non-standalone root). Windows already keeps it
    // inside the data dir, so containment is the whole assertion there.
    await removeEphemeralRuntimeCampFilesRoot(dataDir, { temporaryDirectory: fixture })
    if (process.platform === 'win32') {
      assert.ok(contained(runtimeFilesRoot), 'Windows keeps the Runtime Files Root inside the data dir')
    } else {
      const survivor = await lstat(runtimeFilesRoot).then(() => true, (error) => {
        if (error.code === 'ENOENT') return false
        throw error
      })
      assert.equal(survivor, false, 'the ephemeral Runtime Files Root must not survive the run')
    }
    await rm(fixture, { recursive: true, force: true })
  }
})

// Copied from scripts/lib/core-startup-availability.test.mjs, which does not export
// it: spawning the real Core binary over newline-delimited JSON-RPC is the scaffold
// every Core seam test in this directory uses, so this file adds no second harness.
function startCore(dataDir, skillRoot, mcpPath) {
  const args = [
    ...coreDataDirectoryArguments(dataDir),
    '--skill-library-root', skillRoot,
    '--mcp-config-path', mcpPath
  ]
  const child = spawn(binary, args, { cwd: repository, stdio: ['pipe', 'pipe', 'pipe'] })
  const pending = new Map()
  const startupFrames = []
  let nextId = 0
  let stderr = ''
  const notifications = []
  let resolveReady
  let rejectReady
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  // A fresh protected DACL root makes authority initialization slow, so this budget matches
  // startIsolatedCore below instead of timing out on a Core that is merely still starting.
  const startupTimeout = setTimeout(() => rejectReady(new Error(`Core ready timeout: ${stderr}`)), 60000)
  const closed = new Promise((resolve) => child.once('close', resolve))
  child.stdin.on('error', () => {})
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000) })
  child.on('error', rejectReady)
  child.once('exit', (code) => {
    clearTimeout(startupTimeout)
    const error = new Error(`Core exited before usable ready/RPC (code=${code}): ${stderr}`)
    rejectReady(error)
    for (const request of pending.values()) request.reject(error)
    pending.clear()
  })
  const lines = createInterface({ input: child.stdout })
  lines.on('line', (line) => {
    const message = JSON.parse(line)
    if (message.kind === 'core_startup') startupFrames.push(message)
    if (message.method) notifications.push(message)
    if (message.kind === 'core_startup' && message.status === 'ready') {
      clearTimeout(startupTimeout)
      resolveReady(message)
    }
    if (message.kind === 'core_startup' && ['failed', 'blocked'].includes(message.status)) {
      clearTimeout(startupTimeout)
      rejectReady(Object.assign(new Error(message.error?.message ?? 'Startup refused'), message.error, {
        phase: message.phase, startupStatus: message.status
      }))
    }
    if (message.id && pending.has(message.id)) {
      const request = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) request.reject(message.error)
      else request.resolve(message.result)
    }
  })
  async function request(method, params = {}) {
    await ready
    const id = String(++nextId)
    let timeout
    try {
      return await Promise.race([
        new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject })
          child.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
        }),
        new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error(`${method} timed out`)), 10000) })
      ])
    } finally {
      clearTimeout(timeout)
      pending.delete(id)
    }
  }
  return {
    process: child,
    args,
    startupFrames,
    ready,
    request,
    notifications,
    async settled() {
      const deadline = Date.now() + 10000
      while (Date.now() < deadline) {
        const states = await request('runtime.subsystems.get')
        if (states.every((entry) => entry.state !== 'initializing')) return states
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      throw new Error('Optional initialization did not settle')
    },
    async close() {
      child.stdin.end()
      const timeout = setTimeout(() => child.kill('SIGKILL'), 3000)
      await closed
      clearTimeout(timeout)
      clearTimeout(startupTimeout)
      lines.close()
    }
  }
}

// This owns the real Core delivery seam: release -> claim -> candidate -> review ->
// verification -> dependency release, plus every branch that must NOT release a dependency
// and every replay/conflict fence. The LOOM state machine's own matrix stays in
// crates/rovai-core/src/loom.rs unit tests; nothing there can prove these wire shapes, the
// Host-injected identities, or which rows reached storage. No Runtime is launched.
// Since migration 224 an evidence id must name a real `loom_artifact` row, so every delivery
// here registers the bytes it wrote into the Mission workspace instead of naming a string.
test('a real Core carries one LOOM delivery through release, claim, candidate, review and verification before the dependency is released', {
  // The empty CARGO_TARGET_DIR below makes this test compile rovai-core and its whole
  // dependency tree, so the budget belongs to cargo, not to the RPCs.
  timeout: 900_000
}, async (t) => {
  const fixture = await realpath(await mkdtemp(join(tmpdir(), 'rovai-loom-chain-')))
  // Registered before the build: even a failed build must leave no temporary root behind.
  // `rm` is idempotent, so the `finally` below can remove it first. A Core whose exit could not
  // be confirmed sets `preserveFixture`, because deleting files a live process still owns would
  // destroy the only evidence of what went wrong.
  let preserveFixture = false
  t.after(async () => {
    if (preserveFixture) return
    await rm(fixture, { recursive: true, force: true })
  })
  const cargoTargetDir = join(fixture, 'cargo-target')
  const isolatedHome = join(fixture, 'home')
  const isolatedTemporary = join(fixture, 'tmp')
  const isolatedRuntimeDirectory = join(fixture, 'runtime-dir')
  // An empty target directory is the point of the build: no artifact an earlier run left
  // behind can be launched, so the binary under test is the one this test just produced.
  await mkdir(cargoTargetDir)
  await mkdir(isolatedHome)
  await mkdir(isolatedTemporary)
  await mkdir(isolatedRuntimeDirectory)
  // Core is launched with every user-scoped root redirected into this fixture, so a write
  // outside the data dir still has to land inside the temporary root to be allowed.
  const isolatedEnvironment = {
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    TMPDIR: isolatedTemporary,
    TMP: isolatedTemporary,
    TEMP: isolatedTemporary,
    XDG_CACHE_HOME: join(isolatedHome, '.cache'),
    XDG_CONFIG_HOME: join(isolatedHome, '.config'),
    XDG_DATA_HOME: join(isolatedHome, '.local', 'share'),
    XDG_STATE_HOME: join(isolatedHome, '.local', 'state'),
    XDG_RUNTIME_DIR: isolatedRuntimeDirectory
  }
  const builtBinary = join(cargoTargetDir, 'debug', coreProgram)
  // Whole seconds, so a coarse filesystem timestamp cannot fail the "just built" assertion.
  const buildStartedAt = Math.floor(Date.now() / 1000) * 1000
  try {
    execFileSync('cargo', ['build', '-p', 'rovai-core', '--bin', 'loom-core'], {
      cwd: repository,
      env: { ...process.env, CARGO_TARGET_DIR: cargoTargetDir },
      stdio: 'pipe',
      timeout: 600_000
    })
  } catch (error) {
    assert.fail(`cargo build -p rovai-core --bin loom-core failed against an empty CARGO_TARGET_DIR: ${error.message}`)
  }
  const built = await lstat(builtBinary)
  assert.ok(built.mtimeMs >= buildStartedAt,
    `${builtBinary} must be the artifact this build wrote, not a leftover (mtime ${built.mtime.toISOString()})`)
  // ROVAI_CORE_BIN still decides what is launched, so a supervisor can point this seam at a
  // release build; the freshly built artifact is the default.
  const launchBinary = process.env.ROVAI_CORE_BIN ?? builtBinary
  assert.ok(await lstat(launchBinary).then(() => true, () => false),
    `${coreProgram} is missing at ${launchBinary}; build it first: cargo build -p rovai-core --bin loom-core`)
  const digest = createHash('sha256').update(await readFile(launchBinary)).digest('hex')
  console.log(`LOOM delivery e2e binary ${launchBinary} sha256=${digest} builtAt=${built.mtime.toISOString()}`)
  const dataDir = process.platform === 'win32'
    ? JSON.parse(execFileSync(launchBinary, ['--prepare-windows-data-root', join(fixture, 'formal')], { encoding: 'utf8' })).core
    : join(fixture, 'data')
  if (process.platform !== 'win32') await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const skillRoot = join(dataDir, 'managed-skill-library')
  const mcpPath = join(dataDir, 'mcp.json')
  const runtimeFilesRoot = runtimeCampFilesRootForDataDirectory(dataDir, { homeDirectory: isolatedHome })
  const contained = path => {
    const offset = relative(fixture, path)
    return offset !== '' && offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset)
  }
  // The root Core is about to receive, recorded before it starts: nothing but the data dir
  // itself may appear beside it afterwards, so an escaped write cannot hide in the fixture.
  const rootBefore = (await readdir(fixture)).sort()
  const core = startIsolatedCore({
    dataDir,
    skillRoot,
    mcpPath,
    binaryPath: launchBinary,
    environment: isolatedEnvironment
  })
  const claims = new Set()
  let database = null
  try {
    await core.ready
    await core.settled()
    // Unlike the plan-import seam there is no exception for the Runtime Files Root here: with
    // HOME inside the fixture, every absolute argument must be contained.
    assert.deepEqual(
      core.args.filter(argument => isAbsolute(argument) && !contained(argument)),
      [],
      `Core must be launched with paths inside the exclusive temporary root only: ${JSON.stringify(core.args)}`)

    const members = await core.request('members.list')
    const agent = members.find(profile => profile.presence === 'present')
    assert.ok(agent, `the fixture authority must expose one present member profile: ${JSON.stringify(members)}`)

    // A rejection arrives as the bare `{kind, code, message, retryable, details}` body, so
    // every expectation names its code and reprints the raw body when it fails.
    const expectRejection = async (promise, method, code) => {
      const outcome = await promise.then(result => ({ result }), error => ({ error }))
      assert.ok(outcome.error,
        `${method} must be rejected with ${code}, received ${JSON.stringify(outcome.result)}`)
      const { error } = outcome
      assert.equal(error.code, code, `${method} must be rejected with ${code}: ${JSON.stringify(error)}`)
      assert.equal(error.kind, 'domain_rejection', `${method} must be a domain rejection: ${JSON.stringify(error)}`)
      assert.equal(error.retryable, false, `${method} must not be retryable: ${JSON.stringify(error)}`)
      return error
    }
    const criterionResults = (criteria, satisfied) => criteria.map(criterion => ({
      criterionId: criterion.criterionId,
      satisfied,
      note: 'loom delivery chain fixture'
    }))
    const createMission = async (title) => {
      const created = await core.request('missions.create', {
        commandId: randomUUID(),
        command: {
          title,
          description: 'Owns the real Core LOOM delivery chain; no Runtime is launched.',
          projectPath: '',
          projectBindingKind: 'quick_chat',
          memberAgentIds: [agent.agentId],
          defaultLeadAgentId: agent.agentId,
          tags: ['loom-core-e2e']
        }
      })
      assert.equal(created.status, 'applied', `missions.create must apply: ${JSON.stringify(created)}`)
      return created.payload.missionId
    }
    const importPlan = async ({ missionId, version, criteria, tasks, dependencies }) => {
      const imported = await core.request('loom.plan.import', {
        missionId,
        goal: `LOOM delivery chain ${version}`,
        acceptanceCriteriaVersion: version,
        criteria,
        tasks,
        dependencies
      })
      assert.equal(imported.missionId, missionId,
        `loom.plan.import must answer for its Mission: ${JSON.stringify(imported)}`)
      assert.equal(imported.acceptanceCriteriaVersion, version,
        `the import receipt must name the imported version: ${JSON.stringify(imported)}`)
      assert.deepEqual(imported.taskIds, tasks.map(task => task.taskId),
        `the import receipt must name every Task: ${JSON.stringify(imported)}`)
      assert.equal(imported.dependencyIds.length, dependencies.length,
        `the import receipt must name every edge: ${JSON.stringify(imported)}`)
      return imported
    }
    // Migration 224 stopped `evidenceId` being a bare string: every id must name a row in
    // `loom_artifact` for the same plan, and only the Host hashes the bytes. The fixture therefore
    // writes a real file into the Mission workspace and registers it before anything cites it.
    // Every chain below uses its own file name, because a Quick Chat Mission's workspace is the
    // one shared `<dataDir>/quick-chat` directory.
    const workspaceDirectory = join(dataDir, 'quick-chat')
    const sha256Of = contents => createHash('sha256').update(contents).digest('hex')
    const writeWorkspaceFile = async (relativePath, contents) => {
      await mkdir(workspaceDirectory, { recursive: true })
      const absolutePath = join(workspaceDirectory, relativePath)
      await writeFile(absolutePath, contents)
      return absolutePath
    }
    // Registration is the only way an evidence id becomes citable. The assertions pin the wire
    // shape the Host returns and prove it hashed the bytes on disk rather than a client digest.
    const registerArtifact = async ({ missionId, planId, relativePath, contents, taskId }) => {
      const registered = await core.request('loom.artifact.register', {
        missionId,
        relativePath,
        ...(taskId ? { taskId } : {})
      })
      const { artifact } = registered
      assert.equal(registered.replayed, false,
        `the first registration of ${relativePath} must not be a replay: ${JSON.stringify(registered)}`)
      assert.equal(typeof artifact.artifactId, 'string',
        `the registration receipt must carry an artifactId: ${JSON.stringify(artifact)}`)
      assert.equal(artifact.planId, planId,
        `the artifact must be bound to the Mission's plan: ${JSON.stringify(artifact)}`)
      assert.equal(artifact.taskId, taskId ?? null,
        `the artifact must echo the Task it was registered for: ${JSON.stringify(artifact)}`)
      assert.equal(artifact.relativePath, relativePath,
        `the artifact must keep its Mission-relative path: ${JSON.stringify(artifact)}`)
      assert.equal(artifact.sha256, sha256Of(contents),
        `the Host must hash the bytes on disk, never a client digest: ${JSON.stringify(artifact)}`)
      assert.equal(artifact.sizeBytes, Buffer.byteLength(contents),
        `the Host must record the registered byte count: ${JSON.stringify(artifact)}`)
      assert.equal(artifact.creatorId, 'local_user',
        `the Host must inject the creator identity: ${JSON.stringify(artifact)}`)
      return artifact
    }
    // Write and register one evidence file, handing back what a later tamper needs as well.
    const deliverEvidence = async ({ missionId, planId, version, taskId }) => {
      const relativePath = `loom-evidence-${version}.txt`
      const contents = `LOOM delivery evidence for ${version}\n`
      await writeWorkspaceFile(relativePath, contents)
      const artifact = await registerArtifact({ missionId, planId, relativePath, contents, taskId })
      return { relativePath, contents, artifact, artifactId: artifact.artifactId }
    }
    // Returns the listing too, so every status assertion can print the raw response.
    const taskStatus = async (missionId, taskId) => {
      const listed = await core.request('loom.tasks.list', { missionId })
      const task = listed.find(entry => entry.taskId === taskId)
      assert.ok(task, `task ${taskId} must be listed for its Mission: ${JSON.stringify(listed)}`)
      return { status: task.status, listed }
    }
    // A replay must not append a row, so the list itself is the evidence.
    const expectListLength = async (method, missionId, expected, message) => {
      const listed = await core.request(method, { missionId })
      assert.equal(listed.length, expected, `${message}: ${JSON.stringify(listed)}`)
    }
    // Both anti-cheat chains submit through the same side; only the verdict differs.
    const deliverCandidate = async ({ missionId, planId, taskId, downstreamTaskId, version }) => {
      for (const releasedTaskId of [taskId, downstreamTaskId]) {
        const released = await core.request('loom.task.release', { missionId, taskId: releasedTaskId })
        assert.equal(released.task.status, 'ready',
          `loom.task.release must move ${releasedTaskId} to ready: ${JSON.stringify(released)}`)
      }
      const agentRunId = randomUUID()
      const claim = await core.request('loom.claim.acquire', {
        missionId,
        taskId,
        agentRunId,
        commandId: randomUUID()
      })
      assert.equal(claim.replayed, false,
        `the first claim of ${taskId} must not be a replay: ${JSON.stringify(claim)}`)
      claims.add(claim.claimId)
      // 224: the submission cites a registered artifact, never a bare string.
      const evidence = await deliverEvidence({ missionId, planId, version, taskId })
      const candidate = await core.request('loom.candidate.record', {
        missionId,
        taskId,
        agentRunId,
        claimId: claim.claimId,
        fenceGeneration: claim.fenceGeneration,
        commandId: randomUUID(),
        contentHash: createHash('sha256').update(`${version} artifact`).digest('hex'),
        evidenceIds: [evidence.artifactId],
        acceptanceCriteriaVersion: version
      })
      assert.equal(candidate.taskId, taskId, `the candidate must bind its Task: ${JSON.stringify(candidate)}`)
      assert.deepEqual(candidate.evidenceIds, [evidence.artifactId],
        `the candidate must keep the registered evidence id: ${JSON.stringify(candidate)}`)
      return { agentRunId, claim, candidate, evidence }
    }

    // ---- The accepted delivery: every step of the chain, in contract order ----
    const missionId = await createMission('LOOM delivery chain fixture')
    const version = 'ac-chain'
    const criteria = [
      { criterionId: 'criterion-artifact', text: 'the delivery names the artifact it produced' },
      { criterionId: 'criterion-chain', text: 'the delivery was reviewed before it was verified' }
    ]
    const upstreamTaskId = 'loom-chain-upstream'
    const downstreamTaskId = 'loom-chain-downstream'
    const imported = await importPlan({
      missionId,
      version,
      criteria,
      tasks: [
        { taskId: upstreamTaskId, title: 'Produce the artifact', description: 'Upstream half of the chain' },
        { taskId: downstreamTaskId, title: 'Consume the artifact', description: 'Downstream half of the chain' }
      ],
      dependencies: [{ upstreamTaskId, downstreamTaskId, condition: 'artifact_accepted' }]
    })
    assert.equal(typeof imported.planId, 'string', `the import receipt must carry its planId: ${JSON.stringify(imported)}`)
    const [dependencyId] = imported.dependencyIds
    // 224: the chain's evidence is a real file in the Mission workspace, registered against this
    // plan, before either receipt below is allowed to cite it.
    const chainEvidence = await deliverEvidence({
      missionId,
      planId: imported.planId,
      version,
      taskId: upstreamTaskId
    })

    // Release is only a DRAFT -> READY move and does not look at the edges, which is why both
    // Tasks can be released before anything upstream was delivered.
    for (const releasedTaskId of [upstreamTaskId, downstreamTaskId]) {
      const released = await core.request('loom.task.release', { missionId, taskId: releasedTaskId })
      assert.equal(released.missionId, missionId,
        `loom.task.release must answer for its Mission: ${JSON.stringify(released)}`)
      assert.equal(released.planId, imported.planId,
        `the release receipt must name the plan: ${JSON.stringify(released)}`)
      assert.equal(released.task.taskId, releasedTaskId,
        `the release receipt must name its Task: ${JSON.stringify(released)}`)
      assert.equal(released.task.status, 'ready',
        `loom.task.release must move ${releasedTaskId} to ready: ${JSON.stringify(released)}`)
    }

    const claimCommandId = randomUUID()
    const upstreamRunId = randomUUID()
    const claim = await core.request('loom.claim.acquire', {
      missionId,
      taskId: upstreamTaskId,
      agentRunId: upstreamRunId,
      commandId: claimCommandId
    })
    assert.equal(claim.taskId, upstreamTaskId, `the claim must bind its Task: ${JSON.stringify(claim)}`)
    assert.equal(claim.agentRunId, upstreamRunId, `the claim must bind its AgentRun: ${JSON.stringify(claim)}`)
    assert.equal(claim.replayed, false, `the first claim must not be a replay: ${JSON.stringify(claim)}`)
    assert.equal(typeof claim.claimId, 'string', `the claim receipt must carry its claimId: ${JSON.stringify(claim)}`)
    assert.ok(Number.isInteger(claim.fenceGeneration) && claim.fenceGeneration >= 1,
      `the claim receipt must carry a fence generation: ${JSON.stringify(claim)}`)
    claims.add(claim.claimId)

    const contentHash = createHash('sha256').update('loom delivery chain artifact').digest('hex')
    const candidateParams = {
      missionId,
      taskId: upstreamTaskId,
      agentRunId: upstreamRunId,
      claimId: claim.claimId,
      fenceGeneration: claim.fenceGeneration,
      commandId: randomUUID(),
      contentHash,
      evidenceIds: [chainEvidence.artifactId],
      acceptanceCriteriaVersion: version
    }
    const candidate = await core.request('loom.candidate.record', candidateParams)
    assert.equal(candidate.taskId, upstreamTaskId, `the candidate must bind its Task: ${JSON.stringify(candidate)}`)
    assert.equal(candidate.agentRunId, upstreamRunId, `the candidate must bind its AgentRun: ${JSON.stringify(candidate)}`)
    assert.equal(candidate.contentHash, contentHash, `the candidate must keep its content hash: ${JSON.stringify(candidate)}`)
    assert.equal(candidate.replayed, false, `the first submission must not be a replay: ${JSON.stringify(candidate)}`)
    assert.equal(typeof candidate.candidateId, 'string',
      `the candidate receipt must carry its candidateId: ${JSON.stringify(candidate)}`)
    assert.equal(candidate.verificationStatus, 'unverified',
      `a new candidate starts unverified: ${JSON.stringify(candidate)}`)
    assert.equal(candidate.acceptanceStatus, 'pending',
      `a new candidate starts pending acceptance: ${JSON.stringify(candidate)}`)
    const afterCandidate = await taskStatus(missionId, upstreamTaskId)
    assert.equal(afterCandidate.status, 'in_review',
      `a recorded candidate must move its Task into review: ${JSON.stringify(afterCandidate.listed)}`)

    const reviewParams = {
      missionId,
      taskId: upstreamTaskId,
      candidateId: candidate.candidateId,
      commandId: randomUUID(),
      acceptanceCriteriaVersion: version,
      verdict: 'accepted',
      reason: 'the recorded artifact answers both criteria',
      criteriaResults: criterionResults(criteria, true),
      // A client must never choose the reviewer: the Host injects the trusted identity and
      // overwrites whatever the payload carries.
      reviewerId: 'fake'
    }
    const review = await core.request('loom.review.record', reviewParams)
    assert.equal(review.replayed, false, `the first verdict must not be a replay: ${JSON.stringify(review)}`)
    assert.equal(review.review.verdict, 'accepted', `the receipt must keep the verdict: ${JSON.stringify(review)}`)
    assert.equal(review.review.reviewerId, 'local_user',
      `the Host must overwrite a spoofed reviewerId: ${JSON.stringify(review)}`)
    assert.equal(review.taskStatus, 'done',
      `an accepted review must finish its Task: ${JSON.stringify(review)}`)
    assert.equal(review.candidateAcceptanceStatus, 'accepted',
      `an accepted review must accept its candidate: ${JSON.stringify(review)}`)
    const reviewId = review.review.reviewId
    // (a) The verdict alone releases nothing, so the trace stays absent.
    assert.deepEqual(review.releasedDependencyIds, [],
      `an accepted review without a verification must release no dependency: ${JSON.stringify(review)}`)
    const frozenFree = await core.request('loom.dependencies.list', { missionId })
    assert.equal(frozenFree.length, 1, `the plan must still hold its one edge: ${JSON.stringify(frozenFree)}`)
    assert.equal(frozenFree[0].dependencyId, dependencyId,
      `the listed edge must be the imported one: ${JSON.stringify(frozenFree)}`)
    assert.equal(frozenFree[0].condition, 'artifact_accepted',
      `the listed edge must keep its release condition: ${JSON.stringify(frozenFree)}`)
    assert.equal(frozenFree[0].resolution, null,
      `an unreleased artifact edge must keep no frozen resolution: ${JSON.stringify(frozenFree)}`)

    // (b) A downstream Task cannot be claimed while its artifact edge is frozen-free.
    await expectRejection(core.request('loom.claim.acquire', {
      missionId,
      taskId: downstreamTaskId,
      agentRunId: randomUUID(),
      commandId: randomUUID()
    }), 'loom.claim.acquire', 'LOOM_DEPENDENCY_UNRELEASED')

    const verificationParams = {
      missionId,
      taskId: upstreamTaskId,
      candidateId: candidate.candidateId,
      commandId: randomUUID(),
      method: 'e2e',
      result: 'passed',
      evidenceIds: [chainEvidence.artifactId],
      // Same spoof on the evidence axis: the Host owns the executor identity too.
      executorId: 'fake'
    }
    const verification = await core.request('loom.verification.record', verificationParams)
    assert.equal(verification.replayed, false, `the first check must not be a replay: ${JSON.stringify(verification)}`)
    assert.equal(verification.candidateVerificationStatus, 'verified',
      `a passing check must verify the candidate: ${JSON.stringify(verification)}`)
    assert.equal(verification.verification.executorId, 'local_user',
      `the Host must overwrite a spoofed executorId: ${JSON.stringify(verification)}`)
    assert.equal(verification.verification.method, 'e2e',
      `the receipt must keep the verification method: ${JSON.stringify(verification)}`)
    assert.equal(verification.verification.result, 'passed',
      `the receipt must keep the verification result: ${JSON.stringify(verification)}`)
    assert.deepEqual(verification.releasedDependencyIds, [dependencyId],
      `a passing verification must release the accepted artifact edge: ${JSON.stringify(verification)}`)

    // (f) The frozen trace must name the exact candidate and review the receipts named.
    const releasedEdges = await core.request('loom.dependencies.list', { missionId })
    assert.equal(releasedEdges.length, 1, `the plan must still hold its one edge: ${JSON.stringify(releasedEdges)}`)
    const [edge] = releasedEdges
    assert.ok(edge.resolution, `a released artifact edge must freeze its trace: ${JSON.stringify(edge)}`)
    assert.equal(edge.resolution.candidateId, candidate.candidateId,
      `the trace must name the verified candidate: ${JSON.stringify(edge.resolution)}`)
    assert.equal(edge.resolution.reviewId, reviewId,
      `the trace must name the accepting review: ${JSON.stringify(edge.resolution)}`)
    assert.ok(Number.isInteger(edge.resolution.upstreamTaskRevision) && edge.resolution.upstreamTaskRevision > 0,
      `the trace must name the completing revision: ${JSON.stringify(edge.resolution)}`)
    assert.equal(typeof edge.resolution.resolvedAt, 'string',
      `the trace must name when it froze: ${JSON.stringify(edge.resolution)}`)

    // (c) With the edge released, the same downstream Task is claimable under a new command.
    const downstreamRunId = randomUUID()
    const downstreamClaim = await core.request('loom.claim.acquire', {
      missionId,
      taskId: downstreamTaskId,
      agentRunId: downstreamRunId,
      commandId: randomUUID()
    })
    assert.equal(downstreamClaim.taskId, downstreamTaskId,
      `the released downstream Task must be claimable: ${JSON.stringify(downstreamClaim)}`)
    assert.equal(downstreamClaim.agentRunId, downstreamRunId,
      `the downstream claim must bind its AgentRun: ${JSON.stringify(downstreamClaim)}`)
    assert.equal(downstreamClaim.replayed, false,
      `the downstream claim is a new command, not a replay: ${JSON.stringify(downstreamClaim)}`)
    claims.add(downstreamClaim.claimId)

    // (g) Idempotency. The same command at the same target returns the original row; the same
    // command at another target is a conflict; neither writes a row.
    const replayedClaim = await core.request('loom.claim.acquire', {
      missionId,
      taskId: upstreamTaskId,
      agentRunId: upstreamRunId,
      commandId: claimCommandId
    })
    assert.equal(replayedClaim.replayed, true,
      `a replayed claim command must report its replay: ${JSON.stringify(replayedClaim)}`)
    assert.equal(replayedClaim.claimId, claim.claimId,
      `a replayed claim command must return the original claim: ${JSON.stringify(replayedClaim)}`)
    assert.equal(replayedClaim.fenceGeneration, claim.fenceGeneration,
      `a replay must not advance the fence: ${JSON.stringify(replayedClaim)}`)
    await expectRejection(core.request('loom.claim.acquire', {
      missionId,
      taskId: upstreamTaskId,
      agentRunId: randomUUID(),
      commandId: claimCommandId
    }), 'loom.claim.acquire', 'LOOM_CLAIM_COMMAND_REUSED')

    const replayedCandidate = await core.request('loom.candidate.record', candidateParams)
    assert.equal(replayedCandidate.replayed, true,
      `a replayed candidate command must report its replay: ${JSON.stringify(replayedCandidate)}`)
    assert.equal(replayedCandidate.candidateId, candidate.candidateId,
      `a replayed candidate command must return the original candidate: ${JSON.stringify(replayedCandidate)}`)
    await expectListLength('loom.candidates.list', missionId, 1,
      'a replayed candidate command must not record a second candidate')
    await expectRejection(core.request('loom.candidate.record', { ...candidateParams, agentRunId: randomUUID() }),
      'loom.candidate.record', 'LOOM_CANDIDATE_COMMAND_REUSED')

    const replayedReview = await core.request('loom.review.record', reviewParams)
    assert.equal(replayedReview.replayed, true,
      `a replayed review command must report its replay: ${JSON.stringify(replayedReview)}`)
    assert.equal(replayedReview.review.reviewId, reviewId,
      `a replayed review command must return the original review: ${JSON.stringify(replayedReview)}`)
    assert.deepEqual(replayedReview.releasedDependencyIds, [],
      `a replayed review must not claim a release it did not perform: ${JSON.stringify(replayedReview)}`)
    await expectListLength('loom.reviews.list', missionId, 1,
      'a replayed review command must not record a second review')
    await expectRejection(core.request('loom.review.record', { ...reviewParams, candidateId: 'candidate-other' }),
      'loom.review.record', 'LOOM_REVIEW_REPLAY_CONFLICT')

    const replayedVerification = await core.request('loom.verification.record', verificationParams)
    assert.equal(replayedVerification.replayed, true,
      `a replayed verification command must report its replay: ${JSON.stringify(replayedVerification)}`)
    assert.equal(replayedVerification.verification.verificationId, verification.verification.verificationId,
      `a replayed verification command must return the original check: ${JSON.stringify(replayedVerification)}`)
    assert.deepEqual(replayedVerification.releasedDependencyIds, [],
      `a replayed verification must not claim a release it did not perform: ${JSON.stringify(replayedVerification)}`)
    await expectListLength('loom.verifications.list', missionId, 1,
      'a replayed verification command must not record a second verification')
    await expectRejection(core.request('loom.verification.record', { ...verificationParams, candidateId: 'candidate-other' }),
      'loom.verification.record', 'LOOM_VERIFICATION_REPLAY_CONFLICT')

    // The two axes stay independent in the read model, pinned to the Plan's snapshot.
    const [storedCandidate] = await core.request('loom.candidates.list', { missionId })
    assert.equal(storedCandidate.candidateId, candidate.candidateId,
      `the Mission must list exactly its candidate: ${JSON.stringify(storedCandidate)}`)
    assert.equal(storedCandidate.verificationStatus, 'verified',
      `the listed candidate must stay verified: ${JSON.stringify(storedCandidate)}`)
    assert.equal(storedCandidate.acceptanceStatus, 'accepted',
      `the listed candidate must stay accepted: ${JSON.stringify(storedCandidate)}`)
    assert.deepEqual(storedCandidate.acceptanceCriteria, { version, criteria },
      `the listed candidate must keep its frozen criteria snapshot: ${JSON.stringify(storedCandidate)}`)
    const afterAcceptance = await taskStatus(missionId, upstreamTaskId)
    assert.equal(afterAcceptance.status, 'done',
      `the accepted and verified Task must stay done: ${JSON.stringify(afterAcceptance.listed)}`)

    // (d) Anti-cheat: an edge needs the pair - an accepting review AND a passing check.
    // Neither half alone may release it.
    const verificationOnlyMissionId = await createMission('LOOM verification without an accepting review')
    const verificationOnlyUpstreamId = 'loom-verify-only-upstream'
    const verificationOnlyDownstreamId = 'loom-verify-only-downstream'
    const verificationOnlyPlan = await importPlan({
      missionId: verificationOnlyMissionId,
      version: 'ac-verify-only',
      criteria: [{ criterionId: 'criterion-verify-only', text: 'a check alone never releases the edge' }],
      tasks: [
        { taskId: verificationOnlyUpstreamId, title: 'Produce the artifact', description: 'Checked but never reviewed' },
        { taskId: verificationOnlyDownstreamId, title: 'Consume the artifact', description: 'Must stay blocked' }
      ],
      dependencies: [{
        upstreamTaskId: verificationOnlyUpstreamId,
        downstreamTaskId: verificationOnlyDownstreamId,
        condition: 'artifact_accepted'
      }]
    })
    assert.equal(verificationOnlyPlan.dependencyIds.length, 1,
      `the verification-only plan must keep its edge: ${JSON.stringify(verificationOnlyPlan)}`)
    const verificationOnlyArtifact = await deliverCandidate({
      missionId: verificationOnlyMissionId,
      planId: verificationOnlyPlan.planId,
      taskId: verificationOnlyUpstreamId,
      downstreamTaskId: verificationOnlyDownstreamId,
      version: 'ac-verify-only'
    })
    // A check is judged against the bytes that were registered, not against whatever the workspace
    // holds now: this file is rewritten after registration and the check below still passes.
    const verificationOnlyRewritten = `${verificationOnlyArtifact.evidence.contents}rewritten after registration\n`
    await writeWorkspaceFile(verificationOnlyArtifact.evidence.relativePath, verificationOnlyRewritten)
    assert.equal(
      sha256Of(await readFile(join(workspaceDirectory, verificationOnlyArtifact.evidence.relativePath))),
      sha256Of(verificationOnlyRewritten),
      `the evidence file must hold the rewritten bytes: ${verificationOnlyArtifact.evidence.relativePath}`)
    assert.notEqual(sha256Of(verificationOnlyRewritten), verificationOnlyArtifact.evidence.artifact.sha256,
      'the rewritten bytes must differ from the registered digest')
    const verificationOnly = await core.request('loom.verification.record', {
      missionId: verificationOnlyMissionId,
      taskId: verificationOnlyUpstreamId,
      candidateId: verificationOnlyArtifact.candidate.candidateId,
      commandId: randomUUID(),
      method: 'e2e',
      result: 'passed',
      evidenceIds: [verificationOnlyArtifact.evidence.artifactId],
      executorId: 'fake'
    })
    assert.equal(verificationOnly.candidateVerificationStatus, 'verified',
      `the check still verifies the candidate: ${JSON.stringify(verificationOnly)}`)
    assert.deepEqual(verificationOnly.releasedDependencyIds, [],
      `a passing verification without an accepting review must release no dependency: ${JSON.stringify(verificationOnly)}`)
    assert.equal((await core.request('loom.dependencies.list', { missionId: verificationOnlyMissionId }))[0].resolution, null,
      'a verification-only delivery must leave the artifact edge frozen-free')
    const afterVerificationOnly = await taskStatus(verificationOnlyMissionId, verificationOnlyUpstreamId)
    assert.equal(afterVerificationOnly.status, 'in_review',
      `a verification alone must not move the Task out of review: ${JSON.stringify(afterVerificationOnly.listed)}`)
    await expectRejection(core.request('loom.claim.acquire', {
      missionId: verificationOnlyMissionId,
      taskId: verificationOnlyDownstreamId,
      agentRunId: randomUUID(),
      commandId: randomUUID()
    }), 'loom.claim.acquire', 'LOOM_DEPENDENCY_UNRELEASED')

    const rejectedMissionId = await createMission('LOOM verification after a rejected review')
    const rejectedUpstreamId = 'loom-reject-upstream'
    const rejectedDownstreamId = 'loom-reject-downstream'
    const rejectedCriteria = [{ criterionId: 'criterion-rejected', text: 'a rejected verdict keeps the edge closed' }]
    const rejectedPlan = await importPlan({
      missionId: rejectedMissionId,
      version: 'ac-reject',
      criteria: rejectedCriteria,
      tasks: [
        { taskId: rejectedUpstreamId, title: 'Produce the artifact', description: 'Rejected then checked' },
        { taskId: rejectedDownstreamId, title: 'Consume the artifact', description: 'Must stay blocked' }
      ],
      dependencies: [{
        upstreamTaskId: rejectedUpstreamId,
        downstreamTaskId: rejectedDownstreamId,
        condition: 'artifact_accepted'
      }]
    })
    assert.equal(rejectedPlan.dependencyIds.length, 1,
      `the rejected-delivery plan must keep its edge: ${JSON.stringify(rejectedPlan)}`)
    const rejectedArtifact = await deliverCandidate({
      missionId: rejectedMissionId,
      planId: rejectedPlan.planId,
      taskId: rejectedUpstreamId,
      downstreamTaskId: rejectedDownstreamId,
      version: 'ac-reject'
    })
    const rejectedReview = await core.request('loom.review.record', {
      missionId: rejectedMissionId,
      taskId: rejectedUpstreamId,
      candidateId: rejectedArtifact.candidate.candidateId,
      commandId: randomUUID(),
      acceptanceCriteriaVersion: 'ac-reject',
      verdict: 'rejected',
      reason: 'the delivery does not answer the criterion',
      criteriaResults: criterionResults(rejectedCriteria, false),
      reviewerId: 'fake'
    })
    assert.equal(rejectedReview.replayed, false,
      `the rejection must not be a replay: ${JSON.stringify(rejectedReview)}`)
    assert.equal(rejectedReview.taskStatus, 'ready',
      `a rejected review must return the Task to ready: ${JSON.stringify(rejectedReview)}`)
    assert.equal(rejectedReview.candidateAcceptanceStatus, 'rejected',
      `a rejected review must reject its candidate: ${JSON.stringify(rejectedReview)}`)
    assert.deepEqual(rejectedReview.releasedDependencyIds, [],
      `a rejected review must release no dependency: ${JSON.stringify(rejectedReview)}`)
    const verificationAfterRejection = await core.request('loom.verification.record', {
      missionId: rejectedMissionId,
      taskId: rejectedUpstreamId,
      candidateId: rejectedArtifact.candidate.candidateId,
      commandId: randomUUID(),
      method: 'e2e',
      result: 'passed',
      evidenceIds: [rejectedArtifact.evidence.artifactId],
      executorId: 'fake'
    })
    assert.equal(verificationAfterRejection.candidateVerificationStatus, 'verified',
      `the check still verifies the candidate: ${JSON.stringify(verificationAfterRejection)}`)
    assert.deepEqual(verificationAfterRejection.releasedDependencyIds, [],
      `a rejection keeps the edge closed even after a passing verification: ${JSON.stringify(verificationAfterRejection)}`)
    assert.equal((await core.request('loom.dependencies.list', { missionId: rejectedMissionId }))[0].resolution, null,
      'a rejected delivery must leave the artifact edge frozen-free')
    await expectRejection(core.request('loom.claim.acquire', {
      missionId: rejectedMissionId,
      taskId: rejectedDownstreamId,
      agentRunId: randomUUID(),
      commandId: randomUUID()
    }), 'loom.claim.acquire', 'LOOM_DEPENDENCY_UNRELEASED')

    // ---- Migration 224 anti-cheat: an evidence id must name a registered artifact whose bytes
    // still match what was registered, and only a *passing* check is held to that standard. These
    // three chains run after the accepted delivery above, so the release path stays green.

    // (h1) An unregistered evidence id cannot be cited at all. A fresh commandId with an
    // otherwise valid submission makes the evidence rule the only thing that can refuse it.
    const unregisteredMissionId = await createMission('LOOM unregistered evidence')
    const unregisteredTaskId = 'loom-unregistered-task'
    const unregisteredVersion = 'ac-unregistered'
    await importPlan({
      missionId: unregisteredMissionId,
      version: unregisteredVersion,
      criteria: [{ criterionId: 'criterion-unregistered', text: 'an unknown evidence id cannot be cited' }],
      tasks: [{ taskId: unregisteredTaskId, title: 'Cite unknown evidence', description: 'Must be refused' }],
      dependencies: []
    })
    const unregisteredRelease = await core.request('loom.task.release', {
      missionId: unregisteredMissionId,
      taskId: unregisteredTaskId
    })
    assert.equal(unregisteredRelease.task.status, 'ready',
      `the unregistered-evidence Task must start ready: ${JSON.stringify(unregisteredRelease)}`)
    const unregisteredRunId = randomUUID()
    const unregisteredClaim = await core.request('loom.claim.acquire', {
      missionId: unregisteredMissionId,
      taskId: unregisteredTaskId,
      agentRunId: unregisteredRunId,
      commandId: randomUUID()
    })
    assert.equal(unregisteredClaim.replayed, false,
      `the unregistered-evidence claim must not be a replay: ${JSON.stringify(unregisteredClaim)}`)
    claims.add(unregisteredClaim.claimId)
    const unregisteredEvidenceId = 'evidence-never-registered'
    await expectRejection(core.request('loom.candidate.record', {
      missionId: unregisteredMissionId,
      taskId: unregisteredTaskId,
      agentRunId: unregisteredRunId,
      claimId: unregisteredClaim.claimId,
      fenceGeneration: unregisteredClaim.fenceGeneration,
      commandId: randomUUID(),
      contentHash: sha256Of('unregistered evidence artifact'),
      evidenceIds: [unregisteredEvidenceId],
      acceptanceCriteriaVersion: unregisteredVersion
    }), 'loom.candidate.record', 'LOOM_EVIDENCE_NOT_FOUND')
    const afterUnregistered = await taskStatus(unregisteredMissionId, unregisteredTaskId)
    assert.equal(afterUnregistered.status, 'ready',
      `a candidate citing unregistered evidence must leave its Task ready, not in review: ${JSON.stringify(afterUnregistered.listed)}`)
    await expectListLength('loom.candidates.list', unregisteredMissionId, 0,
      'a candidate citing unregistered evidence must not be recorded')

    // (h2) Changed bytes cannot pass: the archived Blob, which is what a check actually reads, is
    // damaged on disk below, so the very first check over it must be refused and store nothing.
    // The positive half - a rewritten workspace file that leaves the archived digest alone - is
    // covered by the verification-only chain above.
    const tamperMissionId = await createMission('LOOM tampered evidence')
    const tamperUpstreamId = 'loom-tamper-upstream'
    const tamperDownstreamId = 'loom-tamper-downstream'
    const tamperVersion = 'ac-tamper'
    const tamperPlan = await importPlan({
      missionId: tamperMissionId,
      version: tamperVersion,
      criteria: [{ criterionId: 'criterion-tamper', text: 'changed bytes cannot pass a check' }],
      tasks: [
        { taskId: tamperUpstreamId, title: 'Produce the artifact', description: 'Registered then rewritten' },
        { taskId: tamperDownstreamId, title: 'Consume the artifact', description: 'Must stay blocked' }
      ],
      dependencies: [{
        upstreamTaskId: tamperUpstreamId,
        downstreamTaskId: tamperDownstreamId,
        condition: 'artifact_accepted'
      }]
    })
    assert.equal(tamperPlan.dependencyIds.length, 1,
      `the tampered-evidence plan must keep its edge: ${JSON.stringify(tamperPlan)}`)
    const tamperArtifact = await deliverCandidate({
      missionId: tamperMissionId,
      planId: tamperPlan.planId,
      taskId: tamperUpstreamId,
      downstreamTaskId: tamperDownstreamId,
      version: tamperVersion
    })
    const tamperedContents = `${tamperArtifact.evidence.contents}rewritten after registration\n`
    await writeWorkspaceFile(tamperArtifact.evidence.relativePath, tamperedContents)
    // The tamper has to be real on disk, or the archived-bytes proof below would say nothing.
    assert.equal(
      sha256Of(await readFile(join(workspaceDirectory, tamperArtifact.evidence.relativePath))),
      sha256Of(tamperedContents),
      `the evidence file must hold the rewritten bytes: ${tamperArtifact.evidence.relativePath}`)
    assert.notEqual(sha256Of(tamperedContents), tamperArtifact.evidence.artifact.sha256,
      'the rewritten bytes must differ from the registered digest')
    // A passing check reads the archived bytes, so the first check over this candidate must be
    // refused once the archive itself is damaged. Its location is never guessed: the artifact's
    // snapshot row names the Blob, the Blob row names its storage path, and both are read
    // read-only and closed again before a single byte is written. Everything is restored in the
    // finally block, so the failed-check chain below runs over the registered bytes.
    const archivedSha256 = tamperArtifact.evidence.artifact.sha256
    let snapshotRow
    let blobRow
    let blobPath
    {
      let blobRead
      try {
        blobRead = new DatabaseSync(join(dataDir, 'rovai.sqlite'), { readOnly: true })
        snapshotRow = blobRead.prepare(
          'SELECT blob_id, sha256, size_bytes FROM loom_artifact_snapshot WHERE artifact_id = ?'
        ).get(tamperArtifact.evidence.artifactId)
        assert.ok(snapshotRow,
          `the registered artifact must own one archived snapshot: ${tamperArtifact.evidence.artifactId}`)
        assert.equal(snapshotRow.sha256, archivedSha256,
          `the snapshot must store the registered digest: ${JSON.stringify(snapshotRow)}`)
        blobRow = blobRead.prepare(
          'SELECT sha256, byte_size, storage_relative_path, state FROM managed_blob WHERE id = ?'
        ).get(snapshotRow.blob_id)
        assert.ok(blobRow, `the snapshot must resolve to one Managed Blob: ${JSON.stringify(snapshotRow)}`)
        assert.equal(blobRow.sha256, archivedSha256,
          `the Managed Blob must be content-addressed by the registered digest: ${JSON.stringify(blobRow)}`)
        assert.equal(blobRow.byte_size, snapshotRow.size_bytes,
          `the Managed Blob must agree with its snapshot size: ${JSON.stringify(blobRow)}`)
      } finally {
        if (blobRead) blobRead.close()
      }
      const blobRoot = resolve(dataDir, 'managed-blobs')
      assert.equal(isAbsolute(blobRow.storage_relative_path), false,
        `a stored Managed Blob path must be relative to Core's data dir: ${JSON.stringify(blobRow)}`)
      blobPath = resolve(blobRoot, blobRow.storage_relative_path)
      assert.ok(!isAbsolute(relative(blobRoot, blobPath)) && relative(blobRoot, blobPath) !== ''
        && !relative(blobRoot, blobPath).startsWith(`..${sep}`) && relative(blobRoot, blobPath) !== '..',
      `the Managed Blob path must stay inside ${blobRoot}: ${blobPath}`)
    }
    const originalBlobStat = await lstat(blobPath)
    assert.ok(originalBlobStat.isFile() && !originalBlobStat.isSymbolicLink(),
      `the archived Blob must be one plain file, never a link: ${blobPath}`)
    const originalBlobBytes = await readFile(blobPath)
    assert.equal(sha256Of(originalBlobBytes), archivedSha256,
      `the archived Blob must still hold the registered bytes: ${blobPath}`)
    assert.equal(originalBlobBytes.length, snapshotRow.size_bytes,
      `the archived Blob must keep its recorded size: ${JSON.stringify(snapshotRow)}`)
    assert.equal(originalBlobBytes.toString('utf8'), tamperArtifact.evidence.contents,
      `the archived Blob must hold exactly the registered evidence: ${blobPath}`)
    const damagedBlobBytes = Buffer.from(originalBlobBytes)
    damagedBlobBytes[damagedBlobBytes.length - 1] ^= 0xff
    assert.equal(damagedBlobBytes.length, originalBlobBytes.length,
      'the damage must keep the recorded size so the refusal is about content, not truncation')
    assert.notEqual(sha256Of(damagedBlobBytes), archivedSha256,
      'the damaged bytes must differ from the registered digest')
    try {
      await writeFile(blobPath, damagedBlobBytes)
      assert.equal(sha256Of(await readFile(blobPath)), sha256Of(damagedBlobBytes),
        `the archived Blob must really hold the damaged bytes: ${blobPath}`)
      await expectRejection(core.request('loom.verification.record', {
        missionId: tamperMissionId,
        taskId: tamperUpstreamId,
        candidateId: tamperArtifact.candidate.candidateId,
        commandId: randomUUID(),
        method: 'e2e',
        result: 'passed',
        evidenceIds: [tamperArtifact.evidence.artifactId],
        executorId: 'fake'
      }), 'loom.verification.record', 'LOOM_EVIDENCE_UNREADABLE')
      await expectListLength('loom.verifications.list', tamperMissionId, 0,
        'a check over a damaged archive must record no verification')
      const [stillUnverifiedCandidate] = await core.request('loom.candidates.list', { missionId: tamperMissionId })
      assert.equal(stillUnverifiedCandidate.candidateId, tamperArtifact.candidate.candidateId,
        `the Mission must list exactly its one candidate: ${JSON.stringify(stillUnverifiedCandidate)}`)
      assert.equal(stillUnverifiedCandidate.verificationStatus, 'unverified',
        `a refused check must leave the candidate unverified: ${JSON.stringify(stillUnverifiedCandidate)}`)
    } finally {
      await writeFile(blobPath, originalBlobBytes)
      assert.equal(sha256Of(await readFile(blobPath)), archivedSha256,
        `the archived Blob must be restored to its registered bytes: ${blobPath}`)
    }

    // (h3) The same changed bytes may still be *reported as failing*: a failed check is a
    // conclusion, not a claim about the bytes, so it records and moves only the check axis.
    const tamperFailed = await core.request('loom.verification.record', {
      missionId: tamperMissionId,
      taskId: tamperUpstreamId,
      candidateId: tamperArtifact.candidate.candidateId,
      commandId: randomUUID(),
      method: 'e2e',
      result: 'failed',
      evidenceIds: [tamperArtifact.evidence.artifactId],
      executorId: 'fake'
    })
    assert.equal(tamperFailed.replayed, false,
      `the failed check must not be a replay: ${JSON.stringify(tamperFailed)}`)
    assert.equal(tamperFailed.verification.result, 'failed',
      `the receipt must keep the failed result: ${JSON.stringify(tamperFailed)}`)
    assert.equal(tamperFailed.verification.executorId, 'local_user',
      `the Host must overwrite a spoofed executorId on a failed check too: ${JSON.stringify(tamperFailed)}`)
    assert.equal(tamperFailed.candidateVerificationStatus, 'failed',
      `a failed check must move the candidate's check axis to failed: ${JSON.stringify(tamperFailed)}`)
    assert.deepEqual(tamperFailed.releasedDependencyIds, [],
      `a failed check must release no dependency: ${JSON.stringify(tamperFailed)}`)
    await expectListLength('loom.verifications.list', tamperMissionId, 1,
      'the failed check must be the only verification stored for this Mission')
    const [failedCandidate] = await core.request('loom.candidates.list', { missionId: tamperMissionId })
    assert.equal(failedCandidate.candidateId, tamperArtifact.candidate.candidateId,
      `the Mission must list exactly its one candidate: ${JSON.stringify(failedCandidate)}`)
    assert.equal(failedCandidate.verificationStatus, 'failed',
      `the listed candidate must carry the failed check axis: ${JSON.stringify(failedCandidate)}`)
    assert.equal(failedCandidate.acceptanceStatus, 'pending',
      `a failed check must leave the acceptance axis pending: ${JSON.stringify(failedCandidate)}`)
    const tamperEdges = await core.request('loom.dependencies.list', { missionId: tamperMissionId })
    assert.equal(tamperEdges.length, 1,
      `the tampered-evidence plan must still hold its one edge: ${JSON.stringify(tamperEdges)}`)
    assert.equal(tamperEdges[0].resolution, null,
      'a failed check must leave the artifact edge frozen-free')
    const afterFailedCheck = await taskStatus(tamperMissionId, tamperUpstreamId)
    assert.equal(afterFailedCheck.status, 'in_review',
      `a failed check must not move the Task out of review: ${JSON.stringify(afterFailedCheck.listed)}`)
    await expectRejection(core.request('loom.claim.acquire', {
      missionId: tamperMissionId,
      taskId: tamperDownstreamId,
      agentRunId: randomUUID(),
      commandId: randomUUID()
    }), 'loom.claim.acquire', 'LOOM_DEPENDENCY_UNRELEASED')

    // (e) The injected identities are only visible in the authority itself, so the last
    // assertions read the file directly - read-only, after Core has closed it. A resolved
    // close() is not proof the pid is gone, so the gate below fails with the pid and stage
    // that ran out instead of letting the read continue.
    await stopCoreOrFail(core, 'before the stored LOOM rows are read')
    database = new DatabaseSync(join(dataDir, 'rovai.sqlite'), { readOnly: true })
    const reviewRows = database.prepare(
      'SELECT review_id, candidate_id, verdict, reviewer_id FROM loom_review ORDER BY reviewed_at, review_id'
    ).all()
    assert.equal(reviewRows.length, 2,
      `exactly one accepted and one rejected review must be stored: ${JSON.stringify(reviewRows)}`)
    assert.deepEqual([...new Set(reviewRows.map(row => row.reviewer_id))], ['local_user'],
      `every stored review must carry the Host identity, never the spoofed reviewerId: ${JSON.stringify(reviewRows)}`)
    const storedAcceptedReview = reviewRows.find(row => row.review_id === reviewId)
    assert.ok(storedAcceptedReview, `the accepted review must be stored: ${JSON.stringify(reviewRows)}`)
    assert.equal(storedAcceptedReview.verdict, 'ACCEPTED',
      `the stored verdict keeps its uppercase literal: ${JSON.stringify(storedAcceptedReview)}`)
    assert.equal(storedAcceptedReview.candidate_id, candidate.candidateId,
      `the stored review must keep its candidate: ${JSON.stringify(storedAcceptedReview)}`)
    const verificationRows = database.prepare(
      'SELECT verification_id, candidate_id, method, result, executor_id FROM loom_verification ORDER BY verified_at, verification_id'
    ).all()
    assert.equal(verificationRows.length, 4,
      `every recorded check must be stored once: ${JSON.stringify(verificationRows)}`)
    assert.deepEqual([...new Set(verificationRows.map(row => row.executor_id))], ['local_user'],
      `every stored verification must carry the Host identity, never the spoofed executorId: ${JSON.stringify(verificationRows)}`)
    // Three chains pass (the accepted delivery, the verification-only chain and the rejected
    // chain); the damaged-archive chain is the one recorded failure.
    const passedVerificationRows = verificationRows.filter(row => row.result === 'PASSED')
    assert.equal(passedVerificationRows.length, 3,
      `each passing chain must store exactly one PASSED check: ${JSON.stringify(verificationRows)}`)
    assert.ok(passedVerificationRows.every(row => row.method === 'e2e'),
      `every stored passing verification keeps its stored method: ${JSON.stringify(verificationRows)}`)
    const failedVerificationRows = verificationRows.filter(row => row.result === 'FAILED')
    assert.equal(failedVerificationRows.length, 1,
      `exactly one FAILED check must be stored: ${JSON.stringify(verificationRows)}`)
    assert.equal(failedVerificationRows[0].candidate_id, tamperArtifact.candidate.candidateId,
      `the stored FAILED check must be the tampered-bytes one: ${JSON.stringify(verificationRows)}`)
    assert.equal(failedVerificationRows[0].method, 'e2e',
      `the stored FAILED check must keep its method: ${JSON.stringify(verificationRows)}`)
    // 224 evidence: the registered digest is what storage keeps, so the tampered file cannot
    // silently rewrite the row a PASSED check would have been judged against.
    const artifactRows = database.prepare(
      'SELECT artifact_id, relative_path, sha256 FROM loom_artifact ORDER BY created_at, artifact_id'
    ).all()
    assert.equal(artifactRows.length, 4,
      `each of the four delivering chains must register exactly one artifact: ${JSON.stringify(artifactRows)}`)
    const storedTamperArtifact = artifactRows.find(row => row.artifact_id === tamperArtifact.evidence.artifactId)
    assert.ok(storedTamperArtifact,
      `the tampered-bytes artifact must be stored: ${JSON.stringify(artifactRows)}`)
    assert.equal(storedTamperArtifact.relative_path, tamperArtifact.evidence.relativePath,
      `the stored artifact must keep its Mission-relative path: ${JSON.stringify(storedTamperArtifact)}`)
    assert.equal(storedTamperArtifact.sha256, sha256Of(tamperArtifact.evidence.contents),
      `the stored artifact must keep the digest of the bytes it was registered with, not the rewritten file: ${JSON.stringify(storedTamperArtifact)}`)
    assert.notEqual(storedTamperArtifact.sha256, sha256Of(tamperedContents),
      'the stored digest must never follow the rewritten file')
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM loom_review WHERE reviewer_id='fake'").get().count, 0,
      'a spoofed reviewerId must never reach storage')
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM loom_verification WHERE executor_id='fake'").get().count, 0,
      'a spoofed executorId must never reach storage')
    // Row counts, not just receipts: a replay or a rejected attempt writes nothing.
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM loom_claim').get().count, claims.size,
      `a replayed or rejected claim command must not write a row (expected ${claims.size} accepted claims)`)
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM loom_candidate').get().count, 4,
      'each of the four delivering chains records exactly one candidate')
    database.close()
    database = null
  } finally {
    database?.close()
    // The walk below and the fixture delete both need Core's pid gone. If that cannot be
    // confirmed, the fixture is kept whole and the failure is raised immediately: inspecting or
    // deleting paths a live Core may still be writing would both race it and destroy the
    // evidence, so there is nothing safe left to run in this branch.
    let stopFailure = null
    try {
      await stopCoreOrFail(core, 'before the temporary root is inspected and deleted')
    } catch (error) {
      stopFailure = error
    }
    if (stopFailure) {
      preserveFixture = true
      throw Object.assign(stopFailure, { preservedFixture: fixture })
    }
    try {
      await removeEphemeralRuntimeCampFilesRoot(dataDir, {
        temporaryDirectory: fixture,
        homeDirectory: isolatedHome
      })
      // Core keeps its Runtime Files Root outside the data dir (inside the fixture HOME), so
      // it still has to be contained: nothing Core creates may leave the temporary root.
      assert.ok(contained(runtimeFilesRoot),
        `the Runtime Files Root must stay inside the exclusive temporary root: ${runtimeFilesRoot}`)
      const escapes = []
      const walk = async (directory) => {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          const path = join(directory, entry.name)
          // cargo's build tree is this test's, not Core's, and holds no Core-written path.
          if (path === cargoTargetDir) continue
          if (!contained(await realpath(path))) escapes.push(path)
          if (entry.isDirectory() && !entry.isSymbolicLink()) await walk(path)
        }
      }
      await walk(fixture)
      assert.deepEqual(escapes, [], 'every path Core materialized must resolve inside the temporary root')
      // Core may only populate the data dir it was given; it may not add a sibling to it.
      assert.deepEqual((await readdir(fixture)).sort(), rootBefore,
        'Core must create nothing beside the data dir it was given')
    } finally {
      await rm(fixture, { recursive: true, force: true })
    }
  }
})

// The delivery-chain seam owns its own user-scoped roots, so it needs a harness that can
// launch Core with a redirected environment and can kill the whole tree on a deadline.
// Framing, startup frames and the RPC/pending map stay identical to `startCore` above.
function startIsolatedCore({ dataDir, skillRoot, mcpPath, binaryPath, environment }) {
  const args = [
    ...coreDataDirectoryArguments(dataDir, { homeDirectory: environment.HOME }),
    '--skill-library-root', skillRoot,
    '--mcp-config-path', mcpPath
  ]
  const child = spawn(binaryPath, args, {
    cwd: repository,
    env: { ...process.env, ...environment },
    stdio: ['pipe', 'pipe', 'pipe'],
    // POSIX gets its own process group so the bounded kill reaches every descendant;
    // Windows closes the tree through `taskkill /T` instead.
    detached: process.platform !== 'win32'
  })
  const pending = new Map()
  const startupFrames = []
  const notifications = []
  let nextId = 0
  let stderr = ''
  let resolveReady
  let rejectReady
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  const startupTimeout = setTimeout(() => rejectReady(new Error(`Core ready timeout: ${stderr}`)), 60_000)
  // 'exit', not 'close', is the event that proves the pid is gone; the stdio streams can
  // outlive the process, so the close path waits on this and on a liveness probe.
  const exitEvent = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
  // A bounded wait for the child's disappearance. The pid is re-examined first because a
  // detached child can be gone before the loop delivers 'exit', and every timer created here
  // is cleared before it returns, so no stage leaves a stray timer behind.
  async function waitForExit(milliseconds) {
    if (child.exitCode !== null || child.signalCode !== null || !pidAlive(child.pid)) return true
    let timer
    try {
      return await Promise.race([
        exitEvent.then(() => true),
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), milliseconds) })
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  child.stdin.on('error', () => {})
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000) })
  child.on('error', rejectReady)
  child.once('exit', (code) => {
    clearTimeout(startupTimeout)
    const error = new Error(`Core exited before usable ready/RPC (code=${code}): ${stderr}`)
    rejectReady(error)
    for (const request of pending.values()) request.reject(error)
    pending.clear()
  })
  const lines = createInterface({ input: child.stdout })
  lines.on('line', (line) => {
    const message = JSON.parse(line)
    if (message.kind === 'core_startup') startupFrames.push(message)
    if (message.method) notifications.push(message)
    if (message.kind === 'core_startup' && message.status === 'ready') {
      clearTimeout(startupTimeout)
      resolveReady(message)
    }
    if (message.kind === 'core_startup' && ['failed', 'blocked'].includes(message.status)) {
      clearTimeout(startupTimeout)
      rejectReady(Object.assign(new Error(message.error?.message ?? 'Startup refused'), message.error, {
        phase: message.phase, startupStatus: message.status
      }))
    }
    if (message.id && pending.has(message.id)) {
      const request = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) request.reject(message.error)
      else request.resolve(message.result)
    }
  })
  async function request(method, params = {}) {
    await ready
    const id = String(++nextId)
    let timeout
    try {
      return await Promise.race([
        new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject })
          child.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
        }),
        new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error(`${method} timed out: ${JSON.stringify(params)}`)), 30_000) })
      ])
    } finally {
      clearTimeout(timeout)
      pending.delete(id)
    }
  }
  return {
    process: child,
    args,
    startupFrames,
    ready,
    request,
    notifications,
    async settled() {
      const deadline = Date.now() + 30_000
      while (Date.now() < deadline) {
        const states = await request('runtime.subsystems.get')
        if (states.every((entry) => entry.state !== 'initializing')) return states
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      throw new Error('Optional initialization did not settle')
    },
    // Staged and bounded: stdin end -> SIGTERM (5s) -> process-group SIGKILL (15s), never past
    // a 20s total. Every stage either observes the exit event (or a dead pid) or throws with
    // its own stage name and the pid: a close that quietly returned would let the caller read
    // Core's SQLite file or delete the fixture while Core still holds the handles.
    async close() {
      const pid = child.pid
      const totalBudget = 20_000
      const startedAt = Date.now()
      // Remaining budget, so the last stage is trimmed rather than overshooting the 20s cap.
      const remaining = () => Math.max(startedAt + totalBudget - Date.now(), 0)
      let stage = 'stdin-end'
      const timedOut = (detail = '') => Object.assign(
        new Error(`Core pid=${pid} did not exit in the ${stage} stage`
          + ` (waited ${Date.now() - startedAt}ms of ${totalBudget}ms, exitCode=${child.exitCode}, signal=${child.signalCode})`
          + `${detail}: ${stderr}`),
        { stage, pid, waitedMs: Date.now() - startedAt, exitCode: child.exitCode, signalCode: child.signalCode }
      )
      try {
        // 1. Closing stdin is Core's own shutdown; it gets five seconds to take it.
        if (!child.stdin.destroyed) child.stdin.end()
        if (await waitForExit(Math.min(remaining(), 5_000))) return
        // 2. SIGTERM, then five more seconds.
        stage = 'sigterm'
        child.kill('SIGTERM')
        if (await waitForExit(Math.min(remaining(), 5_000))) return
        // 3. The whole tree goes down. `killProcessTree` reports only what it could actually
        //    do; whether the pid then disappears is decided by the bounded wait below, so a
        //    signal that lands just before the exit event is not mistaken for a failed kill.
        stage = 'sigkill'
        // The kill gets exactly what is left of the 20s cap, never a padded minimum: an
        // exhausted budget is already a timeout, and passing `timeout: 0` would disable the
        // limit altogether instead of bounding it.
        const killBudget = remaining()
        if (killBudget <= 0) throw timedOut()
        killProcessTree(child, killBudget)
        if (await waitForExit(remaining())) return
        throw timedOut()
      } catch (error) {
        // A failure out of a stage never escapes as a plain rejection: it carries the stage
        // that ran out of budget, the pid, and (as `cause`) whatever the stage itself threw.
        if (error?.stage === stage && error?.pid === pid) throw error
        throw Object.assign(timedOut(` - ${error?.message ?? error}`), { cause: error })
      } finally {
        clearTimeout(startupTimeout)
        lines.close()
      }
    },
    // The fresh liveness verdict the tests gate on: `gone` is probed now, never cached.
    async exited(timeout = 5_000) {
      const gone = await waitForExit(timeout)
      return { pid: child.pid, gone, exitCode: child.exitCode, signalCode: child.signalCode }
    }
  }
}

// A resolved close() is a claim about a process, so this is the gate every storage read and
// fixture delete waits on: a timed-out stage fails with its pid and stage, and the liveness
// probe after it is a second, independent confirmation.
async function stopCoreOrFail(core, when) {
  try {
    await core.close()
  } catch (error) {
    assert.fail(`Core did not stop ${when}: stage=${error?.stage} pid=${error?.pid}`
      + ` waited=${error?.waitedMs}ms exitCode=${error?.exitCode} signal=${error?.signalCode} - ${error?.message}`)
  }
  const gone = await core.exited()
  assert.equal(gone.gone, true,
    `Core must have exited ${when}, before its files are touched: ${JSON.stringify(gone)}`)
  return gone
}

// `kill(pid, 0)` is the only portable liveness probe Node exposes: ESRCH is proof of absence,
// while EPERM means the pid exists and only the signal was refused.
function pidAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error?.code === 'ESRCH') return false
    if (error?.code === 'EPERM') return true
    throw error
  }
}

// Windows and POSIX report a failed tree kill differently, so both branches end in a positive
// statement about the kill itself. Liveness is deliberately NOT judged here: a signal that has
// been delivered is not a process that has been reaped, so the caller's bounded wait decides
// whether the pid actually went away (see `close()`), and only then fails.
function killProcessTree(child, budgetMs = 15_000) {
  const pid = child.pid
  if (!pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    // `stdout`/`stderr` used to be discarded, which hid the only reason taskkill ever gives;
    // its status code and its output are now both captured and both checked. The budget keeps
    // a wedged taskkill from blocking the event loop past the close() cap.
    const outcome = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: budgetMs,
      killSignal: 'SIGKILL'
    })
    // The spawn error carries the only distinction between "taskkill timed out" and "taskkill
    // said no", so it is always kept alongside whatever the process printed.
    const detail = [
      outcome.error ? `${outcome.error.code ?? 'spawn-error'}: ${outcome.error.message}` : '',
      `${outcome.stderr ?? ''}`.trim(),
      `${outcome.stdout ?? ''}`.trim()
    ].filter(Boolean).join(' | ')
    if (outcome.error || outcome.status !== 0) {
      throw Object.assign(
        new Error(`taskkill.exe /PID ${pid} /T /F failed (status=${outcome.status}, signal=${outcome.signal}): ${detail}`),
        { stage: 'taskkill', pid, status: outcome.status, stderr: detail }
      )
    }
    return
  }
  try {
    // The detached spawn put Core in its own process group, so the negative pid is the tree.
    process.kill(-pid, 'SIGKILL')
  } catch (error) {
    // ESRCH means the group is already gone; any other error means the tree survived.
    if (error?.code !== 'ESRCH') {
      throw Object.assign(
        new Error(`process.kill(-${pid}, 'SIGKILL') failed: ${error?.message ?? error}`),
        { stage: 'sigkill-group', pid, code: error?.code }
      )
    }
  }
}
