// Static contract tests for the LOOM Windows install-only acceptance harness.
//
// Two regressions are pinned here, both of them harness-only (no product code, no runner):
//
//   1. .github/workflows/loom-v2-win-acceptance-sim.yml is manual-only and requires explicit
//      package_commit and source_run_id inputs without stale defaults. Its historical push
//      path remains inert, but must still resolve package_commit from github.sha, discover
//      the "LOOM V2 Windows isolated E3" run for that head sha, wait for success and take only
//      that run's loom-personal-preview-windows-<sha> artifact if ever re-enabled.
//
//   2. scripts/acceptance/windows-real-install-acceptance.draft.ps1 must not turn the
//      install-only STOP race into a false FAIL: with no Runtime/model/credential/provider
//      configured, Core can fail the AgentRun on admission before the harness observes it.
//      That single, attributable case is N/A; an unattributable failure, a non-install-only
//      Run or a live Run still has to reach `cancelled`.
//
// These are text contracts, not executions of the workflow or of the PowerShell script:
// both run on a windows-2022 runner with a real Host, which no local test can substitute.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const workflow = readFileSync(
  fileURLToPath(new URL('../../.github/workflows/loom-v2-win-acceptance-sim.yml', import.meta.url)),
  'utf8'
)
const script = readFileSync(
  fileURLToPath(new URL('../acceptance/windows-real-install-acceptance.draft.ps1', import.meta.url)),
  'utf8'
)
const e3Workflow = readFileSync(
  fileURLToPath(new URL('../../.github/workflows/loom-v2-e3-windows.yml', import.meta.url)),
  'utf8'
)

// GitHub expressions treat '' as falsy, so `cond && '' || other` never yields an empty
// string: it falls through to `other`. Any env default that tries to blank an input this way
// silently substitutes the other operand on the branch that was supposed to be empty.
const EMPTY_STRING_FALLTHROUGH = /\{\{[^}]*&&\s*''\s*\|\|[^}]*\}\}/

function section(text, startMarker, endMarker) {
  const start = text.indexOf(startMarker)
  assert.notEqual(start, -1, `missing section: ${startMarker}`)
  const rest = text.slice(start)
  const end = rest.indexOf(endMarker, startMarker.length)
  return end === -1 ? rest : rest.slice(0, end)
}

const preflight = section(
  workflow,
  '- name: Preflight the source run artifact (fail fast)',
  '- name: Download the preview artifact zip with gh api'
)
const jobEnv = section(workflow, '    env:\n', '    steps:')

test('acceptance is manual-only with required candidate inputs and no defaults', () => {
  const dispatch = section(workflow, 'on:\n', '\npermissions:')
  assert.deepEqual(dispatch.match(/^ {2}[\w_]+:/gm), ['  workflow_dispatch:'])
  assert.deepEqual(dispatch.match(/^ {6}[\w_]+:/gm), ['      package_commit:', '      source_run_id:'])
  for (const input of ['package_commit', 'source_run_id']) {
    const block = section(dispatch, `      ${input}:\n`, '      source_run_id:')
    assert.match(block, /^ {8}type: string$/m)
    assert.match(block, /^ {8}required: true$/m)
    assert.doesNotMatch(block, /^ {8}required: (?!true$)/m)
  }
  assert.doesNotMatch(dispatch, /^\s*default\s*:/m, 'the operator must explicitly select both candidate inputs')
})

test('historical push acceptance pulls the pushed commit, never an input fallback', () => {
  // The job env splits the two events explicitly: push -> github.sha. LOOM_SOURCE_RUN_ID is
  // NOT blanked by an expression (see the next test); it maps straight to the operator input
  // and the preflight drops it on push.
  assert.match(
    jobEnv,
    /LOOM_PACKAGE_COMMIT: \$\{\{ github\.event_name == 'push' && github\.sha \|\| inputs\.package_commit \}\}/
  )
  assert.match(jobEnv, /^\s*LOOM_SOURCE_RUN_ID: \$\{\{ inputs\.source_run_id \}\}$/m)
  // No hard-coded preview or input fallback may select an unrelated candidate.
  assert.doesNotMatch(jobEnv, /LOOM_(?:PACKAGE_COMMIT|SOURCE_RUN_ID):\s*['"]?[0-9a-f]{10,}/)
  assert.doesNotMatch(workflow, /inputs\.package_commit \|\|/)
  assert.doesNotMatch(workflow, /inputs\.source_run_id \|\|/)
  assert.match(
    workflow,
    /name: loom-win-acceptance-install-only-\$\{\{ github\.event_name == 'push' && github\.sha \|\| inputs\.package_commit \}\}/
  )
})

test('no workflow expression blanks a value with a falsy empty-string fallthrough', () => {
  // Regression: LOOM_SOURCE_RUN_ID was `${{ github.event_name == 'push' && '' || inputs.source_run_id }}`,
  // which on a push evaluates to the workflow_dispatch default (46141704596) because '' is
  // falsy. The watch job then accepted an OLD preview as if it were the pushed commit.
  assert.doesNotMatch(workflow, EMPTY_STRING_FALLTHROUGH, 'an `&& \'\' ||` expression never yields an empty string')
  assert.doesNotMatch(workflow, /LOOM_SOURCE_RUN_ID:\s*\$\{\{[^}]*push/, 'the source run id must not be event-switched by an expression')
  // "Empty on push" is the preflight's decision, expressed in code, not in an expression.
  assert.match(preflight, /\$inputRunId = \$env:LOOM_SOURCE_RUN_ID/)
  assert.match(
    preflight,
    /if \(\$env:GITHUB_EVENT_NAME -eq 'push'\) \{[\s\S]*?\$runId = \$null\s*\n\s*\} else \{\s*\n\s*\$runId = \$inputRunId/
  )
  assert.match(preflight, /ignoring source_run_id '\$inputRunId' on a push event/)
  // The resolved id is republished, so no later step can read the raw operator input.
  assert.match(preflight, /Add-Content -LiteralPath \$env:GITHUB_ENV -Value "LOOM_SOURCE_RUN_ID=\$runId"/)
  assert.match(preflight, /Add-Content -LiteralPath \$env:GITHUB_OUTPUT -Value "source_run_id=\$runId"/)
  // The push path can never validate the operator input run id before discovery: the numeric
  // check sits after the discovery block, so a default run id cannot short-circuit it.
  assert.ok(
    preflight.indexOf('discovered successful E3 run') < preflight.indexOf("if ($runId -notmatch '^[1-9][0-9]*$')"),
    'the numeric run id check must come after the push discovery block'
  )
})

test('the source-run comment explains falsy fallthrough and assigns push handling to preflight', () => {
  const comment = section(jobEnv, '      # The operator-named run only.', '      LOOM_SOURCE_RUN_ID:')
  assert.match(comment, /`a && '' \|\| b` cannot\s*\r?\n\s*# yield an empty string/)
  assert.match(comment, /an empty string is falsy/)
  assert.match(comment, /GitHub expressions fall\s*\r?\n\s*# through to `b`/)
  assert.match(comment, /Ignoring this input on push is the preflight's job \(GITHUB_EVENT_NAME\), not an\s*\r?\n\s*# expression's job/)
  assert.match(preflight, /if \(\[string\]::IsNullOrEmpty\(\$runId\)\) \{\s*# push path:[^\r\n]*\r?\n\s*if \(\$env:GITHUB_EVENT_NAME -ne 'push'\) \{ throw 'source_run_id is required for a non-push dispatch' \}/)
})

test('the E3 wait is bounded, outlasts E3, and fits inside the job timeout', () => {
  const budgetSeconds = Number(jobEnv.match(/LOOM_E3_WAIT_TIMEOUT_SECONDS: '(\d+)'/)[1])
  const poll = Number(jobEnv.match(/LOOM_E3_POLL_SECONDS: '(\d+)'/)[1])
  const jobTimeoutMinutes = Number(workflow.match(/timeout-minutes: (\d+)\s*\n\s*env:/)[1])
  const preflightTimeoutMinutes = Number(preflight.match(/timeout-minutes: (\d+)/)[1])
  const acceptanceTimeoutMinutes = Number(
    section(workflow, '- name: Run the install-only acceptance', '- name: Stage the acceptance logs').match(/timeout-minutes: (\d+)/)[1]
  )
  // The E3 job this wait observes is an independent job with its own hard timeout; waiting
  // for less than that would abandon an E3 that is still legitimately running.
  const e3JobTimeoutSeconds = Number(e3Workflow.match(/timeout-minutes: (\d+)\s*\n\s*env:/)[1]) * 60

  assert.ok(budgetSeconds > 0 && poll > 0)

  // Unit-safe arithmetic: seconds against seconds. Adding a minutes-valued variable to a
  // seconds-valued budget is how B1 slipped through before - the old assertion compared
  // `budget + acceptanceTimeout` (4500 + 100) with `jobTimeout * 60` and "passed" while the
  // two step timeouts alone (80 + 100 min) already exceeded the 120 min job.
  assert.ok(
    budgetSeconds >= e3JobTimeoutSeconds,
    `wait budget ${budgetSeconds}s must cover the ${e3JobTimeoutSeconds}s E3 job timeout`
  )
  assert.ok(
    budgetSeconds + acceptanceTimeoutMinutes * 60 <= jobTimeoutMinutes * 60,
    `wait budget ${budgetSeconds}s + acceptance ${acceptanceTimeoutMinutes}min must fit the ${jobTimeoutMinutes}min job timeout`
  )
  assert.ok(
    preflightTimeoutMinutes * 60 > budgetSeconds,
    `preflight ${preflightTimeoutMinutes}min must exceed the ${budgetSeconds}s wait budget so the loop reaches its own deadline`
  )
  assert.ok(
    (preflightTimeoutMinutes + acceptanceTimeoutMinutes) * 60 <= jobTimeoutMinutes * 60,
    `preflight ${preflightTimeoutMinutes}min + acceptance ${acceptanceTimeoutMinutes}min must fit the ${jobTimeoutMinutes}min job timeout`
  )
  // The in-script default must not be a smaller, silently-shadowing copy of the workflow env.
  assert.match(preflight, new RegExp(`\\$waitBudget = ${budgetSeconds}\\b`))
  assert.match(preflight, /\$waitBudget = \[int\]\$env:LOOM_E3_WAIT_TIMEOUT_SECONDS/)

  // Every loop iteration is bounded by the deadline, and an exhausted budget throws.
  assert.match(preflight, /\$deadline = \(Get-Date\)\.AddSeconds\(\$waitBudget\)/)
  assert.match(preflight, /if \(\(Get-Date\) -ge \$deadline\) \{/)
  assert.match(preflight, /no successful LOOM V2 Windows isolated E3 run for head \{0\} within \{1\} s/)
  assert.match(preflight, /Start-Sleep -Seconds \$pollSeconds/)
})

test('the resolved artifact is the exact preview of the same run and the same commit', () => {
  assert.match(preflight, /\$expectedName = "loom-personal-preview-windows-\$commit"/)
  assert.match(preflight, /actions\/runs\/\$runId\/artifacts\?per_page=100&page=\$page/)
  assert.match(preflight, /if \(\[string\]\$run\.status -ne 'completed'\)/)
  assert.match(preflight, /if \(\[string\]\$run\.head_sha -ne \$commit\)/)
  assert.match(preflight, /if \(\$artifact\.expired -ne \$false\)/)
  assert.match(preflight, /if \(\[string\]\$artifact\.workflow_run\.id -ne \$runId\)/)
})

test('push acceptance discovers the isolated E3 run for this head sha and waits for success', () => {
  // Discovery is scoped by workflow file, head_sha and a non-PR event: this workflow's own
  // push run lives under another file/name, so the wait cannot observe itself.
  assert.match(preflight, /LOOM_E3_WORKFLOW_FILE/)
  assert.match(preflight, /LOOM_E3_WORKFLOW_NAME/)
  assert.match(preflight, /actions\/workflows\/\$workflowFile\/runs/)
  assert.match(preflight, /head_sha=\$commit&event=workflow_dispatch/)
  assert.match(preflight, /\[string\]\$_.name -eq \$workflowName/)
  assert.match(preflight, /\[string\]\$_.head_sha -eq \$commit/)
  assert.doesNotMatch(preflight, /event=pull_request/)

  // Newest run first, and the selection is driven by ONE fence: the first candidate that is
  // not skipped decides the outcome. There is exactly one loop and no `continue`.
  assert.match(preflight, /Sort-Object \{ \[int64\]\$_\.id \} -Descending/)
  assert.equal(preflight.match(/foreach \(\$candidate in \$candidates\)/g)?.length, 1)

  // The E3 name the wait filters on is the real E3 workflow name and file.
  assert.match(e3Workflow, /^name: LOOM V2 Windows isolated E3$/m)
  assert.match(e3Workflow, /^\s*workflow_dispatch:\s*$/m)
  assert.match(jobEnv, /LOOM_E3_WORKFLOW_NAME: 'LOOM V2 Windows isolated E3'/)
  assert.match(jobEnv, /LOOM_E3_WORKFLOW_FILE: 'loom-v2-e3-windows\.yml'/)
})

// B2: the fence. The old code logged a completed non-success E3 as "not usable" and kept
// scanning, so once a newer E3 for the same commit had FAILED the loop fell through to an
// older run of that commit and reused its success - a preview that predates the failing
// verification. The contract now is that the NEWEST E3 for the commit is the only authority:
//   * newest completed + success  -> use it
//   * newest unfinished           -> wait; never take an older success meanwhile
//   * newest completed non-success-> fail fast, even if an older run of the commit succeeded
// A stale failure is still bypassed by a run that is newer than it, because the newest-first
// scan reaches the newer run first; a success only has to be newest among that commit's runs.
//
// The model below executes the decision table the PowerShell loop implements. It is a model,
// not the script, so the literal text assertions in the next test pin the script side too.
function selectE3Run(candidates, { deadlineReached = false } = {}) {
  const unfinished = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested'])
  const sorted = [...candidates].sort((a, b) => b.id - a.id)
  let picked = null
  let pending = false
  let fence = null
  for (const candidate of sorted) {
    if (unfinished.has(candidate.status)) { pending = true; fence = candidate; break }
    if (candidate.status !== 'completed') throw new Error(`unknown status ${candidate.status}`)
    if (candidate.conclusion === 'success') { picked = candidate; break }
    fence = candidate
    break
  }
  if (picked) return { picked, pending, fence, failedFast: undefined }
  if (fence && !pending) return { picked: null, failedFast: true, pending, fence }
  if (deadlineReached) return { picked: null, timedOut: true, pending, fence }
  return { picked: null, pending, fence }
}

const completedRun = (id, conclusion) => ({ id, status: 'completed', conclusion })
const runningRun = (id, status = 'in_progress') => ({ id, status, conclusion: null })

test('B2 fence: a newer completed failure blocks reuse of an older success', () => {
  // The exact regression: run 3 succeeded, run 4 then failed; 4 fences 3.
  const olderSuccess = completedRun(3, 'success')
  const newerFailure = completedRun(4, 'failure')
  const decided = selectE3Run([olderSuccess, newerFailure])
  assert.equal(decided.picked, null, 'an older success must not be reused behind a newer failure')
  assert.equal(decided.failedFast, true, 'a completed non-success is a terminal, fail-fast fence')
  assert.equal(decided.fence.id, 4)

  // Every completed non-success conclusion fences, not just `failure`.
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'startup_failure', 'action_required', 'neutral']) {
    const result = selectE3Run([olderSuccess, completedRun(9, conclusion)])
    assert.equal(result.picked, null, `conclusion ${conclusion} must not fall back to the older success`)
    assert.equal(result.failedFast, true, `conclusion ${conclusion} must fail fast`)
  }
})

test('B2 fence: a newer unfinished run waits instead of reusing an older success', () => {
  const olderSuccess = completedRun(3, 'success')
  for (const status of ['queued', 'in_progress', 'waiting', 'pending', 'requested']) {
    const decided = selectE3Run([olderSuccess, runningRun(5, status)])
    assert.equal(decided.picked, null, `status ${status} must fence the older success`)
    assert.equal(decided.pending, true)
    assert.equal(decided.failedFast, undefined)
    // Still waiting while the budget lasts; a timeout diagnostic only once it is spent.
    assert.equal(selectE3Run([olderSuccess, runningRun(5, status)], { deadlineReached: true }).timedOut, true)
  }

  // A failure is superseded by a run that is newer than it and still unfinished: that newer
  // run is the one that will decide, so the wait continues instead of failing on the stale run.
  const superseded = selectE3Run([completedRun(4, 'failure'), runningRun(6)])
  assert.equal(superseded.failedFast, undefined)
  assert.equal(superseded.pending, true)
  assert.equal(superseded.fence.id, 6)
})

test('B2 fence: the newest run decides and a newest success is still used', () => {
  // A newest success wins over anything older, including an older failure.
  assert.equal(selectE3Run([completedRun(2, 'failure'), completedRun(7, 'success'), completedRun(5, 'failure')]).picked?.id, 7)
  // A query that only carries successful runs keeps working.
  assert.equal(selectE3Run([completedRun(8, 'success'), completedRun(6, 'success')]).picked?.id, 8)
  // An unknown status is a hard error, not a silent skip that would un-fence an older success.
  assert.throws(
    () => selectE3Run([completedRun(3, 'success'), { id: 6, status: 'mystery', conclusion: '' }]),
    /unknown status/
  )
})

test('B2 fence is implemented in the preflight, not only in the model above', () => {
  const loop = section(preflight, 'foreach ($candidate in $candidates)', 'if ($picked) { break }')
  // A completed non-success sets the fence and BREAKs: it must not keep scanning older runs.
  assert.match(loop, /\$fence = \$candidate\s*\n\s*break/)
  assert.doesNotMatch(loop, /not usable/, 'the old "record and keep scanning" line is the bug')
  assert.doesNotMatch(loop, /\scontinue\s/, 'the loop must never continue past a completed non-success')
  // The fail-fast branch is keyed on "fenced and not pending" and precedes the deadline check,
  // so a completed failure throws instead of sleeping to the deadline.
  assert.match(preflight, /if \(\$fence -and -not \$pending\) \{/)
  assert.match(preflight, /the newest LOOM V2 Windows isolated E3 run \{0\} for head \{1\} completed \{2\}/)
  assert.match(preflight, /no older E3 run of the same commit may be reused/)
  assert.ok(
    preflight.indexOf('if ($fence -and -not $pending) {') < preflight.indexOf('if ((Get-Date) -ge $deadline) {'),
    'the failure fence must fail fast, before the deadline/sleep path can be taken'
  )
  // The deadline message still distinguishes the two wait outcomes.
  assert.match(preflight, /\$why = if \(\$pending\) \{ 'newest E3 still unfinished' \}/)
  // The old success is only reachable through the newest-first scan, never through a fallback.
  assert.doesNotMatch(preflight, /A preview artifact from another commit is never used, and an older E3 success is never used\s*'\s*\+\s*'while a newer E3 for the same commit is unfinished\./)
})

test('the resolved source run id is republished for evidence and summary', () => {
  // The push path records which E3 run it used, so the summary/evidence can name it instead of
  // the raw workflow_dispatch input.
  assert.match(preflight, /e3_run_id=\$runId/)
  assert.match(preflight, /source_run_id=\$runId/)
})

test('install-only STOP treats an attributable admission failure as N/A, not FAIL', () => {
  const stop = section(script, 'function Invoke-StopCheckInstallOnly', 'function Clear-SecretFromFile')
  // The message must still be accepted and must still create a Run before anything is decided.
  assert.match(script, /function Send-ThreadMessage/)
  assert.match(stop, /\$messageId = Send-ThreadMessage \$ThreadId \$AgentId/)
  assert.match(stop, /Add-Result 'STOP' 'FAIL' \("thread\.messages\.send created no AgentRun/)
  // The N/A branch is gated on install-only + `failed` + an allow-listed reason from the Run.
  assert.match(stop, /if \(\$status -eq 'failed' -and \$script:InstallOnly\) \{/)
  assert.match(stop, /\$reasonCodes = @\(Get-InstallOnlyRunReasonCodes \$run\)/)
  assert.match(stop, /if \(\$reasonCodes\.Count -gt 0\) \{[\s\S]*?Add-Result 'STOP' 'N\/A'/)
  // Evidence carries messageId / runId / status / reason.
  assert.match(stop, /messageId = \$messageId/)
  assert.match(stop, /agentRunId = \$runId/)
  assert.match(stop, /reasonCodes = @\(\$reasonCodes\)/)
  assert.match(stop, /reason = \$narrative/)
  // An unattributable failure stays a FAIL and says why.
  assert.match(stop, /its reason is not a recognizable no-Runtime\/no-model\/no-credential\/no-provider admission code/)
  // The live path is unchanged: cancel must reach `cancelled`.
  assert.match(stop, /Add-Result 'STOP' 'PASS' \("model-free queued\/nonterminal cancel control path/)
  assert.match(stop, /Add-Result 'STOP' 'FAIL' \("agentRuns\.cancel left the AgentRun \{0\} \{1\}, not cancelled"/)
})

test('the install-only N/A reason list is an explicit allow-list read from the Run fields', () => {
  const list = section(
    script,
    '$script:InstallOnlyUnavailableReasonCodes = @(',
    'function Get-InstallOnlyRunReasonCodes'
  )
  for (const code of [
    'runtime_not_configured',
    'runtime_model_unavailable',
    'adapter_installation_missing',
    'runtime_authentication_required',
    'agent_unavailable'
  ]) {
    assert.ok(list.includes(`'${code}'`), `allow-list must carry ${code}`)
  }
  // The allow-list is matched against structured codes only, never against free text.
  assert.doesNotMatch(list, /\*/)
  const reading = section(script, 'function Get-InstallOnlyRunReasonCodes', 'function Get-InstallOnlyStopNarrative')
  for (const field of ['terminalReasonCode', 'lastErrorCode', 'waitReason', 'reasonCode']) {
    assert.ok(reading.includes(`'${field}'`), `reason reading must include ${field}`)
  }
  for (const field of ['code', 'detail', 'summary']) {
    assert.ok(reading.includes(`'${field}'`), `failure reading must include ${field}`)
  }
  assert.match(reading, /\$script:InstallOnlyUnavailableReasonCodes -contains \$trimmed/)
  // A bare `failed` with no recognized code must not match.
  assert.doesNotMatch(reading, /\$status -eq 'failed'.*-and.*\$codes\.Count -eq 0/)
})

test('the real-machine STOP path is untouched by the install-only relaxation', () => {
  const real = section(script, 'function Invoke-StopCheck(', '# -InstallOnly steps')
  assert.doesNotMatch(real, /'N\/A'/)
  assert.match(real, /if \(\$status -ne 'cancelled'\) \{ throw "agentRuns\.cancel left the Run \$status\." \}/)
  // The install-only decision lives only in the install-only function: one definition and one call.
  const occurrences = script.split('Get-InstallOnlyRunReasonCodes').length - 1
  assert.equal(occurrences, 2, 'the reason reader is defined once and used once')
})

// --------------------------------------------------------------------------------------
// runtime.installations.list discovery settle
//
// The RUNTIME_SELECTION_PI_DSH failure: installation.json correctly recorded
// pi+deepseek-harness, but the isolated instance was started, logged into and read straight
// away, so runtime.installations.list still answered with the pi-only prefix of Core's
// asynchronous discovery round (crates/rovai-core/src/application.rs:3954-4222, published
// after the ready frame). The default instance is measured minutes later and usually hides
// the same race.
//
// The fix is a bounded, expectation-driven wait in the harness only: the read polls until
// the group's OWN expected adapterKind set appears and is re-read unchanged. It must not
// become "wait for a non-empty list", "wait for a stable prefix" or an unbounded loop, and a
// spent budget must still be a FAIL carrying the last observation.
// --------------------------------------------------------------------------------------

const settle = section(script, 'function Get-InstallationList(', 'function Assert-RuntimeSelectionObserved(')

// A model of the loop in Get-InstallationList, so the decision table can be executed rather
// than only pattern-matched. `reads` is the sequence of answers the fake Core gives; the
// model returns the settled observation (or the last observation plus a request failure).
function settleInstallationList(reads, { attempts = 15, expected = null, allowEmpty = false } = {}) {
  const settleReads = 2
  if (attempts < 1) attempts = 1
  const waitForExpected = !allowEmpty && expected !== null
  if (allowEmpty && attempts > 3) attempts = 3
  const same = (a, b) => {
    const as = new Set(a)
    const bs = new Set(b)
    return a.length === as.size && b.length === bs.size && as.size === bs.size && [...as].every((kind) => bs.has(kind))
  }
  let kinds = []
  let previous = null
  let failure = null
  let matchedReads = 0
  let issued = 0
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const answer = reads[Math.min(attempt - 1, reads.length - 1)]
    if (answer instanceof Error) {
      failure = answer.message
      kinds = []
      matchedReads = 0
      previous = null
    } else {
      kinds = [...answer]
      failure = null
      issued++
    }
    if (!failure) {
      if (waitForExpected) {
        if (same(expected, kinds)) {
          matchedReads++
          if (matchedReads >= settleReads) return { kinds, attemptsUsed: attempt, settled: true }
        } else {
          matchedReads = 0
        }
      } else if (allowEmpty) {
        if (kinds.length > 0 || previous !== null) return { kinds, attemptsUsed: attempt, settled: true }
      } else if (kinds.length > 0 && previous !== null && same(previous, kinds)) {
        return { kinds, attemptsUsed: attempt, settled: true }
      }
      previous = kinds
    }
  }
  if (failure) return { kinds, attemptsUsed: attempts, failure }
  return { kinds, attemptsUsed: attempts, timedOut: true }
}

const PI_DSH = ['pi', 'deepseek-harness']
const DEFAULT_FOUR = ['codex-cli', 'pi', 'deepseek-harness', 'claude-code-cli']

test('the settle waits for the pi-only discovery prefix to complete instead of failing', () => {
  // The exact failure shape: first read answers pi, the deepseek-harness worker publishes
  // on a later round. The wait absorbs the prefix and settles on the full selection.
  const settled = settleInstallationList([['pi'], ['pi'], PI_DSH, PI_DSH], { expected: PI_DSH })
  assert.equal(settled.settled, true)
  assert.deepEqual([...settled.kinds].sort(), [...PI_DSH].sort())
  // Two consecutive matching reads are required, so it never settles on a single sighting:
  // a hit followed by a regression restarts the confirmation, and a selection that never
  // holds twice in a row spends the whole budget without settling.
  assert.equal(settled.attemptsUsed, 4)
  const regressing = settleInstallationList([PI_DSH, ['pi'], PI_DSH, ['pi']], { expected: PI_DSH })
  assert.equal(regressing.settled, undefined)
  assert.equal(regressing.timedOut, true)
  assert.deepEqual([...regressing.kinds], ['pi'])
})

test('the settle never turns a wrong selection into a pass: it is exact, not minimal', () => {
  // An extra runtime is not the expected set, no matter how stable it is.
  const extra = settleInstallationList([['pi'], [...PI_DSH, 'codex-cli']], { expected: PI_DSH })
  assert.equal(extra.settled, undefined)
  assert.equal(extra.timedOut, true)
  // A subset (the bug's own shape) is not the expected set either - waiting is all it does.
  assert.equal(settleInstallationList([['pi']], { expected: PI_DSH }).settled, undefined)
  // The last observation is returned for the judge, never a synthetic expected set.
  assert.deepEqual([...extra.kinds], [...PI_DSH, 'codex-cli'])
})

test('the settle is bounded and a spent budget leaves the FAIL judge with the last answer', () => {
  // The loop is a fixed `for` over the attempt budget, never `while ($true)`.
  assert.match(settle, /for \(\$attempt = 1; \$attempt -le \$Attempts; \$attempt\+\+\)/)
  assert.doesNotMatch(settle, /while\s*\(\s*\$true\s*\)/)
  assert.doesNotMatch(settle, /while\s*\(\s*-not\s*\$settled/)
  // The poll interval is a fixed script-scope constant used by the bounded loop.
  assert.match(script, /^\$script:InstallationListPollSeconds = [1-9][0-9]*$/m)
  assert.match(script, /^\$script:InstallationListSettleReads = [2-9][0-9]*$/m)
  assert.match(settle, /Start-Sleep -Seconds \$script:InstallationListPollSeconds/)
  // With every read answering the pi-only prefix the loop spends its budget and returns
  // that observation; the caller's exact-set judge is what reports the FAIL.
  const spent = settleInstallationList([['pi']], { expected: PI_DSH })
  assert.equal(spent.timedOut, true)
  assert.deepEqual([...spent.kinds], ['pi'])
  assert.equal(spent.attemptsUsed, 15)
})

test('the settle does not swallow a failing request', () => {
  // A read that throws is retried inside the budget, but a budget spent on failures is a
  // request failure the caller reports, not an empty list it could mistake for "settled".
  const failing = settleInstallationList([new Error('core is restarting')], { expected: PI_DSH })
  assert.equal(failing.failure, 'core is restarting')
  assert.equal(failing.timedOut, undefined)
  assert.match(settle, /throw "runtime\.installations\.list for \$ResultId failed after \$reads read\(s\): \$failure"/)
  // A transient failure followed by the full selection still settles (the retry is real).
  const recovered = settleInstallationList([new Error('busy'), PI_DSH, PI_DSH], { expected: PI_DSH })
  assert.equal(recovered.settled, true)
})

test('the settle is driven by the expected set passed by each row, not by emptiness', () => {
  // The wait condition is Test-SameKindSet against ExpectedKinds; `Count -gt 0` is NOT the
  // settle criterion for a row with an expectation.
  assert.match(settle, /if \(Test-SameKindSet \$expected \$kinds\) \{/)
  assert.match(settle, /\$matchedReads\+\+/)
  assert.match(settle, /if \(\$matchedReads -ge \$script:InstallationListSettleReads\) \{/)
  // A read that does not match the expectation resets the settle counter, so a prefix that
  // reappears after a hit restarts the two-read confirmation instead of completing it.
  assert.match(settle, /\} else \{\n\s+\$matchedReads = 0\n\s+\}/)
  // -AllowEmpty keeps its own, deliberately different contract (missing-Claude group).
  assert.match(settle, /if \(\$AllowEmpty -and \$Attempts -gt 3\) \{ \$Attempts = 3 \}/)
  assert.match(settle, /elseif \(\$AllowEmpty\) \{/)
  // An -AllowEmpty group never waits for the expected set (an entry that must not appear is
  // not an entry to wait on).
  assert.match(settle, /\$waitForExpected = -not \$AllowEmpty -and \$null -ne \$ExpectedKinds/)
})

test('all three exact-set runtime-selection groups pass their own expectation to the settle', () => {
  // Default instance (RUNTIME_SELECTION): the all-four default.
  assert.match(
    script,
    /Get-InstallationList 'RUNTIME_SELECTION' 15 \$defaultExpected\)/
  )
  // Isolated instances (PI_DSH / CLAUDE): the group's own -ExpectedKinds.
  assert.match(
    script,
    /Get-InstallationList \$ResultId 15 \$ExpectedKinds\)/
  )
  // The missing-Claude group keeps the -AllowEmpty contract unchanged.
  assert.match(script, /Get-InstallationList \$ResultId 15 -AllowEmpty\)/)
  // Exactly the three reads belong to the settle: two exact-set rows plus the missing-Claude
  // row. The helper's own definition and comments are not call sites, so the count is pinned
  // to the calls only.
  const callSites = [...script.matchAll(/\(Get-InstallationList [^)]*\)/g)].map((match) => match[0])
  assert.equal(callSites.length, 3, `unexpected Get-InstallationList call sites: ${callSites.join(' | ')}`)
  // The judged criterion is still exact set equality in one shared judge.
  assert.match(script, /function Assert-RuntimeSelectionObserved/)
  assert.match(script, /if \(Test-SameKindSet \$ExpectedKinds \$ObservedKinds\) \{/)
})

test('the settle is documented as a discovery race, not as a relaxed criterion', () => {
  assert.match(script, /asynchronous discovery round/)
  assert.match(script, /answers a PREFIX\s*\n# of the selected Runtimes/)
  assert.match(script, /it cannot turn a genuinely wrong selection into\s*\n# a pass/)
  assert.match(script, /never an unbounded loop/)
  // The failure this fix answers to is named, so the next reader does not "simplify" it away.
  assert.match(script, /RUNTIME_SELECTION_PI_DSH failure/)
  assert.match(script, /recorded pi\+deepseek-harness while the first read answered `pi` only/)
})
