#requires -Version 5.1
<#
    DRAFT / NOT EXECUTED. Windows real-install acceptance for the LOOM personal package.
    Written for stock Windows PowerShell 5.1 only: Expand-Archive, Invoke-RestMethod,
    Invoke-WebRequest, Start-Process, Wait-Process, taskkill.exe and .NET Framework
    assemblies that ship with Windows. No third-party module, no network call except
    the loopback Host under test.

    Reference material read while writing this draft (read-only):
      scripts/manage-loom-personal.ps1
        :2-9       param block, Port default 64852 (this draft uses 18990)
        :273-295   Run-Loom: environment, "LOOM: http://127.0.0.1:<port>/",
                   `& rovai-server.exe --data-dir <data> --listen 127.0.0.1:<port>`
        :299-339   Install: absolute short paths, package/data/install separation
        :324       installation.json holds current commit, dataDirectory and port
        :361-371   stable Manage-Loom.ps1 / Start-Loom.cmd entry points
        :395-415   Start: reads state, re-verifies and runs the installed version
      scripts/lib/personal-install.test.mjs
        :458       start through Start-Loom.cmd (cmd.exe /d /c)
        :475-484   readiness = GET / returns 200 <html and the listener is the installed build
        :486-499   administrator token file <data>\server-token, POST /api/v1/login
                   {protocolVersion: 5, administratorToken}, POST /api/v1/request
                   {operation, params} with Bearer session token
        :299,350   stop the exact test-owned tree with taskkill.exe /T /F
      scripts/lib/create-configured-camp.mjs
        :51-70     ComposerDocument v2 explicit member addressing
      scripts/lib/minimax-live-qualification.mjs
        :94        threads.create {commandId,name,workspace,memberAgentIds,defaultLeadAgentId,collaborationMode}
        :104-105   thread.messages.send {commandId,threadId,content,sourceAttachments,quotes,
                   replyToThreadMessageId,deliveryMode,steerTargets,execution} ->
                   commandResult.status 'accepted', payload.threadMessageId
      scripts/lib/host-web.test.mjs
        :318-364   /api/v1/uploads multipart: intent {commandId,threadId,expectedRevision,
                   displayName,byteSize,sha256} + file part; response .draft is the
                   LocalAttachmentSourceRef usable as sourceAttachments[]
      scripts/smoke-skills.mjs
        :528-552   runtime.installations.list -> snapshot.models; members.runtime.set with
                   model {mode:'explicit',modelId,options}; members.get readback
      scripts/smoke-stop-continue.mjs:92-95
                   agentRuns.cancel {commandId, command:{threadId,agentRunId,expectedVersion}}
      scripts/probe-steer-version.mjs:100-104
                   the cancel version comes from camps.open agentRuns[].version
      scripts/lib/loom-v2-official-host-electron-review.test.mjs:286,439-440,468
                   loom.artifact.preview {missionId,artifactId} reads archived bytes;
                   host.web.stop / core.shutdown are the planned-stop evidence
      crates/rovai-core/src/read_model.rs:375-423
                   AgentRunView: id,status,version,inputMessageIds,runtimeModel
      crates/rovai-core/src/read_model.rs:305-318 + read_model/message_model.rs:11-15
                   ThreadMessageView.authorType/body/runtimeModel.modelId
      crates/rovai-core/src/local_attachment_source.rs:34-47
                   LocalAttachmentSourceRef (deny_unknown_fields); extractedText is the
                   admitted "browser-extracted Office document text" input channel
      crates/rovai-core/src/loom/pptx_preview.rs:44-61
                   office_command() asks bundled_office_command() FIRST and PATH second. The
                   Windows package ships runtime/office (LibreOffice + poppler), so the
                   preview never depends on a system soffice/pdftoppm install
      crates/rovai-core/src/loom/pptx_preview.rs:21-25,286-287
                   LoomArtifactPptxPreview {status, missingDependency, error, slides}; status
                   is "ready" only with one slide entry per presentation slide
      crates/rovai-core/src/loom.rs:1216-1219
                   LoomArtifactPreviewInput {missionId, artifactId}
      crates/rovai-core/src/loom.rs:1236-1245,3689-3696
                   LoomArtifactPreviewResult.pptxPreview; a .pptx preview reads the archived
                   bytes of a REGISTERED artifact and renders them on demand
      crates/rovai-web/src/operations.rs:39-43
                   registration, claims, task release and stage review stay OFF the network
                   capability: they belong to the agent side that owns the workspace
      crates/rovai-core/src/pi/managed-workflow-tool.ts:33-54
                   the agent side is rovai_loom -> the rovai CLI: loom.status, loom.plan,
                   loom.release, loom.claim, loom.evidence, loom.submit
      scripts/accept-loom-live-lead.mjs:1037-1052
                   missions.create {title,description,projectPath:'',
                   projectBindingKind:'quick_chat',memberAgentIds,defaultLeadAgentId,tags}
                   answers payload.missionId/payload.threadId
      scripts/accept-loom-live-lead.mjs:1055-1062
                   missions.start answers applied|accepted, never a claim that it already ran
      scripts/accept-live-device-workspace.mjs:152
                   the quick_chat local workspace is <data>\quick-chat
      scripts/lib/loom-pi-purge-production-ui.test.mjs:460-467
                   the goal template a real Pi run receives: rovai_loom status -> plan
                   (exactly one task) -> release -> claim -> evidence -> submit, then stop
      crates/rovai-web/src/operations.rs:58,270,342,376,386,392,419,615
                   Web boundary admits camps.open, runtime.installations.list,
                   thread.messages.send, agentRuns.cancel, threads.create,
                   members.runtime.set, loom.artifacts.list, loom.artifact.preview.
                   `runtime.status.get` (:291-292,:792) and `runtime.product.check`
                   (:450-451,:755) are the two read-backs group 3 judges the Claude
                   admission with; both are ordinary admitted Operations.
      crates/rovai-core/src/application.rs:4969-5035
                   runtime.status.get payload: hostPlatform, runtimePlatformAdmission[],
                   runtimeAvailability[], runtimeCatalog, searchEnvironment. The admission
                   row for a Runtime is keyed by (runtimeKind, platform).
      crates/rovai-core/src/application.rs:13460-13479
                   runtime.product.check {runtimeKind} answers
                   {scheduled, completed, ready, outcome, status, runtimeKind} and never
                   schedules anything the caller has to clean up.
      crates/rovai-core/src/runtime_platform_admission.rs:62-77,218-231
                   LOOM_CLAUDE_RUNTIME_ENABLED is the ONLY Claude opt-in and only the
                   literal '1' counts; without it the admission status is `disabled` with
                   blocker code `runtime_disabled_by_policy`. qualified|preview are the
                   only statuses that allow Runtime use.
      crates/rovai-core/src/agent_runtime_adapter.rs:745-800
                   platform_admission() answers `disabled` for claude-code-cli BEFORE any
                   platform evidence or debug-Windows qualification override can admit it,
                   so a Claude-only install that lists the Runtime but denies it here is a
                   real policy regression, not a probe timing artefact.
      scripts/manage-loom-personal.ps1 Set-ClaudeRuntimeEnvironment (工兵4)
                   the INSTALLER derives LOOM_CLAUDE_RUNTIME_ENABLED from the same
                   normalized selection it exports as LOOM_ENABLED_RUNTIMES: it sets '1'
                   exactly when claude-code-cli is selected and removes it otherwise, so a
                   polluted parent shell can never decide the outcome. The harness must
                   never write the variable; it strips inherited copies before each child.

    Two modes, one script, and the default is the real machine:
      * real machine (no switch): every hard rule below applies unchanged - the credential
        is read from $env:OCT_API_KEY, the oct-chat Pi catalog is written, the member model
        is frozen explicitly and every model-driven step is PASS/FAIL;
      * -InstallOnly (CI): EXTRACT, INSTALL, START, LOGIN, member, RUNTIME_SELECTION,
        RUNTIME_SELECTION_PI_DSH, RUNTIME_SELECTION_CLAUDE, RUNTIME_SELECTION_CLAUDE_MISSING,
        CAMP, PPTX_UPLOAD and STOP only.
        No credential is read,
        required or set, no scripted/loopback provider is started, no models.json/
        settings.json and no member model are written, the model rows are reported N/A, and
        STOP proves the real Web/API cancel control path on a model-free queued/nonterminal
        AgentRun.

    Runtime selection acceptance (both modes, always executed):
      * Every row that judges runtime.installations.list waits for its OWN expected set
        first, inside a bounded budget, and only then judges it (Get-InstallationList): Core
        publishes installations from an asynchronous discovery round, so the first read after
        start legitimately answers a PREFIX of the selection (`pi` alone is the common case,
        because pi ships inside the package and its entry verification finishes first). A
        row PASSES only when the observed adapterKind set equals its expected set on two
        consecutive reads; a budget that runs out is a FAIL that reports the last observation
        (missing/unexpected sides spelled out). The wait never accepts an empty, partial or
        merely "stable" set, and it never becomes an unbounded loop.
      * RUNTIME_SELECTION is measured on the default install this run already started. The
        installer writes no -Runtimes value there, so it records the all-four default; the
        row then requires runtime.installations.list to report exactly codex-cli, pi,
        deepseek-harness and claude-code-cli, compared as a set so the order is irrelevant.
        That instance is installed and started while the fake codex/claude stubs are on
        PATH, because the runner ships neither CLI.
      * RUNTIME_SELECTION_PI_DSH is a second, fully isolated install made with
        `-Runtimes pi,dsh` (the installer's own alias for pi + deepseek-harness) under
        <workRoot>\sel, on its own port (default -RuntimeSelectionPort 18991) with its own
        installation and data directories. It starts that instance through its own
        Start-Loom.cmd, logs in with its own server-token and requires
        runtime.installations.list to report exactly pi and deepseek-harness. It needs no
        credential, no model and no member, and it is torn down through the same exact-tree
        stop as the primary instance before the primary instance is stopped, so the two
        listeners never overlap. A missing runtime, an extra runtime, a failed install or a
        failed start is a FAIL, never a SKIP. This group is the one the settle wait exists
        for: it starts, logs in and reads immediately, so the pi-only first discovery round
        is what it would otherwise report as a wrong selection.
      * RUNTIME_SELECTION_CLAUDE is a THIRD, equally isolated install made with
        `-Runtimes claude` (the installer's alias for claude-code-cli) under
        <workRoot>\selclaude, on its own port (default -ClaudeRuntimePort 18992) with its
        own installation, data and log directories. It requires
        runtime.installations.list to report exactly claude-code-cli AND requires the
        Claude admission to be released, judged from real read-back evidence, never from
        this script's own assumptions:
          - runtime.status.get reports a runtimePlatformAdmission row whose runtimeKind is
            claude-code-cli, whose platform is the host platform the same answer reports,
            and whose status allows Runtime use (`qualified`/`preview`); the
            `disabled` + `runtime_disabled_by_policy` answer that the un-opted-in product
            policy returns is a FAIL here. Per the 06:00 decision this admission row is
            the ONLY Claude gate: a probe that is not ready and a model that is not
            installed are NOT required;
          - runtime.product.check {runtimeKind:'claude-code-cli'} is still called and its
            answer is recorded, but it is ADVISORY only (row
            RUNTIME_SELECTION_CLAUDE_PRODUCT_CHECK, never a FAIL): the stub CLI answers
            `--version` and nothing else, so the product's own probe cannot be expected to
            reach ready on the fake CLI.
        Both reads are read-only observations of the instance: this harness never starts a
        Claude probe itself, never writes probe state and never sets the policy switch.
      * RUNTIME_SELECTION_CLAUDE_MISSING is a FOURTH isolated install, made with
        `-Runtimes claude` under <workRoot>\selmissing on its own port (default
        -ClaudeMissingPort 18993) while NO claude CLI is reachable: the fake-CLI stub
        directory is not on that instance's PATH and every PATH directory that holds a
        real claude/codex executable is dropped for it. The row requires only that the
        instance installs, starts, logs in and that runtime.installations.list SUCCEEDS as
        a request; the list is expected to be empty (or to be missing claude-code-cli).
        Per the 06:00 decision that product gap (an empty list with no "unavailable"/
        "not installed" expression, where the UI should tell the user to install Claude
        Code) is a PASS whose detail records the follow-up, NOT a FAIL: only a request
        that ERRORS is a FAIL. runtime.status.get is read as extra evidence and its
        runtimeAvailability row for claude-code-cli is quoted in the detail, because that
        row is where the product can express "missing".

    Fake CLI stubs (Windows runner only, never inside the repository):
      * codex and claude are not installed on the acceptance runner, so the default
        install and the Claude-only install would both come up short. The harness therefore
        writes two minimal stubs, <workRoot>\fakecli\codex.cmd and ...\claude.cmd, that
        answer `--version` with a product-acceptable version line and exit 0; they are
        never a product, never installed and never copied anywhere outside the short work
        root. Each stub's path and SHA-256 is recorded in the evidence, the stubs are
        removed in the harness's finally block, and nothing is ever written to a fixed path
        outside <workRoot>.
      * The stub directory is prepended to this process PATH only for the install, the
        start and the measure of the instances that NEED it (the default all-four instance
        and the Claude-only instance); the previous PATH is restored in a finally block, so
        the pi,dsh group, the missing-Claude group and every later acceptance step run with
        the untouched PATH.
      * ROVAI_CODEX_BIN / ROVAI_CLAUDE_CODE_BIN (the product's per-Runtime executable
        overrides, honoured ahead of PATH) are stripped from the process environment for the
        same reason LOOM_CLAUDE_RUNTIME_ENABLED is: only what the harness decides may decide
        which executable a group sees.
      * LOOM_CLAUDE_RUNTIME_ENABLED is decided by the INSTALLER: selecting claude-code-cli
        at install time makes Start-Loom.cmd export it as 1, and a selection without Claude
        removes it (scripts/manage-loom-personal.ps1 Set-ClaudeRuntimeEnvironment). The
        harness therefore never writes that variable, and it strips it from its own process
        environment before every child (Manage-Loom.ps1 and Start-Loom.cmd) so a polluted
        parent shell cannot smuggle an opt-in into a non-Claude instance or mask a missing
        one.
      * Each group's selection is also cross-checked against installation.json (the value
        the launcher exports as LOOM_ENABLED_RUNTIMES), so a broken hidden instance cannot
        be explained away by the catalog alone.
      * Every runtime-selection group reuses one install -> start -> login -> measure ->
        exact-tree stop + directory cleanup helper, so the four groups cannot drift and an
        aborted group leaves no listener or directory behind. That helper owns the PATH
        save/restore for its own group, so a group that throws still restores PATH before it
        tears anything down.

    Hard rules encoded below:
      * in the default mode the model credential is read from $env:OCT_API_KEY only, fails
        fast when absent, and is never written to a log, command line, report or exception;
      * every path stays under a short work root (default C:\loomacc);
      * default port 18990, never 64851/64852;
      * the pptx preview is the REAL artifact preview: the agent registers the uploaded
        acceptance.pptx through rovai_loom, loom.artifact.preview must answer status
        "ready", and a preview that is not ready is a FAIL, never a SKIP;
      * -InstallOnly never claims a model result: the model lane belongs to the cloud VM
        real deepseek acceptance, so REAL_MODEL_IDENTITY, REAL_MODEL, DOCX_MARKER and
        PPTX_PREVIEW are N/A there and no model message, Mission or preview is created.
      * the install-only STOP row is a race, not a veto. The message it sends still has to
        be accepted and still has to create an AgentRun; but this run configures no model,
        so Core's own admission answers block Run start explicitly with a
        runtime/model/adapter/credential/provider configuration code
        (crates/rovai-core/src/read_model.rs:3208-3231, agent_profile.rs:4874-4933) and
        the Run may already be `failed` before the harness ever observes it. In that one
        case, and only when the failure reason is read from the Run itself, STOP is N/A:
        the cancel control path belongs to the model lane this mode does not exercise. An
        unattributable failure, a non-install-only run, or a Run that is still live still
        has to reach `cancelled` through agentRuns.cancel.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$PackageZip,
    [int]$Port = 18990,
    [string]$WorkRoot = (Join-Path $env:SystemDrive 'loomacc'),
    [string]$ModelId = 'deepseek-v4.1-flash',
    [int]$ReadyTimeoutSeconds = 180,
    [int]$RunTimeoutSeconds = 420,
    [int]$StopTimeoutSeconds = 120,
    # Port of the isolated `-Runtimes pi,dsh` instance used by RUNTIME_SELECTION_PI_DSH.
    # It must differ from -Port: the two listeners are checked side by side.
    [int]$RuntimeSelectionPort = 18991,
    # Port of the isolated `-Runtimes claude` instance used by RUNTIME_SELECTION_CLAUDE.
    # It must differ from both other ports: an admission row must be measured on the
    # instance that was installed with Claude selected, not on a neighbour.
    [int]$ClaudeRuntimePort = 18992,
    # Port of the isolated `-Runtimes claude` instance used by
    # RUNTIME_SELECTION_CLAUDE_MISSING, i.e. the same selection on a machine where no
    # claude CLI is reachable. Its own listener keeps it independent of the Claude-only
    # group above (the two would otherwise have to run in sequence on one port).
    [int]$ClaudeMissingPort = 18993,
    # CI install-only mode. Absent (the real-machine default) every step runs unchanged.
    [switch]$InstallOnly
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if ($Port -in @(64851, 64852)) { throw 'Port 64851/64852 belongs to the owner instances; choose 18990.' }
if ($RuntimeSelectionPort -in @(64851, 64852)) { throw 'Port 64851/64852 belongs to the owner instances; choose 18991.' }
if ($ClaudeRuntimePort -in @(64851, 64852)) { throw 'Port 64851/64852 belongs to the owner instances; choose 18992.' }
if ($ClaudeMissingPort -in @(64851, 64852)) { throw 'Port 64851/64852 belongs to the owner instances; choose 18993.' }
if ($RuntimeSelectionPort -eq $Port) {
    throw "-RuntimeSelectionPort must differ from -Port: the runtime-selection instance runs while port $Port is under test."
}
if ($ClaudeRuntimePort -eq $Port -or $ClaudeRuntimePort -eq $RuntimeSelectionPort) {
    throw '-ClaudeRuntimePort must differ from -Port and -RuntimeSelectionPort: the Claude-only instance is measured on its own listener.'
}
if ($ClaudeMissingPort -in @($Port, $RuntimeSelectionPort, $ClaudeRuntimePort)) {
    throw '-ClaudeMissingPort must differ from -Port, -RuntimeSelectionPort and -ClaudeRuntimePort: the missing-Claude instance is measured on its own listener.'
}

$script:Origin = "http://127.0.0.1:$Port"
# The product policy switch for Claude Code admission
# (crates/rovai-core/src/runtime_platform_admission.rs:62). It is the INSTALLER's
# decision (scripts/manage-loom-personal.ps1 Set-ClaudeRuntimeEnvironment); the harness
# only strips inherited copies so no child inherits a parent-shell value.
$script:ClaudeRuntimeEnvName = 'LOOM_CLAUDE_RUNTIME_ENABLED'
# The two per-Runtime executable overrides the product honours ahead of PATH
# (crates/rovai-core/src/agent_profile.rs:255-275). A group must be decided by the PATH
# this harness controls, so inherited copies are stripped from every child exactly like
# the Claude policy switch above.
$script:RuntimeBinOverrideNames = @('ROVAI_CODEX_BIN', 'ROVAI_CLAUDE_CODE_BIN')
# Fake CLI stubs (<workRoot>\fakecli\codex.cmd and ...\claude.cmd). $script:FakeCliPath is the
# directory that is prepended to PATH only while an instance that needs the stubs is
# installed/started/measured; $script:FakeCliStubs records the created files so the finally
# block can report and remove them.
$script:FakeCliPath = $null
$script:FakeCliStubs = New-Object 'Collections.Generic.List[object]'
$script:FakeCliPathSaved = $null
# The instance every request helper talks to. It starts as the primary instance and is
# switched to an isolated selection instance only while that group is measured, so the
# existing login/request helpers measure the instance under test without a second copy.
$script:RequestOrigin = $script:Origin
$script:Results = New-Object 'Collections.Generic.List[object]'
$script:Secrets = New-Object 'Collections.Generic.List[string]'
$script:Utf8 = New-Object Text.UTF8Encoding($false)
$script:AdminToken = $null
$script:SessionToken = $null
$script:Evidence = [ordered]@{}
# Fallback log location only; Assert-ShortWorkRoot replaces it with <workRoot>\logs.
# selLogs, selRoot, selClaudeLogs, selClaudeRoot, selMissingLogs, selMissingRoot and
# fakeCli are pre-registered as $null so log collection stays StrictMode-safe when
# Assert-ShortWorkRoot throws before the isolated instance paths exist.
$script:Paths = [ordered]@{ logs = [IO.Path]::GetTempPath(); selLogs = $null; selRoot = $null; selClaudeLogs = $null; selClaudeRoot = $null; selMissingLogs = $null; selMissingRoot = $null; fakeCli = $null }
$script:Launcher = $null
$script:InstallDirectory = $null
$script:DataDirectory = $null
$script:InstallOnly = [bool]$InstallOnly
# The isolated `-Runtimes pi,dsh`, `-Runtimes claude` and missing-Claude instances live
# entirely beside the primary one. Their launchers are local to
# Invoke-IsolatedRuntimeSelection, which always stops and cleans its own instance, so no
# script-level handle can go stale.
$script:SelectionInstallDirectory = $null
$script:SelectionDataDirectory = $null
$script:ClaudeInstallDirectory = $null
$script:ClaudeDataDirectory = $null
$script:MissingClaudeInstallDirectory = $null
$script:MissingClaudeDataDirectory = $null

# --------------------------------------------------------------------------------------
# reporting, redaction, tiny helpers
# --------------------------------------------------------------------------------------

function Add-Secret([string]$Value) {
    if ($Value -and $Value.Length -ge 8 -and -not $script:Secrets.Contains($Value)) {
        [void]$script:Secrets.Add($Value)
    }
}

function Hide-Secrets([string]$Text) {
    $hidden = [string]$Text
    foreach ($secret in $script:Secrets) {
        $hidden = $hidden.Replace($secret, '[REDACTED]')
    }
    return $hidden
}

function Add-Result([string]$Id, [string]$Status, [string]$Detail) {
    $entry = [pscustomobject]@{
        id = $Id
        status = $Status
        detail = Hide-Secrets $Detail
        at = (Get-Date).ToString('o')
    }
    [void]$script:Results.Add($entry)
    Write-Host ('[{0}] {1}: {2}' -f $entry.status, $entry.id, $entry.detail)
}

function Get-Value($Object, [string]$Name) {
    if ($null -eq $Object) { return $null }
    $property = $Object.PSObject.Properties[$Name]
    if ($property) { return $property.Value }
    return $null
}

function New-CommandId { return [Guid]::NewGuid().ToString() }

function Use-RequestOrigin([string]$Origin) {
    $script:RequestOrigin = $Origin
}

function New-Directory([string]$Path) {
    if (-not [IO.Directory]::Exists($Path)) { [void][IO.Directory]::CreateDirectory($Path) }
    return $Path
}

function Wait-Until([scriptblock]$Probe, [int]$TimeoutSeconds, [int]$IntervalMilliseconds = 300) {
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        $value = & $Probe
        if ($value) { return $value }
        Start-Sleep -Milliseconds $IntervalMilliseconds
    }
    return $null
}

function Get-FileSha256([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

# --------------------------------------------------------------------------------------
# fake CLI stubs (codex / claude) and the PATH scope that owns them
#
# The Windows acceptance runner ships neither codex nor claude, so a default install (all
# four Runtimes) and a `-Runtimes claude` install would both come up short for reasons that
# have nothing to do with the product under test. The harness therefore writes two
# minimal, throwaway CLI stubs INSIDE the short work root and only puts their directory on
# PATH for the instances that need them.
#
#   * The stubs are batch files because the product's discovery treats a plain
#     `*.cmd` on PATH as a WindowsCommandShim candidate
#     (crates/rovai-core/src/runtime_discovery.rs:1934-1988) and its version probe runs
#     exactly one bounded `--version` (runtime_discovery.rs:1481-1486, :1337-1345).
#   * They print ONE line and exit 0, for `--version`/`-V`/`version` and for anything else
#     too: they are not a product, never answer a model request and never install anything.
#     Only the first non-empty stdout line is read as the version
#     (runtime_discovery.rs:1548-1565), so a plain `x.y.z` line is enough; claude/codex have
#     no minimum-version gate (runtime_discovery.rs:1351-1362 only gates grok/dsh/pi).
#   * They live under <workRoot>\fakecli, i.e. never at a fixed path outside the work root,
#     their path and SHA-256 are recorded, and the harness's finally block removes them.
# --------------------------------------------------------------------------------------

function New-FakeCliStub([string]$Directory, [string]$Name, [string]$VersionLine) {
    # Writes <Directory>\<Name>.cmd. The content is fixed (no user input is interpolated
    # besides the caller-chosen name and version line), so the recorded SHA-256 identifies
    # exactly what ran. `@echo off` keeps the batch banner out of the first stdout line.
    $path = Join-Path $Directory ($Name + '.cmd')
    $lines = @(
        '@echo off',
        'rem LOOM acceptance fake CLI stub (windows-real-install-acceptance.draft.ps1).',
        'rem Answers --version with one version line and exits 0. Not a product.',
        # The parentheses are load-bearing: without them `'echo ' + $VersionLine` inside @()
        # is two separate array elements, the stub would print a blank line first, and the
        # product's "first non-empty stdout line" would no longer be the version line.
        ('echo ' + $VersionLine),
        'exit /b 0'
    )
    $content = ($lines -join "`r`n") + "`r`n"
    [IO.File]::WriteAllText($path, $content, [Text.Encoding]::ASCII)
    return $path
}

function Initialize-FakeCliStubs {
    # Creates the stub directory under the short work root and fills it with the two CLIs the
    # runtime-selection groups need. Every file is recorded (path, bytes, sha256) so the
    # report can name exactly what was placed on PATH, and each one is verified by running
    # `--version` through cmd.exe before any product instance is installed: a stub the shell
    # cannot execute would make the selection rows fail for the wrong reason.
    $directory = New-Directory $script:Paths['fakeCli']
    $stubs = @(
        [ordered]@{ name = 'codex'; versionLine = 'codex-cli 0.0.0-loom-acceptance-stub' },
        [ordered]@{ name = 'claude'; versionLine = '1.0.0 (Claude Code)' }
    )
    foreach ($stub in $stubs) {
        $path = New-FakeCliStub $directory ([string]$stub['name']) ([string]$stub['versionLine'])
        $probe = & cmd.exe /d /c ('"' + $path + '" --version') 2>&1
        $probeText = (@($probe) -join ' ').Trim()
        if ($probeText -notlike ('*' + [string]$stub['versionLine'] + '*')) {
            throw ("the fake {0} stub at {1} did not answer --version: {2}" -f $stub['name'], $path, $probeText)
        }
        $entry = [ordered]@{
            name = [string]$stub['name']
            path = $path
            versionLine = [string]$stub['versionLine']
            byteSize = [int64](Get-Item -LiteralPath $path).Length
            sha256 = Get-FileSha256 $path
            versionProbeOutput = $probeText
        }
        [void]$script:FakeCliStubs.Add($entry)
    }
    $script:FakeCliPath = $directory
    $script:Evidence['fakeCliStubs'] = [ordered]@{
        directory = $directory
        insideWorkRoot = [bool]([IO.Path]::GetFullPath($directory).StartsWith(
                ([IO.Path]::GetFullPath($script:Paths['work']).TrimEnd('\') + '\'),
                [StringComparison]::OrdinalIgnoreCase))
        # OrderedDictionary has no Clone() on PS5.1 or 7, so copy the entries into a fresh
        # ordered dictionary by hand; the values are strings/ints, so this is a faithful
        # shallow copy of what was written to disk.
        files = @($script:FakeCliStubs | ForEach-Object {
                $copy = [ordered]@{}
                $source = $_
                foreach ($key in $source.Keys) { $copy[$key] = $source[$key] }
                $copy
            })
        lifetime = 'created per run under <workRoot>\fakecli, removed in the harness finally block'
    }
    Add-Result 'RUNTIME_SELECTION_FAKE_CLI' 'PASS' ("wrote {0} fake CLI stub(s) under {1}: {2}" -f `
            $script:FakeCliStubs.Count, $directory,
            (($script:FakeCliStubs | ForEach-Object { '{0} ({1} sha256 {2})' -f $_.path, $_.versionLine, $_.sha256 }) -join '; '))
    return $directory
}

function Push-FakeCliPath {
    # Prepends the stub directory to THIS process PATH and returns the previous value.
    # Start-Loom.cmd / Manage-Loom.ps1 are spawned by Start-Process and inherit the process
    # environment at spawn time, so the child's discovery sees the stubs; discovery in the
    # already-spawned child keeps the environment it captured. An empty or missing stub
    # directory is a no-op, never an empty PATH, so a failure here cannot break the run
    # before the group reports.
    $previous = [Environment]::GetEnvironmentVariable('PATH', 'Process')
    if (-not $script:FakeCliPath -or -not [IO.Directory]::Exists($script:FakeCliPath)) {
        # No stub directory (creation failed or already removed): leave PATH untouched and
        # report it, so the caller's Pop is a harmless no-op instead of an empty PATH.
        $script:FakeCliPathSaved = $null
        return $previous
    }
    $prefix = [IO.Path]::GetFullPath($script:FakeCliPath).TrimEnd('\')
    $parts = New-Object 'Collections.Generic.List[string]'
    $parts.Add($prefix)
    if ($previous) {
        foreach ($part in $previous.Split(';')) {
            if (-not $part) { continue }
            if ([string]::Equals($part.TrimEnd('\'), $prefix, [StringComparison]::OrdinalIgnoreCase)) { continue }
            $parts.Add($part)
        }
    }
    $joined = $parts -join ';'
    [Environment]::SetEnvironmentVariable('PATH', $joined, 'Process')
    $script:FakeCliPathSaved = $previous
    return $previous
}

function Pop-FakeCliPath($Previous) {
    # Restores the exact PATH that was in place before Push-FakeCliPath. Called from a finally
    # block of every group that pushes, so the pi,dsh group, the missing-Claude group and
    # every later acceptance step run with the untouched PATH.
    $restore = if ($null -ne $Previous) { [string]$Previous } else { [string]([Environment]::GetEnvironmentVariable('PATH', 'Process')) }
    [Environment]::SetEnvironmentVariable('PATH', $restore, 'Process')
    $script:FakeCliPathSaved = $null
}

function Assert-NoFakeCliOnPath {
    # Guard for the missing-Claude group: the stub directory must NOT be on PATH, otherwise
    # the group would prove nothing. Throws when it is, because that is a harness bug, not a
    # product result.
    if (-not $script:FakeCliPath) { return }
    $prefix = [IO.Path]::GetFullPath($script:FakeCliPath).TrimEnd('\')
    foreach ($part in ([Environment]::GetEnvironmentVariable('PATH', 'Process') -split ';')) {
        if (-not $part) { continue }
        if ([string]::Equals($part.TrimEnd('\'), $prefix, [StringComparison]::OrdinalIgnoreCase)) {
            throw "the fake CLI directory $prefix is still on PATH; the missing-Claude group must run without it."
        }
    }
}

function New-MissingRuntimeSearchPath {
    # PATH for the missing-Claude group: the inherited PATH minus every directory that holds
    # a real claude or codex executable, minus the harness stub directory. The runner is not
    # supposed to have either CLI, but the group has to be deterministic on a machine where
    # one IS installed, so those directories are dropped and reported. Returns both the new
    # value and the list of dropped directories for the evidence.
    $suffixes = @('claude.cmd', 'claude.exe', 'claude.bat', 'claude.ps1',
        'codex.cmd', 'codex.exe', 'codex.bat', 'codex.ps1')
    $stubPrefix = if ($script:FakeCliPath) { [IO.Path]::GetFullPath($script:FakeCliPath).TrimEnd('\') } else { $null }
    $kept = New-Object 'Collections.Generic.List[string]'
    $dropped = New-Object 'Collections.Generic.List[string]'
    foreach ($part in ([Environment]::GetEnvironmentVariable('PATH', 'Process') -split ';')) {
        if (-not $part) { continue }
        if ($stubPrefix -and [string]::Equals($part.TrimEnd('\'), $stubPrefix, [StringComparison]::OrdinalIgnoreCase)) {
            $dropped.Add($part)
            continue
        }
        $holdsCli = $false
        foreach ($suffix in $suffixes) {
            if ([IO.File]::Exists((Join-Path $part $suffix))) { $holdsCli = $true; break }
        }
        if ($holdsCli) { $dropped.Add($part) } else { $kept.Add($part) }
    }
    $value = $kept -join ';'
    return [ordered]@{
        path = $value
        dropped = @($dropped)
        stubDirectoryOnPath = $false
    }
}

function Clear-InheritedRuntimeBinOverrides {
    # Removes ROVAI_CODEX_BIN / ROVAI_CLAUDE_CODE_BIN from the process environment. Those
    # overrides are honoured ahead of PATH by the product
    # (crates/rovai-core/src/agent_profile.rs:255-275,
    # crates/rovai-core/src/runtime_discovery.rs:596-620), so a value leaked in from the
    # calling shell could point a group at a real CLI (missing-Claude group) or away from the
    # harness stub (default and Claude-only groups). Returns the names that were removed.
    $removed = New-Object 'Collections.Generic.List[string]'
    foreach ($name in $script:RuntimeBinOverrideNames) {
        $value = [Environment]::GetEnvironmentVariable($name, 'Process')
        if ($null -ne $value) { $removed.Add($name) }
        Remove-Item ('Env:' + $name) -ErrorAction SilentlyContinue
    }
    return $removed.ToArray()
}

function Remove-FakeCliStubs {
    # Removes the stub directory, reports the outcome with Add-Result, and restores PATH first
    # if a group died between push and pop. A stub that survives is a FAIL: it would sit in
    # the work root and could be discovered by a later run.
    $directory = $script:Paths['fakeCli']
    $ok = $true
    if ($null -ne $script:FakeCliPathSaved) { Pop-FakeCliPath $script:FakeCliPathSaved }
    if ($directory -and [IO.Directory]::Exists($directory)) {
        try { [IO.Directory]::Delete($directory, $true) } catch {
            Add-Result 'RUNTIME_SELECTION_FAKE_CLI_CLEANUP' 'FAIL' ("could not remove the fake CLI directory {0}: {1}" -f `
                    $directory, (Hide-Secrets $_.Exception.Message))
            $ok = $false
        }
    }
    $paths = @($script:FakeCliStubs | ForEach-Object { [string]$_.path })
    $leftover = @($paths | Where-Object { $_ -and [IO.File]::Exists($_) })
    if ($leftover.Count -gt 0) {
        Add-Result 'RUNTIME_SELECTION_FAKE_CLI_CLEANUP' 'FAIL' ('fake CLI stub(s) still on disk: ' + ($leftover -join ', '))
        $ok = $false
    } elseif ($ok -and $paths.Count -gt 0) {
        Add-Result 'RUNTIME_SELECTION_FAKE_CLI_CLEANUP' 'PASS' ('removed {0} fake CLI stub(s) from {1}' -f $paths.Count, $directory)
    }
    return $ok
}

# --------------------------------------------------------------------------------------
# HTTP: loopback Host only
# --------------------------------------------------------------------------------------

function Read-ErrorBody($WebException) {
    $response = $null
    if ($WebException -is [System.Net.WebException]) { $response = $WebException.Response }
    if (-not $response) { return '' }
    try {
        $stream = $response.GetResponseStream()
        if (-not $stream) { return '' }
        $reader = New-Object IO.StreamReader($stream, [Text.Encoding]::UTF8)
        try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
    } catch { return '' }
}

function Invoke-JsonPost([string]$Url, $Body, [string]$Bearer, [int]$TimeoutSeconds = 120) {
    $headers = @{}
    if ($Bearer) { $headers['Authorization'] = "Bearer $Bearer" }
    $json = $Body | ConvertTo-Json -Depth 30 -Compress
    try {
        $response = Invoke-WebRequest -Uri $Url -Method Post -UseBasicParsing -TimeoutSec $TimeoutSeconds `
            -ContentType 'application/json' -Headers $headers -Body $json
        return ($response.Content | ConvertFrom-Json)
    } catch {
        $status = 'transport'
        $errorBody = ''
        if ($_.Exception -is [System.Net.WebException] -and $_.Exception.Response) {
            $status = [int]$_.Exception.Response.StatusCode
            $errorBody = Read-ErrorBody $_.Exception
        }
        $detail = Hide-Secrets ('{0} -> HTTP {1} {2}' -f $Url, $status, $errorBody)
        throw $detail
    }
}

function Try-CoreRequest([string]$Operation, $Params, [int]$TimeoutSeconds = 120) {
    $body = [ordered]@{ operation = $Operation; params = $Params }
    try {
        $response = Invoke-JsonPost -Url ($script:RequestOrigin + '/api/v1/request') -Body $body `
            -Bearer $script:SessionToken -TimeoutSeconds $TimeoutSeconds
    } catch {
        return @{ Ok = $false; Status = 'transport'; Code = 'transport'; Message = (Hide-Secrets $_.Exception.Message); Result = $null }
    }
    $failure = Get-Value $response 'error'
    if ($failure) {
        return @{
            Ok = $false
            Status = 200
            Code = [string](Get-Value $failure 'code')
            Message = Hide-Secrets ([string](Get-Value $failure 'message'))
            Result = $null
        }
    }
    return @{ Ok = $true; Status = 200; Code = $null; Message = $null; Result = (Get-Value $response 'result') }
}

function Invoke-CoreRequest([string]$Operation, $Params, [int]$TimeoutSeconds = 120) {
    $reply = Try-CoreRequest $Operation $Params $TimeoutSeconds
    if (-not $reply.Ok) {
        throw ("operation {0} failed: status={1} code={2} message={3}" -f $Operation, $reply.Status, $reply.Code, $reply.Message)
    }
    return $reply.Result
}

function Invoke-Upload([string]$ThreadId, [string]$FilePath, [string]$DisplayName) {
    $bytes = [IO.File]::ReadAllBytes($FilePath)
    $intent = [ordered]@{
        commandId = New-CommandId
        threadId = $ThreadId
        expectedRevision = 1
        displayName = $DisplayName
        byteSize = $bytes.Length
        sha256 = (Get-FileSha256 $FilePath)
    }
    $boundary = '----loomacc' + [Guid]::NewGuid().ToString('N')
    $stream = New-Object IO.MemoryStream
    try {
        $write = {
            param([byte[]]$Chunk)
            $stream.Write($Chunk, 0, $Chunk.Length)
        }
        $intentPart = "--$boundary`r`nContent-Disposition: form-data; name=`"intent`"`r`n" +
            "Content-Type: application/json`r`n`r`n" + ($intent | ConvertTo-Json -Depth 8 -Compress) + "`r`n"
        & $write ($script:Utf8.GetBytes($intentPart))
        $filePart = "--$boundary`r`nContent-Disposition: form-data; name=`"file`"; filename=`"$DisplayName`"`r`n" +
            "Content-Type: application/octet-stream`r`n`r`n"
        & $write ($script:Utf8.GetBytes($filePart))
        & $write $bytes
        & $write ($script:Utf8.GetBytes("`r`n--$boundary--`r`n"))
        $payload = $stream.ToArray()
    } finally { $stream.Dispose() }
    try {
        $response = Invoke-WebRequest -Uri ($script:RequestOrigin + '/api/v1/uploads') -Method Post -UseBasicParsing `
            -TimeoutSec 180 -Headers @{ Authorization = "Bearer $script:SessionToken" } `
            -ContentType "multipart/form-data; boundary=$boundary" -Body $payload
    } catch {
        $status = 'transport'
        $errorBody = ''
        if ($_.Exception -is [System.Net.WebException] -and $_.Exception.Response) {
            $status = [int]$_.Exception.Response.StatusCode
            $errorBody = Read-ErrorBody $_.Exception
        }
        throw (Hide-Secrets ("upload {0} failed: HTTP {1} {2}" -f $DisplayName, $status, $errorBody))
    }
    $parsed = $response.Content | ConvertFrom-Json
    $draft = Get-Value $parsed 'draft'
    if (-not $draft) { throw "upload $DisplayName returned no draft" }
    return $draft
}

function New-SourceRef($Draft, [string]$ExtractedText) {
    # Only the fields admitted by LocalAttachmentSourceRef are forwarded
    # (crates/rovai-core/src/local_attachment_source.rs:34-47).
    $reference = [ordered]@{
        id = [string](Get-Value $Draft 'id')
        sourcePath = [string](Get-Value $Draft 'sourcePath')
        displayName = [string](Get-Value $Draft 'displayName')
        kind = [string](Get-Value $Draft 'kind')
        mediaType = Get-Value $Draft 'mediaType'
        observedByteSize = Get-Value $Draft 'observedByteSize'
    }
    if ($ExtractedText) { $reference['extractedText'] = $ExtractedText }
    return $reference
}

# --------------------------------------------------------------------------------------
# campaign helpers over the real Core
# --------------------------------------------------------------------------------------

function Get-CampSnapshot([string]$ThreadId) {
    return Invoke-CoreRequest 'camps.open' ([ordered]@{ traceId = New-CommandId; threadId = $ThreadId })
}

function New-Camp([string]$AgentId, [string]$Name) {
    $created = Invoke-CoreRequest 'threads.create' ([ordered]@{
            commandId = New-CommandId
            name = $Name
            workspace = $null
            memberAgentIds = @($AgentId)
            defaultLeadAgentId = $AgentId
            collaborationMode = 'peer'
        })
    $status = [string](Get-Value $created 'status')
    $threadId = Get-Value (Get-Value $created 'payload') 'threadId'
    if ($status -ne 'applied' -or -not $threadId) {
        throw "threads.create was not applied: $status"
    }
    return [string]$threadId
}

function Send-ThreadMessage([string]$ThreadId, [string]$AgentId, [string]$Text, $SourceRefs) {
    $content = [ordered]@{
        version = 2
        segments = @(
            [ordered]@{ kind = 'atom'; atom = [ordered]@{ type = 'member'; agentId = $AgentId } },
            [ordered]@{ kind = 'text'; text = " $Text" }
        )
    }
    $sent = Invoke-CoreRequest 'thread.messages.send' ([ordered]@{
            commandId = New-CommandId
            threadId = $ThreadId
            content = $content
            sourceAttachments = @($SourceRefs)
            quotes = @()
            replyToThreadMessageId = $null
            deliveryMode = 'start'
            steerTargets = @()
            execution = [ordered]@{
                taskId = $null
                purpose = 'Windows real-install acceptance'
                completionRole = 'required'
            }
        })
    $commandResult = Get-Value $sent 'commandResult'
    $status = [string](Get-Value $commandResult 'status')
    $messageId = Get-Value (Get-Value $commandResult 'payload') 'threadMessageId'
    if ($status -ne 'accepted' -or -not $messageId) {
        throw "thread.messages.send was not accepted: $status"
    }
    return [string]$messageId
}

function Get-NewRun($Snapshot, [string]$MessageId, $ExcludedIds) {
    $candidates = @()
    foreach ($run in @(Get-Value $Snapshot 'agentRuns')) {
        if (-not $run) { continue }
        $id = [string](Get-Value $run 'id')
        if ($ExcludedIds.Contains($id)) { continue }
        $candidates += $run
    }
    foreach ($run in $candidates) {
        if (@(Get-Value $run 'inputMessageIds') -contains $MessageId) { return $run }
    }
    if ($candidates.Count -gt 0) { return $candidates[$candidates.Count - 1] }
    return $null
}

function Wait-RunTerminal([string]$ThreadId, $Run) {
    $runId = [string](Get-Value $Run 'id')
    $terminal = @('succeeded', 'failed', 'cancelled')
    $settled = Wait-Until -TimeoutSeconds $RunTimeoutSeconds -Probe {
        $snapshot = Get-CampSnapshot $ThreadId
        foreach ($candidate in @(Get-Value $snapshot 'agentRuns')) {
            if ($candidate -and [string](Get-Value $candidate 'id') -eq $runId) {
                if ($terminal -contains [string](Get-Value $candidate 'status')) { return $candidate }
            }
        }
        return $null
    }
    return $settled
}

function Get-AgentReply($Snapshot, [string]$SinceMessageId) {
    $seen = $false
    $reply = $null
    foreach ($message in @(Get-Value $Snapshot 'messages')) {
        if (-not $message) { continue }
        $id = [string](Get-Value $message 'id')
        if (-not $seen -and $id -eq $SinceMessageId) { $seen = $true; continue }
        if (-not $seen) { continue }
        if ([string](Get-Value $message 'authorType') -eq 'agent') { $reply = $message }
    }
    return $reply
}

# --------------------------------------------------------------------------------------
# Office files: minimal OOXML written with the .NET Framework zip API
# --------------------------------------------------------------------------------------

function Write-TextFile([string]$Path, [string]$Content) {
    [void](New-Directory ([IO.Path]::GetDirectoryName($Path)))
    [IO.File]::WriteAllText($Path, $Content, $script:Utf8)
}

function New-OoxmlPackage([string]$Directory, [string]$TargetPath) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem | Out-Null
    if ([IO.File]::Exists($TargetPath)) { [IO.File]::Delete($TargetPath) }
    # CreateFromDirectory emits backslash entry names on .NET Framework/PS5.1, which
    # breaks OOXML part lookups (e.g. GetEntry('word/document.xml')). Write entries
    # manually so every name is a forward-slash relative path.
    $rootFull = [IO.Path]::GetFullPath($Directory).TrimEnd('\', '/')
    $archive = [IO.Compression.ZipFile]::Open($TargetPath, 'Create')
    try {
        foreach ($file in [IO.Directory]::GetFiles($rootFull, '*', [IO.SearchOption]::AllDirectories)) {
            $relative = $file.Substring($rootFull.Length).TrimStart('\', '/')
            $entryName = $relative.Replace('\', '/')
            $entry = $archive.CreateEntry($entryName, [IO.Compression.CompressionLevel]::Optimal)
            $entryStream = $entry.Open()
            try {
                $source = [IO.File]::OpenRead($file)
                try { $source.CopyTo($entryStream) } finally { $source.Dispose() }
            } finally { $entryStream.Dispose() }
        }
    } finally { $archive.Dispose() }
    return $TargetPath
}

function New-DocxFile([string]$Path, [string]$Text) {
    $staging = Join-Path ([IO.Path]::GetDirectoryName($Path)) 'docx-src'
    if ([IO.Directory]::Exists($staging)) { [IO.Directory]::Delete($staging, $true) }
    Write-TextFile (Join-Path $staging '[Content_Types].xml') (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '</Types>')
    Write-TextFile (Join-Path $staging '_rels/.rels') (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        '</Relationships>')
    $escaped = [System.Security.SecurityElement]::Escape($Text)
    Write-TextFile (Join-Path $staging 'word/document.xml') (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
        "<w:p><w:r><w:t>$escaped</w:t></w:r></w:p><w:sectPr/></w:body></w:document>")
    return (New-OoxmlPackage $staging $Path)
}

function New-PptxFile([string]$Path, [string]$Text) {
    $staging = Join-Path ([IO.Path]::GetDirectoryName($Path)) 'pptx-src'
    if ([IO.Directory]::Exists($staging)) { [IO.Directory]::Delete($staging, $true) }
    Write-TextFile (Join-Path $staging '[Content_Types].xml') (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
        '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
        '</Types>')
    Write-TextFile (Join-Path $staging '_rels/.rels') (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
        '</Relationships>')
    Write-TextFile (Join-Path $staging 'ppt/presentation.xml') (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
        'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
        '<p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>' +
        '<p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>')
    Write-TextFile (Join-Path $staging 'ppt/_rels/presentation.xml.rels') (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
        '</Relationships>')
    $escaped = [System.Security.SecurityElement]::Escape($Text)
    Write-TextFile (Join-Path $staging 'ppt/slides/slide1.xml') (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
        'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree>' +
        '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
        '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/>' +
        "<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang=`"en-US`"/><a:t>$escaped</a:t></a:r></a:p></p:txBody></p:sp>" +
        '</p:spTree></p:cSld></p:sld>')
    return (New-OoxmlPackage $staging $Path)
}

function Get-OoxmlText([string]$Path, [string]$EntryName) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem | Out-Null
    $zip = [IO.Compression.ZipFile]::OpenRead($Path)
    try {
        $entry = $zip.GetEntry($EntryName)
        if (-not $entry) { return $null }
        $reader = New-Object IO.StreamReader($entry.Open(), [Text.Encoding]::UTF8)
        try { $xml = $reader.ReadToEnd() } finally { $reader.Dispose() }
    } finally { $zip.Dispose() }
    $text = [regex]::Replace($xml, '<[^>]+>', ' ')
    $text = [System.Net.WebUtility]::HtmlDecode($text)
    return ([regex]::Replace($text, '\s+', ' ')).Trim()
}

function Get-PptxSlideCount([string]$Path) {
    # The uploaded page count: Core walks one <p:sldId> per slide in presentation order
    # (crates/rovai-core/src/loom/pptx_preview.rs:229-247), so the same element count in
    # ppt/presentation.xml is what pptxPreview.slides must report.
    Add-Type -AssemblyName System.IO.Compression.FileSystem | Out-Null
    $zip = [IO.Compression.ZipFile]::OpenRead($Path)
    try {
        $entry = $zip.GetEntry('ppt/presentation.xml')
        if (-not $entry) { throw 'the generated pptx has no ppt/presentation.xml.' }
        $reader = New-Object IO.StreamReader($entry.Open(), [Text.Encoding]::UTF8)
        try { $xml = $reader.ReadToEnd() } finally { $reader.Dispose() }
    } finally { $zip.Dispose() }
    # '<p:sldId ' needs the whitespace before its attributes: the bare '<p:sldId' prefix also
    # matches the '<p:sldIdLst>' container, which is not a slide.
    $count = [regex]::Matches($xml, '<p:sldId\s').Count
    if ($count -lt 1) { throw 'the generated pptx declares no slide.' }
    return $count
}

# --------------------------------------------------------------------------------------
# package, install, start, stop
# --------------------------------------------------------------------------------------

function Assert-ShortWorkRoot {
    if (-not [IO.Path]::IsPathRooted($WorkRoot)) { throw 'WorkRoot must be an absolute path.' }
    $root = [IO.Path]::GetFullPath($WorkRoot).TrimEnd('\')
    if ($root.Length -gt 40) { throw "WorkRoot must stay short for Expand-Archive: $($root.Length) characters" }
    if ($root -match '(^|\\)\.\.?(\\|$)') { throw 'WorkRoot must not contain . or .. segments.' }
    $script:Paths['work'] = New-Directory $root
    foreach ($name in @('pkg', 'logs', 'files')) {
        $script:Paths[$name] = New-Directory (Join-Path $root $name)
    }
    $script:Paths['inst'] = Join-Path $root 'inst'
    $script:Paths['data'] = Join-Path $root 'data'
    $script:InstallDirectory = $script:Paths['inst']
    $script:DataDirectory = $script:Paths['data']
    # The isolated -Runtimes pi,dsh instance: its own install, data and log directory,
    # all reachable from the same short root so nothing long-path sensitive is added.
    $script:Paths['selRoot'] = New-Directory (Join-Path $root 'sel')
    $script:Paths['selLogs'] = New-Directory (Join-Path $script:Paths['selRoot'] 'logs')
    $script:SelectionInstallDirectory = Join-Path $script:Paths['selRoot'] 'inst'
    $script:SelectionDataDirectory = Join-Path $script:Paths['selRoot'] 'data'
    # The isolated -Runtimes claude instance: again its own install, data and log
    # directory under the same short root.
    $script:Paths['selClaudeRoot'] = New-Directory (Join-Path $root 'selclaude')
    $script:Paths['selClaudeLogs'] = New-Directory (Join-Path $script:Paths['selClaudeRoot'] 'logs')
    $script:ClaudeInstallDirectory = Join-Path $script:Paths['selClaudeRoot'] 'inst'
    $script:ClaudeDataDirectory = Join-Path $script:Paths['selClaudeRoot'] 'data'
    # The isolated -Runtimes claude instance WITHOUT a reachable claude CLI: same shape, its
    # own install, data and log directory under the same short root.
    $script:Paths['selMissingRoot'] = New-Directory (Join-Path $root 'selmissing')
    $script:Paths['selMissingLogs'] = New-Directory (Join-Path $script:Paths['selMissingRoot'] 'logs')
    $script:MissingClaudeInstallDirectory = Join-Path $script:Paths['selMissingRoot'] 'inst'
    $script:MissingClaudeDataDirectory = Join-Path $script:Paths['selMissingRoot'] 'data'
    # The fake codex/claude stubs live here and nowhere else: inside the short work root, so
    # they are never written to a fixed machine location and are removed with the run.
    $script:Paths['fakeCli'] = Join-Path $root 'fakecli'
    foreach ($target in @($script:InstallDirectory, $script:DataDirectory,
            $script:SelectionInstallDirectory, $script:SelectionDataDirectory,
            $script:ClaudeInstallDirectory, $script:ClaudeDataDirectory,
            $script:MissingClaudeInstallDirectory, $script:MissingClaudeDataDirectory,
            $script:Paths['fakeCli'])) {
        if ([IO.Directory]::Exists($target)) {
            # A listener left over from an aborted earlier run would make every readiness
            # check pass against the wrong build, so only a clean root may proceed. A
            # leftover fakecli directory is treated the same way: a stub that survived a
            # previous run must not silently answer this one.
            throw "$target already exists: stop the listeners on ports $Port/$RuntimeSelectionPort/$ClaudeRuntimePort/$ClaudeMissingPort and remove $root before a new acceptance."
        }
    }
}

function Expand-Package {
    if (-not (Test-Path -LiteralPath $PackageZip -PathType Leaf)) { throw "package zip not found: $PackageZip" }
    $copy = Join-Path $script:Paths['work'] 'pkg.zip'
    Copy-Item -LiteralPath $PackageZip -Destination $copy -Force
    $extracted = Join-Path $script:Paths['work'] 'unpacked'
    if ([IO.Directory]::Exists($extracted)) { [IO.Directory]::Delete($extracted, $true) }
    Add-Type -AssemblyName System.IO.Compression.FileSystem | Out-Null
    [System.IO.Compression.ZipFile]::ExtractToDirectory($copy, $extracted)
    $candidates = @(Get-ChildItem -LiteralPath $extracted -Filter 'candidate-manifest.json' -Recurse -Depth 2 -File -ErrorAction SilentlyContinue)
    if ($candidates.Count -eq 0) { throw 'candidate-manifest.json is missing: this is not a LOOM personal package.' }
    $root = $candidates[0].DirectoryName
    if (-not (Test-Path -LiteralPath (Join-Path $root 'Manage-Loom.ps1') -PathType Leaf)) {
        throw 'Manage-Loom.ps1 is missing from the extracted package.'
    }
    return $root
}

function Clear-InheritedClaudeRuntimeEnvironment {
    # The Claude opt-in belongs to the installer: selecting claude-code-cli makes
    # Start-Loom.cmd export LOOM_CLAUDE_RUNTIME_ENABLED=1 and any other selection
    # removes it (scripts/manage-loom-personal.ps1 Set-ClaudeRuntimeEnvironment). This
    # harness therefore NEVER writes the variable - and it must not let a polluted parent
    # shell decide the answer either: a leaked '1' would fake a Claude admission on the
    # pi,dsh instance, and a leaked non-'1' would fake a policy denial on the claude one.
    # Called once at startup (for the report) and again before every child is spawned, so
    # every Manage-Loom.ps1 and Start-Loom.cmd inherits "unset" and nothing else.
    $inherited = [Environment]::GetEnvironmentVariable($script:ClaudeRuntimeEnvName, 'Process')
    Remove-Item ('Env:' + $script:ClaudeRuntimeEnvName) -ErrorAction SilentlyContinue
    # The per-Runtime executable overrides are stripped for the same reason: only the PATH a
    # group decides may decide which codex/claude executable that group sees
    # (Clear-InheritedRuntimeBinOverrides).
    [void](Clear-InheritedRuntimeBinOverrides)
    return $inherited
}

function Invoke-Manager([string[]]$Arguments, [string]$LogName, [string]$LogDirectory) {
    $manager = Join-Path $packageRoot 'Manage-Loom.ps1'
    if (-not $LogDirectory) { $LogDirectory = $script:Paths['logs'] }
    [void](New-Directory $LogDirectory)
    $out = Join-Path $LogDirectory ($LogName + '.out.txt')
    $err = Join-Path $LogDirectory ($LogName + '.err.txt')
    [void](Clear-InheritedClaudeRuntimeEnvironment)
    $process = Start-Process -FilePath 'powershell.exe' -PassThru -Wait -WindowStyle Hidden `
        -ArgumentList (@('-NoLogo', '-NoProfile', '-NonInteractive', '-File', ('"' + $manager + '"')) + $Arguments) `
        -RedirectStandardOutput $out -RedirectStandardError $err
    return @{ ExitCode = $process.ExitCode; StdOut = $out; StdErr = $err }
}

# One install = one (install directory, data directory, port, log directory, optional
# -Runtimes) tuple. The same helper installs the default instance (no -Runtimes, exactly
# what the owner's first click installs) and the isolated `-Runtimes pi,dsh` instance, so
# the selection acceptance cannot drift from the documented install chain.
function Install-Package([string]$InstallDirectory, [string]$DataDirectory, [int]$ListenPort,
    [string]$LogDirectory, [string]$RuntimeSelection) {
    $arguments = @(
        '-Action', 'Install',
        '-PackageDirectory', ('"' + $packageRoot + '"'),
        '-InstallDirectory', ('"' + $InstallDirectory + '"'),
        '-DataDirectory', ('"' + $DataDirectory + '"'),
        '-Port', [string]$ListenPort
    )
    if ($RuntimeSelection) { $arguments += @('-Runtimes', $RuntimeSelection) }
    $result = Invoke-Manager $arguments 'install' $LogDirectory
    if ($result.ExitCode -ne 0) {
        throw "Manage-Loom.ps1 -Action Install exited $($result.ExitCode); see $LogDirectory\install.err.txt"
    }
    $statePath = Join-Path $InstallDirectory 'installation.json'
    if (-not (Test-Path -LiteralPath $statePath -PathType Leaf)) { throw 'installation.json was not written.' }
    $state = [IO.File]::ReadAllText($statePath) | ConvertFrom-Json
    $recordedPort = Get-Value $state 'port'
    if ([int]$recordedPort -ne $ListenPort) { throw 'installation.json recorded a different port.' }
    # installation.json is the exact value Start-Loom.cmd exports as
    # LOOM_ENABLED_RUNTIMES (scripts/manage-loom-personal.ps1:519-567,:616-626), so this
    # array is the selection the started instance must honour.
    $saved = @(Get-Value $state 'runtimes')
    return [ordered]@{
        current = Get-Value $state 'current'
        port = $recordedPort
        dataDirectory = Get-Value $state 'dataDirectory'
        installDirectory = $InstallDirectory
        runtimes = @($saved | Where-Object { $_ } | ForEach-Object { [string]$_ })
    }
}

function Start-LoomConsole([string]$InstallDirectory, [string]$LogDirectory, [string]$LogPrefix) {
    # Start-Loom.cmd is the product entry point (personal-install.test.mjs:458). It reads
    # installation.json, so it launches the instance installed in $InstallDirectory with
    # the runtimes recorded there and no extra argument. The inherited Claude opt-in is
    # stripped first so only the installer's own Run-Loom decision can set it.
    [void](New-Directory $LogDirectory)
    if (-not $LogPrefix) { $LogPrefix = 'server' }
    $out = Join-Path $LogDirectory ($LogPrefix + '.out.txt')
    $err = Join-Path $LogDirectory ($LogPrefix + '.err.txt')
    [void](Clear-InheritedClaudeRuntimeEnvironment)
    return (Start-Process -FilePath 'cmd.exe' -ArgumentList '/d', '/c', 'Start-Loom.cmd' `
        -WorkingDirectory $InstallDirectory -PassThru -WindowStyle Hidden `
        -RedirectStandardOutput $out -RedirectStandardError $err)
}

function Get-ListenerProcess([int]$ListenPort) {
    $connection = Get-NetTCPConnection -LocalPort $ListenPort -State Listen -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if (-not $connection) { return $null }
    return (Get-Process -Id $connection.OwningProcess -ErrorAction SilentlyContinue)
}

function Wait-ServerReady($Launcher, [int]$ListenPort, [string]$InstallDirectory) {
    $origin = "http://127.0.0.1:$ListenPort"
    $ready = Wait-Until -TimeoutSeconds $ReadyTimeoutSeconds -IntervalMilliseconds 500 -Probe {
        if ($Launcher -and $Launcher.HasExited) { return $null }
        try {
            $probe = Invoke-WebRequest -Uri ($origin + '/') -UseBasicParsing -TimeoutSec 5
            if ($probe.StatusCode -eq 200 -and $probe.Content -match '<html') { return $true }
        } catch { return $null }
        return $null
    }
    if (-not $ready) { throw "the installed Server did not become healthy within $ReadyTimeoutSeconds s" }
    $listener = Get-ListenerProcess $ListenPort
    if (-not $listener) { throw "no process listens on port $ListenPort" }
    $installedRoot = [IO.Path]::GetFullPath($InstallDirectory).TrimEnd('\') + '\'
    $listenerPath = [string]$listener.Path
    if (-not $listenerPath.StartsWith($installedRoot, [StringComparison]::OrdinalIgnoreCase)) {
        throw "the listener on port $ListenPort is not the installed version: $listenerPath"
    }
    return [ordered]@{ pid = $listener.Id; path = $listenerPath }
}

function Get-AdministratorToken([string]$DataDirectory) {
    $tokenPath = Join-Path $DataDirectory 'server-token'
    $token = Wait-Until -TimeoutSeconds 60 -IntervalMilliseconds 200 -Probe {
        if (Test-Path -LiteralPath $tokenPath -PathType Leaf) {
            return ([IO.File]::ReadAllText($tokenPath)).Trim()
        }
        return $null
    }
    if (-not $token) { throw 'the Server did not persist server-token in the data directory.' }
    Add-Secret $token
    return $token
}

function Connect-Administrator([string]$Origin, [string]$AdministratorToken) {
    $reply = Invoke-JsonPost -Url ($Origin + '/api/v1/login') -Bearer $null -Body ([ordered]@{
            protocolVersion = 5
            administratorToken = $AdministratorToken
        })
    $sessionToken = [string](Get-Value $reply 'token')
    if (-not $sessionToken) { throw 'administrator login returned no Bearer token.' }
    Add-Secret $sessionToken
    return $sessionToken
}

function Stop-LoomConsole($Launcher, [int]$ListenPort, [string]$ResultId) {
    if ($Launcher -and -not $Launcher.HasExited) {
        # Same exact-tree stop as personal-install.test.mjs:299.
        & taskkill.exe /PID $Launcher.Id /T /F | Out-Null
        try { Wait-Process -Id $Launcher.Id -Timeout 30 -ErrorAction SilentlyContinue } catch { }
    }
    $listener = Get-ListenerProcess $ListenPort
    if ($listener) {
        Stop-Process -Id $listener.Id -Force -ErrorAction SilentlyContinue
        [void](Wait-Until -TimeoutSeconds 30 -IntervalMilliseconds 200 -Probe {
                if (-not (Get-ListenerProcess $ListenPort)) { return $true }
                return $null
            })
    }
    $gone = -not (Get-ListenerProcess $ListenPort)
    if (-not $ResultId) { $ResultId = 'STOP_CONSOLE' }
    if ($gone) {
        Add-Result $ResultId 'PASS' "port $ListenPort released after the console tree was stopped"
    } else {
        Add-Result $ResultId 'FAIL' "port $ListenPort is still listening after the stop attempt"
    }
    return $gone
}

# --------------------------------------------------------------------------------------
# acceptance steps
# --------------------------------------------------------------------------------------

# --------------------------------------------------------------------------------------
# Pi-only member selection: the personal roster starts with a codex-cli assistant, which
# a personal Codex user does not have, and Claude Code is disabled for this acceptance.
# --------------------------------------------------------------------------------------

function ConvertTo-OrderedMap($Value) {
    if ($null -eq $Value) { return $null }
    if ($Value -is [System.Collections.IDictionary]) {
        $map = [ordered]@{}
        foreach ($key in @($Value.Keys)) { $map[[string]$key] = ConvertTo-OrderedMap ($Value[$key]) }
        return $map
    }
    if ($Value -is [System.Management.Automation.PSCustomObject]) {
        $map = [ordered]@{}
        foreach ($property in @($Value.PSObject.Properties)) {
            $map[$property.Name] = ConvertTo-OrderedMap ($property.Value)
        }
        return $map
    }
    if ($Value -is [System.Collections.IEnumerable] -and $Value -isnot [string]) {
        $items = @()
        foreach ($item in $Value) { $items += , (ConvertTo-OrderedMap $item) }
        return $items
    }
    return $Value
}

function New-PiModelEntry {
    return [ordered]@{
        id = $ModelId
        name = $ModelId
        reasoning = $false
        input = @('text')
        contextWindow = 131072
        maxTokens = 16384
    }
}

function New-PiProviderEntry {
    return [ordered]@{
        name = 'oct-chat gateway'
        baseUrl = 'https://oct.agent-ai.vip/v1'
        # Environment reference only: Pi resolves $OCT_API_KEY from its own process
        # environment, so the literal key never lands in a file
        # (scripts/accept-loom-live-lead.mjs:578,598; scripts/loom-v2-core-native-pi.mjs:559).
        apiKey = '$OCT_API_KEY'
        api = 'openai-completions'
        models = @((New-PiModelEntry))
    }
}

function Set-PiOctChatGateway {
    # Pi reads its provider catalog from PI_CODING_AGENT_DIR. The personal install exports
    # that directory as <data>\runtime-home\pi before rovai-server.exe starts
    # (scripts/manage-loom-personal.ps1:276). Core keeps its own private Pi session root at
    # <data>\runtime\pi-windows-private-v1 (crates/rovai-core/src/pi/host.rs:3168-3179); that
    # root is not Pi's config root, so models.json belongs to the agent directory above.
    $key = $env:OCT_API_KEY
    if (-not $key -or $key.Trim().Length -eq 0) {
        throw 'FAIL_FAST: OCT_API_KEY is missing; the oct-chat provider key cannot be referenced.'
    }
    $key = $null
    if (-not $script:DataDirectory) { throw 'the personal data directory is unknown before Pi is configured.' }
    $agentDirectory = New-Directory (Join-Path $script:DataDirectory 'runtime-home\pi')

    $modelsPath = Join-Path $agentDirectory 'models.json'
    $document = [ordered]@{ providers = [ordered]@{} }
    if (Test-Path -LiteralPath $modelsPath -PathType Leaf) {
        $existingModels = [IO.File]::ReadAllText($modelsPath)
        if ($existingModels.Trim().Length -gt 0) {
            try { $document = ConvertTo-OrderedMap ($existingModels | ConvertFrom-Json) }
            catch { throw "models.json in the Pi agent directory is not valid JSON: $modelsPath" }
            if (-not ($document -is [System.Collections.IDictionary])) {
                throw "models.json in the Pi agent directory is not a JSON object: $modelsPath"
            }
        }
    }
    if (-not $document.Contains('providers') -or -not ($document['providers'] -is [System.Collections.IDictionary])) {
        $document['providers'] = [ordered]@{}
    }
    $written = $false
    $provider = $document['providers']['oct-chat']
    if (-not ($provider -is [System.Collections.IDictionary])) {
        $document['providers']['oct-chat'] = New-PiProviderEntry
        $provider = $document['providers']['oct-chat']
        $written = $true
    }
    $reference = [string]($provider['apiKey'])
    if (-not $reference) {
        $provider['apiKey'] = '$OCT_API_KEY'
        $written = $true
    }
    $offers = @()
    foreach ($entry in @($provider['models'])) {
        if ($entry -is [System.Collections.IDictionary]) { $offers += [string]($entry['id']) }
    }
    if ($offers -notcontains $ModelId) {
        $models = @()
        foreach ($entry in @($provider['models'])) { if ($null -ne $entry) { $models += , $entry } }
        $models += , (New-PiModelEntry)
        $provider['models'] = $models
        $written = $true
    }
    if ($written) {
        Write-TextFile $modelsPath (($document | ConvertTo-Json -Depth 12) + "`r`n")
    }

    # Pi needs one default provider/model to open its probe Session; existing user
    # defaults are kept byte-identical.
    $settingsPath = Join-Path $agentDirectory 'settings.json'
    $settings = [ordered]@{}
    if (Test-Path -LiteralPath $settingsPath -PathType Leaf) {
        $existingSettings = [IO.File]::ReadAllText($settingsPath)
        if ($existingSettings.Trim().Length -gt 0) {
            try { $settings = ConvertTo-OrderedMap ($existingSettings | ConvertFrom-Json) }
            catch { throw "settings.json in the Pi agent directory is not valid JSON: $settingsPath" }
            if (-not ($settings -is [System.Collections.IDictionary])) {
                throw "settings.json in the Pi agent directory is not a JSON object: $settingsPath"
            }
        }
    }
    $settingsChanged = $false
    if (-not $settings.Contains('defaultProvider') -or -not $settings['defaultProvider']) {
        $settings['defaultProvider'] = 'oct-chat'
        $settingsChanged = $true
    }
    if (-not $settings.Contains('defaultModel') -or -not $settings['defaultModel']) {
        $settings['defaultModel'] = $ModelId
        $settingsChanged = $true
    }
    if ($settingsChanged) {
        Write-TextFile $settingsPath (($settings | ConvertTo-Json -Depth 12) + "`r`n")
    }

    $gateway = [ordered]@{
        agentDirectory = $agentDirectory
        modelsPath = $modelsPath
        settingsPath = $settingsPath
        provider = 'oct-chat'
        modelId = $ModelId
        apiKeyReference = 'OCT_API_KEY (value never recorded)'
        modelsRewritten = $written
        settingsRewritten = $settingsChanged
    }
    $script:Evidence['piGateway'] = $gateway
}

function Get-PiModelParts([string]$Value) {
    # Pi explicit identity: pi://model?provider=<provider>&id=<id>
    # (crates/rovai-core/src/pi/host.rs:2198-2205 builds it, :3149-3162 parses it).
    if ($Value -match '^pi://model\?(.+)$') {
        $provider = $null
        $identifier = $null
        foreach ($pair in ($matches[1] -split '&')) {
            $name, $raw = $pair -split '=', 2
            if (-not $raw) { continue }
            $decoded = [Uri]::UnescapeDataString($raw)
            if ($name -eq 'provider') { $provider = $decoded }
            if ($name -eq 'id') { $identifier = $decoded }
        }
        return @{ Provider = $provider; Id = $identifier }
    }
    return @{ Provider = $null; Id = $Value }
}

function Test-PiModelId([string]$Value) {
    if (-not $Value) { return $false }
    # PowerShell variable names and -eq are case-insensitive; compare the parsed id as one
    # trimmed scalar with -ceq so an array-valued part can never turn this into a mismatch.
    $actual = [string](@((Get-PiModelParts $Value).Id)[0])
    $expected = [string](@($ModelId)[0])
    return ($actual.Trim() -ceq $expected.Trim())
}

function Resolve-PiModelId($Installation) {
    # Prefer the identity the Pi snapshot actually reports; Pi models carry the provider
    # inside a pi:// id, with a provider field tolerated for a future snapshot shape.
    foreach ($model in @(Get-Value (Get-Value $Installation 'snapshot') 'models')) {
        if (-not $model) { continue }
        $id = [string](Get-Value $model 'id')
        if (-not $id) { continue }
        $provider = [string](Get-Value $model 'provider')
        $parts = Get-PiModelParts $id
        if (-not $provider) { $provider = $parts.Provider }
        if ($provider -eq 'oct-chat' -and $parts.Id -eq $ModelId) { return $id }
    }
    $encoded = [Uri]::EscapeDataString($ModelId)
    return "pi://model?provider=oct-chat&id=$encoded"
}

function Find-PiAssistantId {
    # Startup seeds the Pi 主助手 and binds it to Pi in the background task that runs after
    # runtime discovery, i.e. after the Host already answers requests
    # (crates/rovai-core/src/application.rs:21905-21913, :3717-3789). members.list only
    # reports already bound members (:3797-3808), so one read is a race: poll until the
    # binding lands, and only then fall back to creating a member.
    $found = Wait-Until -TimeoutSeconds 90 -IntervalMilliseconds 1500 -Probe {
        try { $members = @(Invoke-CoreRequest 'members.list' ([ordered]@{})) }
        catch { $members = @() }
        foreach ($member in $members) {
            if (-not $member) { continue }
            $configuration = Get-Value $member 'runtimeConfiguration'
            if ([string](Get-Value $configuration 'adapterKind') -ne 'pi') { continue }
            return [string](Get-Value $member 'agentId')
        }
        return $null
    }
    return $found
}

function New-PiAssistant {
    # The personal onboarding/assistant editor creates a profile with members.create and the
    # plain CreateAgentProfileCommand shape, then configures the runtime separately
    # (apps/desktop/src/renderer/src/loom-native/assistant-service.ts:526-562;
    # apps/desktop/src/renderer/src/onboarding-provisioning.ts:132-142;
    # crates/rovai-core/src/agent_profile.rs:978-990, :2835-2941).
    $created = Invoke-CoreRequest 'members.create' ([ordered]@{
            commandId = (New-CommandId)
            command = [ordered]@{
                displayName = 'LOOM Windows acceptance Pi assistant'
                avatarRef = $null
                teamRole = 'Windows real-install acceptance runner'
                professionalResponsibilities = 'Run the real-install acceptance conversation on the oct-chat Pi model only.'
                personalityTraits = @('precise', 'concise')
                workingPrinciples = 'Answer only what is asked and never claim unverified results.'
                growthTopic = ''
            }
        })
    $status = [string](Get-Value $created 'status')
    $agentId = [string](Get-Value (Get-Value $created 'payload') 'agentId')
    if ($status -ne 'applied' -or -not $agentId) {
        throw "members.create for the Pi assistant was not applied: $status"
    }
    return $agentId
}

function Find-RuntimeInstallation([string]$AdapterKind, [switch]$ReadyOnly) {
    foreach ($item in @(Invoke-CoreRequest 'runtime.installations.list' ([ordered]@{}))) {
        if ([string](Get-Value $item 'adapterKind') -ne $AdapterKind) { continue }
        if ($ReadyOnly -and [string](Get-Value (Get-Value $item 'snapshot') 'probeStatus') -ne 'ready') { continue }
        return $item
    }
    return $null
}

# --------------------------------------------------------------------------------------
# runtime selection acceptance
# (RUNTIME_SELECTION / RUNTIME_SELECTION_PI_DSH / RUNTIME_SELECTION_CLAUDE
#  + RUNTIME_SELECTION_CLAUDE_ADMISSION / RUNTIME_SELECTION_CLAUDE_PRODUCT_CHECK)
#
# `runtime.installations.list` is not an adapter list: it only holds installations the
# Runtime search environment discovered (crates/rovai-core/src/application.rs:10979-10987),
# and the whole list is filtered by this process's LOOM_ENABLED_RUNTIMES allow list
# (crates/rovai-core/src/runtime_selection.rs:82-141,
# crates/rovai-core/src/application.rs:2674-2691). So a selected Runtime that no probe found
# is simply absent, which is exactly what the two rows below assert: the set of adapterKind
# ids is compared, never the order and never a minimal subset.
# --------------------------------------------------------------------------------------

function ConvertTo-KindArray($Items) {
    # Materializes "a collection of adapterKind strings" into a flat string[] under PS 5.1.
    #
    # The bug this replaces: producers returned `, $array` (the unary comma that stops
    # PowerShell from unrolling an array on return) while every caller wrapped the result in
    # @() again. The double wrap left a ONE-element array whose single element was the real
    # string[] / object[], so `.Count` was 1 and `[string]$_` rendered the type name instead
    # of the content. That is exactly how acceptance 46192282768 reported
    # `System.Object[]` (installation.json runtimes) and `System.String[]` / `<empty>`
    # (runtime.installations.list adapterKind) while the instance was actually correct.
    #
    # The normalization is idempotent and shape-agnostic: it flattens nested arrays to any
    # depth (so it repairs either calling convention), drops nulls and empty strings, and
    # emits real adapterKind strings. It treats a value as a nested collection only when it
    # is IEnumerable and NOT a PSCustomObject/dictionary, so a JSON object that slipped in
    # is stringified from its real value instead of being exploded key by key.
    $flat = New-Object 'Collections.Generic.List[string]'
    $pending = New-Object 'Collections.Stack'
    if ($null -ne $Items) { $pending.Push($Items) }
    while ($pending.Count -gt 0) {
        $current = $pending.Pop()
        if ($null -eq $current) { continue }
        if ($current -is [string]) {
            if ($current) { $flat.Add($current) }
            continue
        }
        if ($current -is [Collections.IEnumerable] -and -not ($current -is [Collections.IDictionary]) -and
            -not ($current -is [Management.Automation.PSCustomObject])) {
            # Push in reverse so the original list order is preserved on the stack pop.
            $children = @($current)
            for ($index = $children.Count - 1; $index -ge 0; $index--) { $pending.Push($children[$index]) }
            continue
        }
        $kind = [string]$current
        if ($kind) { $flat.Add($kind) }
    }
    # Plain output, no unary comma and no -NoEnumerate: the array unrolls into the pipeline,
    # so every caller's `@(ConvertTo-KindArray ...)` re-materializes it as a flat string[] of
    # real adapterKind values. (`, $array` here used to be re-wrapped by `@()` into a
    # one-element array holding the whole array, the exact System.Object[] / System.String[]
    # shape from acceptance 46192282768.) Empty returns nothing, which `@()` turns into an
    # empty array; a single value returns one string, which `@()` turns into a string[1].
    $flat.ToArray()
}

function Get-AdListView($Items) {
    # One adapterKind string per installation, in list order, for report/evidence. The list
    # endpoint may answer a bare array or an envelope; both shapes are accepted so the row
    # never passes or fails on the transport shape instead of on the content.
    $raw = $Items
    if ($null -eq $raw) { return }
    $wrapped = Get-Value $raw 'installations'
    if ($null -ne $wrapped) { $raw = $wrapped }
    # Extract adapterKind per installation object FIRST, then flatten. ConvertTo-KindArray
    # only flattens/cleans strings: a PSCustomObject is not IEnumerable, so handing the raw
    # objects to it would [string] them into '@{adapterKind=pi}'. `return , $array` (the old
    # shape) was in turn re-wrapped by the caller's @() into a one-element array holding the
    # whole array, which is why the row reported System.String[] instead of the set.
    $kinds = New-Object 'Collections.Generic.List[string]'
    foreach ($item in @($raw)) {
        if ($null -eq $item) { continue }
        foreach ($kind in (ConvertTo-KindArray (Get-Value $item 'adapterKind'))) {
            if ($kind) { $kinds.Add($kind) }
        }
    }
    $kinds.ToArray()
}

function Format-KindSet($Kinds) {
    # ConvertTo-KindArray first: a plain pipeline over a nested array would stringify the
    # inner array as `System.Object[]`/`System.String[]` instead of listing its members, so
    # the report must be built from the same flattened view the judge compares.
    $sorted = @((ConvertTo-KindArray $Kinds) | Sort-Object)
    if ($sorted.Count -eq 0) { return '<empty>' }
    return ($sorted -join ', ')
}

function Test-SameKindSet($Expected, $Actual) {
    # Set equality, order-insensitive and duplicate-sensitive: a repeated adapterKind is a
    # defect the list must never report, so it is reported as a difference. Both sides go
    # through ConvertTo-KindArray so a nested (double-wrapped) value is flattened to its real
    # adapterKind members instead of being compared as one stringified array.
    $expectedList = @(ConvertTo-KindArray $Expected)
    $actualList = @(ConvertTo-KindArray $Actual)
    $expectedSet = @($expectedList | Sort-Object -Unique)
    $actualSet = @($actualList | Sort-Object -Unique)
    if ($expectedSet.Count -ne $actualSet.Count) { return $false }
    if ($actualList.Count -ne $actualSet.Count) { return $false }
    for ($index = 0; $index -lt $expectedSet.Count; $index++) {
        if ($expectedSet[$index] -cne $actualSet[$index]) { return $false }
    }
    return $true
}

function Get-SavedRuntimeSelection([string]$InstallDirectory) {
    # The normalized array the installer wrote; the launcher exports it as
    # LOOM_ENABLED_RUNTIMES on every Start (scripts/manage-loom-personal.ps1:134-161,
    # :519-529, :616-626).
    $statePath = Join-Path $InstallDirectory 'installation.json'
    if (-not (Test-Path -LiteralPath $statePath -PathType Leaf)) {
        throw "installation.json is missing from $InstallDirectory."
    }
    $state = [IO.File]::ReadAllText($statePath) | ConvertFrom-Json
    $saved = Get-Value $state 'runtimes'
    if ($null -eq $saved) { return }
    # ConvertTo-KindArray, not `, @(@($saved) | ...)`: the latter returned a one-element
    # array holding the whole object[] under PS 5.1, which rendered as `System.Object[]` in
    # the RUNTIME_SELECTION evidence of acceptance 46192282768.
    ConvertTo-KindArray $saved
}

# --------------------------------------------------------------------------------------
# runtime.installations.list discovery settle
#
# Core publishes an installation only after an ASYNCHRONOUS discovery round
# (crates/rovai-core/src/application.rs:3954-4222, started at :22056/:32478 after the
# `core_ready` frame): `runtime.installations.list` itself (:10979-10987) only reads what
# that round has already committed, so right after start it legitimately answers a PREFIX
# of the selected Runtimes - typically only `pi`, which ships inside the package and whose
# entry verification finishes first - until the slower workers (deepseek-harness,
# claude-code-cli) publish. The default instance is measured minutes later and usually
# hides this; an isolated instance that is started, logged into and read immediately hits
# the race every time (the RUNTIME_SELECTION_PI_DSH failure: installation.json correctly
# recorded pi+deepseek-harness while the first read answered `pi` only).
#
# The wait below is bounded and expectation-driven: it only ever waits for the EXPECTED
# adapterKind set to appear and then to be re-read unchanged. It never waits for "some",
# "non-empty" or "a stable prefix" set, so it cannot turn a genuinely wrong selection into
# a pass - when the budget is spent the LAST observation is returned and the ordinary exact
# set judge reports it as a FAIL with the real missing/unexpected sides.
# --------------------------------------------------------------------------------------

$script:InstallationListPollSeconds = 2
$script:InstallationListSettleReads = 2

function Get-InstallationList([string]$ResultId, [int]$Attempts, [string[]]$ExpectedKinds,
    [switch]$AllowEmpty) {
    # - Attempts is the bounded budget, expressed in reads spaced
    #   $script:InstallationListPollSeconds apart (never an unbounded loop).
    # - ExpectedKinds is the ONLY thing that can end the wait early: the observed set must
    #   equal it, and (settle) must still equal it on the next read. A list that equals the
    #   expectation and then loses an entry keeps polling until the budget is spent, and the
    #   unstable observation is judged (a FAIL).
    # - A failed request is retried inside the budget but never swallowed: if every read
    #   throws, the last failure is rethrown so the caller reports a REQUEST failure.
    # - AllowEmpty is for RUNTIME_SELECTION_CLAUDE_MISSING, where an empty / claude-less
    #   list is the EXPECTED answer rather than a stalled discovery. There the expectation
    #   is deliberately NOT waited for (an entry that must not appear is not an entry to
    #   wait on): the budget is shortened to a couple of reads so a slow first discovery
    #   round still gets its chance, and what was read is returned for the soft judge.
    if ($Attempts -lt 1) { $Attempts = 1 }
    $expected = @(ConvertTo-KindArray $ExpectedKinds)
    $waitForExpected = -not $AllowEmpty -and $null -ne $ExpectedKinds
    if ($AllowEmpty -and $Attempts -gt 3) { $Attempts = 3 }
    $kinds = @()
    $previous = $null
    $failure = $null
    $matchedReads = 0
    $reads = 0
    for ($attempt = 1; $attempt -le $Attempts; $attempt++) {
        try {
            $kinds = @(ConvertTo-KindArray (Get-AdListView (Invoke-CoreRequest 'runtime.installations.list' ([ordered]@{}))))
            $failure = $null
            $reads++
        } catch {
            # Keep the last observation and the failure, and retry: a discovery round that
            # holds the database lock can fail one read without the selection being wrong.
            $failure = Hide-Secrets $_.Exception.Message
            $kinds = @()
            $matchedReads = 0
            $previous = $null
        }
        if (-not $failure) {
            if ($waitForExpected) {
                if (Test-SameKindSet $expected $kinds) {
                    $matchedReads++
                    # The expectation appeared; confirm it survives one more read so a
                    # mid-publish snapshot cannot be taken as the settled answer.
                    if ($matchedReads -ge $script:InstallationListSettleReads) {
                        return $kinds
                    }
                } else {
                    $matchedReads = 0
                }
            } elseif ($AllowEmpty) {
                # The missing-Claude group: any successful read is the answer, but give the
                # first discovery round a second chance when nothing has been published yet.
                if ($kinds.Count -gt 0 -or $null -ne $previous) { return $kinds }
            } else {
                # No expectation supplied (diagnostic call): settle on two consecutive
                # non-empty reads that agree, as before.
                if ($kinds.Count -gt 0 -and $null -ne $previous -and (Test-SameKindSet $previous $kinds)) {
                    return $kinds
                }
            }
            $previous = $kinds
        }
        if ($attempt -lt $Attempts) { Start-Sleep -Seconds $script:InstallationListPollSeconds }
    }
    if ($failure) {
        throw "runtime.installations.list for $ResultId failed after $reads read(s): $failure"
    }
    return $kinds
}

function Assert-RuntimeSelectionObserved([string]$ResultId, [int]$ListenPort, [string[]]$ExpectedKinds,
    [string[]]$ObservedKinds, [string]$Label, [string]$Provenance) {
    # The single judge both rows share: exact set equality against the expected adapterKind
    # ids, reported with the unexpected and the missing side spelled out.
    if (Test-SameKindSet $ExpectedKinds $ObservedKinds) {
        Add-Result $ResultId 'PASS' ("{0} on port {1}: {2} runtime.installations.list reports exactly {3}." -f `
                $Label, $ListenPort, $Provenance, (Format-KindSet $ObservedKinds))
        return $true
    }
    # Both sides are flattened first: `-notcontains` over a nested value would compare the
    # whole inner array against each string and report every kind as both extra and missing.
    $observedList = @(ConvertTo-KindArray $ObservedKinds)
    $expectedList = @(ConvertTo-KindArray $ExpectedKinds)
    $extra = @($observedList | Where-Object { $expectedList -notcontains $_ })
    $missing = @($expectedList | Where-Object { $observedList -notcontains $_ })
    $sides = New-Object 'Collections.Generic.List[string]'
    if ($extra.Count -gt 0) { $sides.Add(('unexpected: ' + (Format-KindSet $extra))) }
    if ($missing.Count -gt 0) { $sides.Add(('missing: ' + (Format-KindSet $missing))) }
    $why = if ($sides.Count -gt 0) { $sides -join '; ' } else { 'the list repeats an adapterKind' }
    Add-Result $ResultId 'FAIL' ("{0} on port {1}: {2} runtime.installations.list reports {3}; expected exactly {4} ({5})." -f `
            $Label, $ListenPort, $Provenance, (Format-KindSet $ObservedKinds), (Format-KindSet $ExpectedKinds), $why)
    return $false
}

function Get-RuntimeAvailabilityRow($StatusPayload, [string]$RuntimeKind) {
    # runtime.status.get also answers runtimeAvailability[], one row per ENABLED Runtime kind
    # (crates/rovai-core/src/application.rs:4978-5028). That row is where the product states
    # "missing"/"path_missing"/"found_uninspected" for a selected Runtime the search
    # environment did not find, so it is the honest place to look for an "unavailable"
    # expression when runtime.installations.list is empty.
    foreach ($row in @(Get-Value $StatusPayload 'runtimeAvailability')) {
        if ($null -eq $row) { continue }
        if ([string](Get-Value $row 'runtimeKind') -ceq $RuntimeKind) { return $row }
    }
    return $null
}

function Assert-RuntimeSelectionUnavailable([string]$ResultId, [int]$ListenPort, [string]$RuntimeSelection,
    [string[]]$ObservedKinds, [string]$Label, [string]$Provenance, $Evidence) {
    # RUNTIME_SELECTION_CLAUDE_MISSING's judge. The 06:00 decision: this group asks only that
    # `-Runtimes claude` on a machine WITHOUT a claude CLI does not make
    # runtime.installations.list error. The request has already succeeded by the time this
    # runs (the caller FAILs only when it throws).
    #
    #   * claude-code-cli still listed  -> PASS, but the case cannot be shown on this runner
    #     (something on PATH or a known location still provides a claude CLI). The detail says
    #     so, and the evidence records it, so nobody reads a green row as a missing-CLI proof.
    #   * claude-code-cli absent/empty   -> PASS with the product follow-up: the list simply
    #     has no entry and, if runtimeAvailability does not express it either, the UI should
    #     tell the user to install Claude Code. That gap is a follow-up, NOT a FAIL of this
    #     order (06:00 decision); only a failing request would be a FAIL.
    $observedList = @(ConvertTo-KindArray $ObservedKinds)
    $claudeKind = 'claude-code-cli'
    $claudeListed = $observedList -contains $claudeKind
    $followUp = 'PRODUCT FOLLOW-UP recorded per the 06:00 decision (PASS, not a FAIL): the install succeeded and runtime.installations.list answered without error, but it carries no entry for claude-code-cli and no "unavailable" / "not installed" expression. Product item for a later change: the UI should tell the user to install Claude Code.'
    $availability = $null
    $availabilityStatus = $null
    $availabilityDiagnostic = $null
    $availabilityReadFailure = $null
    try {
        $statusPayload = Invoke-CoreRequest 'runtime.status.get' ([ordered]@{}) 120
        $availability = Get-RuntimeAvailabilityRow $statusPayload $claudeKind
        if ($availability) {
            $availabilityStatus = [string](Get-Value $availability 'status')
            $availabilityDiagnostic = [string](Get-Value $availability 'diagnosticCode')
            if (-not $availabilityDiagnostic) {
                $availabilityDiagnostic = [string](Get-Value (Get-Value $availability 'discovery') 'diagnosticCode')
            }
        }
    } catch {
        # The status read is extra evidence, never the gate (the gate is the list request,
        # which already succeeded). A failure here is recorded, not turned into a FAIL.
        $availabilityReadFailure = Hide-Secrets $_.Exception.Message
    }
    # Only these runtimeAvailability statuses actually say "this Runtime cannot be reached"
    # (crates/rovai-core/src/application.rs:21152-21188): `missing`, `path_missing` and the
    # policy `disabled`. `detecting`/`checking` are transient and `found_uninspected` means
    # the executable WAS found, so none of those count as an expression of the gap.
    $availabilityExpressesMissing = $availabilityStatus -and
        @('missing', 'path_missing', 'disabled') -contains $availabilityStatus
    if ($Evidence) {
        $Evidence['runtimeAvailabilityRow'] = [ordered]@{
            runtimeKind = $claudeKind
            present = [bool]$availability
            status = $availabilityStatus
            diagnosticCode = $availabilityDiagnostic
            expressesMissing = [bool]$availabilityExpressesMissing
            readFailure = $availabilityReadFailure
        }
        $Evidence['claudeKindListed'] = [bool]$claudeListed
    }
    if ($claudeListed) {
        Add-Result $ResultId 'PASS' ("{0} on port {1}: {2} runtime.installations.list answered {3} (request succeeded), but claude-code-cli IS still listed, so a machine with a reachable claude CLI cannot demonstrate the missing case; nothing failed and the request contract (list must not error) holds." -f `
                $Label, $ListenPort, $Provenance, (Format-KindSet $observedList))
        return $true
    }
    $reportedStatus = $availabilityStatus
    if (-not $reportedStatus) { $reportedStatus = '<empty>' }
    $reportedDiagnostic = $availabilityDiagnostic
    if (-not $reportedDiagnostic) { $reportedDiagnostic = '<none>' }
    $statusDetail = if ($availabilityReadFailure) {
        "runtime.status.get could not be read ({0})" -f $availabilityReadFailure
    } elseif (-not $availability) {
        'runtime.status.get reports no runtimeAvailability row for claude-code-cli'
    } else {
        "runtime.status.get reports runtimeAvailability status={0} diagnosticCode={1}" -f $reportedStatus, $reportedDiagnostic
    }
    if ($availabilityExpressesMissing) {
        Add-Result $ResultId 'PASS' ("{0} on port {1}: {2} runtime.installations.list answered {3} (request succeeded, no error) and {4}, i.e. the product DOES express the missing Claude CLI; the follow-up (the UI should still prompt the user to install Claude Code) stays open as a product item, not a FAIL." -f `
                $Label, $ListenPort, $Provenance, (Format-KindSet $observedList), $statusDetail)
        return $true
    }
    Add-Result $ResultId 'PASS' ("{0} on port {1}: {2} runtime.installations.list answered {3} (request succeeded, no error); {4}. {5}" -f `
            $Label, $ListenPort, $Provenance, (Format-KindSet $observedList), $statusDetail, $followUp)
    return $true
}

# --------------------------------------------------------------------------------------
# The four runtime-selection groups
# --------------------------------------------------------------------------------------
#
# Group 1 (RUNTIME_SELECTION) measures the primary instance this run installed with no
# -Runtimes, i.e. the installer's all-four default, with the fake codex/claude stubs on
# PATH (the runner ships neither CLI). Groups 2, 3 and 4 are independent, short-lived
# instances built by the ONE helper below so their install/start/login/stop and their
# cleanup can never drift apart. Each isolated group:
#   * installs with its own -Runtimes value into its own directory on its own port,
#   * launches through its own Start-Loom.cmd with the inherited Claude opt-in stripped,
#   * logs in with its own server-token and measures only runtime.installations.list (plus,
#     for Claude, the admission read-back, and for the missing-Claude group the
#     runtimeAvailability row); the read waits inside a bounded budget for that group's own
#     expected adapterKind set to appear and settle before it is judged,
#   * is stopped through the same exact-tree taskkill and then has its directories removed,
#     whether it passed, failed or threw.
# A group that cannot install, start, log in or measure is a FAIL, never a SKIP.

function Invoke-RuntimeSelectionCheck {
    # A. The default install (no -Runtimes) this run already installed and started must
    # report exactly the four shipped Runtimes. The primary instance is under test here, so
    # the request origin stays on $Port and no second instance is involved.
    $defaultExpected = @('codex-cli', 'pi', 'deepseek-harness', 'claude-code-cli')
    $label = 'default all-four install'
    Use-RequestOrigin $script:Origin
    $savedRuntimes = @()
    $observed = @()
    try {
        $savedRuntimes = @(ConvertTo-KindArray (Get-SavedRuntimeSelection $script:InstallDirectory))
        # The default instance was started by this run too, so it gets the same bounded
        # wait for its own expected set (codex-cli/pi/deepseek-harness/claude-code-cli).
        $observed = @(ConvertTo-KindArray (Get-InstallationList 'RUNTIME_SELECTION' 15 $defaultExpected))
    } catch {
        Add-Result 'RUNTIME_SELECTION' 'FAIL' (Hide-Secrets ("{0} on port {1}: {2}" -f $label, $Port, $_.Exception.Message))
        return
    } finally {
        $script:Evidence['runtimeSelectionDefault'] = [ordered]@{
            installerArguments = @('-Action', 'Install', '(no -Runtimes: installer all-four default)')
            installDirectory = $script:InstallDirectory
            dataDirectory = $script:DataDirectory
            port = $Port
            installationJsonRuntimes = $savedRuntimes
            runtimeInstallationsList = $observed
            expectedAdapterKinds = $defaultExpected
        }
    }
    if (-not (Test-SameKindSet $defaultExpected $savedRuntimes)) {
        Add-Result 'RUNTIME_SELECTION' 'FAIL' ("{0} on port {1}: installation.json records {2}, and a default install must record exactly {3}." -f `
                $label, $Port, (Format-KindSet $savedRuntimes), (Format-KindSet $defaultExpected))
        return
    }
    [void](Assert-RuntimeSelectionObserved 'RUNTIME_SELECTION' $Port $defaultExpected $observed $label `
            'installed without -Runtimes;')
}


function Invoke-IsolatedRuntimeSelection {
    <#
        Runs one isolated install/start/measure/stop cycle.

        - RuntimeSelection is the installer's own -Runtimes argument.
        - ExpectedKinds is the exact adapterKind set runtime.installations.list must report.
        - AdditionalCheck is an optional scriptblock invoked after the list has been judged;
          it receives the group evidence and must report its own rows with Add-Result.
        - The list read itself waits (bounded, inside Get-InstallationList) for ExpectedKinds
          to appear and stabilise before it is judged, so a start-relative discovery race is
          absorbed instead of being reported as a wrong selection. Nothing about the judged
          criterion changes: the row still requires exact set equality, and a spent budget is
          still a FAIL carrying the last observation.
        - UseFakeCli prepends the fake codex/claude stub directory to PATH for the install,
          the start and the measure of THIS instance, and restores the previous PATH in the
          finally block. Only the instances that need a fake CLI ask for it.
        - AssertListUnavailable switches the list judgement from "exactly ExpectedKinds" to
          the RUNTIME_SELECTION_CLAUDE_MISSING contract: the request must SUCCEED, and an
          empty / claude-less list is a PASS with the product follow-up in the detail
          instead of a FAIL. Only a request that errors is a FAIL.
        - SearchPath, when given, replaces PATH for this whole group (install, start and
          measure) and is restored afterwards; that is how the missing-Claude group runs
          with no claude/codex executable reachable. The directories it dropped are
          recorded in the evidence.
        The returned value says whether the whole group passed, so the caller's finally
        block can add a summary FAIL only when a failure was not already reported.
    #>
    param(
        [string]$ResultId,
        [string]$Label,
        [string]$RuntimeSelection,
        [int]$ListenPort,
        [string[]]$ExpectedKinds,
        [string]$InstallDirectory,
        [string]$DataDirectory,
        [string]$LogDirectory,
        [string]$LogPrefix,
        [string]$EvidenceKey,
        [scriptblock]$AdditionalCheck = $null,
        [switch]$UseFakeCli,
        [switch]$AssertListUnavailable,
        [hashtable]$SearchPath = $null
    )
    $origin = "http://127.0.0.1:$ListenPort"
    $evidence = [ordered]@{
        installerArguments = @('Install', '-Runtimes', $RuntimeSelection)
        installDirectory = $InstallDirectory
        dataDirectory = $DataDirectory
        port = $ListenPort
        installationJsonRuntimes = @()
        runtimeInstallationsList = @()
        expectedAdapterKinds = @($ExpectedKinds)
        claudeRuntimeEnvironmentStripped = $true
        fakeCliOnPath = [bool]$UseFakeCli
        fakeCliDirectory = if ($UseFakeCli) { $script:FakeCliPath } else { $null }
    }
    if ($SearchPath) {
        $evidence['searchPathDroppedDirectories'] = @($SearchPath['dropped'])
        $evidence['fakeCliOnPath'] = $false
    }
    $script:Evidence[$EvidenceKey] = $evidence
    $launcher = $null
    $groupOk = $false
    # PATH is saved BEFORE the scope is applied and restored in the finally block below, so
    # a throwing group can never leave the fake CLI (or a filtered PATH) behind for the rest
    # of the acceptance.
    $savedPath = [Environment]::GetEnvironmentVariable('PATH', 'Process')
    try {
        if ($UseFakeCli) {
            [void](Push-FakeCliPath)
            $evidence['pathPrepended'] = $script:FakeCliPath
        } elseif ($SearchPath) {
            [Environment]::SetEnvironmentVariable('PATH', [string]$SearchPath['path'], 'Process')
            Assert-NoFakeCliOnPath
        }
        try {
            $installed = Install-Package $InstallDirectory $DataDirectory $ListenPort $LogDirectory $RuntimeSelection
            $savedRuntimes = @($installed.runtimes)
        } catch {
            Add-Result $ResultId 'FAIL' ("{0} on port {1}: install failed: {2}" -f `
                    $Label, $ListenPort, (Hide-Secrets $_.Exception.Message))
            return $false
        }
        $savedRuntimes = @(ConvertTo-KindArray $savedRuntimes)
        $evidence['installationJsonRuntimes'] = $savedRuntimes
        if (-not (Test-SameKindSet $ExpectedKinds $savedRuntimes)) {
            Add-Result $ResultId 'FAIL' ("{0} on port {1}: install recorded {2} in installation.json; -Runtimes {3} must record exactly {4}." -f `
                    $Label, $ListenPort, (Format-KindSet $savedRuntimes), $RuntimeSelection, (Format-KindSet $ExpectedKinds))
            return $false
        }
        try {
            $launcher = Start-LoomConsole $InstallDirectory $LogDirectory $LogPrefix
            $listener = Wait-ServerReady $launcher $ListenPort $InstallDirectory
            $administratorToken = Get-AdministratorToken $DataDirectory
            $session = Connect-Administrator $origin $administratorToken
        } catch {
            Add-Result $ResultId 'FAIL' ("{0} on port {1}: {2}" -f `
                    $Label, $ListenPort, (Hide-Secrets $_.Exception.Message))
            return $false
        }
        $evidence['listener'] = $listener
        # The isolated instance is measured through the same Core request helper; only the
        # origin and the session token change, and both are restored immediately after, so
        # no later row can accidentally talk to the wrong instance.
        $primarySession = $script:SessionToken
        $observed = @()
        $listed = $false
        try {
            Use-RequestOrigin $origin
            $script:SessionToken = $session
            $provenance = "installed with -Runtimes {0}, started through its own Start-Loom.cmd and logged in;" -f $RuntimeSelection
            if ($AssertListUnavailable) {
                # The REQUEST must succeed here. An empty or claude-less list is judged by
                # Assert-RuntimeSelectionUnavailable, and only a failing request is a FAIL.
                try {
                    $observed = @(ConvertTo-KindArray (Get-InstallationList $ResultId 15 -AllowEmpty))
                } catch {
                    Add-Result $ResultId 'FAIL' ("{0} on port {1}: runtime.installations.list failed as a REQUEST: {2}" -f `
                            $Label, $ListenPort, (Hide-Secrets $_.Exception.Message))
                    return $false
                }
                $evidence['runtimeInstallationsList'] = $observed
                $listed = Assert-RuntimeSelectionUnavailable $ResultId $ListenPort $RuntimeSelection `
                    $observed $Label $provenance $evidence
            } else {
                try {
                    # ExpectedKinds is the bounded wait target: the isolated instance only
                    # leaves this loop once its own selection is fully published and stable
                    # (see the Get-InstallationList header). A timeout still returns the last
                    # observation, which the exact set judge below then FAILs.
                    $observed = @(ConvertTo-KindArray (Get-InstallationList $ResultId 15 $ExpectedKinds))
                } catch {
                    Add-Result $ResultId 'FAIL' ("{0} on port {1}: {2}" -f `
                            $Label, $ListenPort, (Hide-Secrets $_.Exception.Message))
                    return $false
                }
                $evidence['runtimeInstallationsList'] = $observed
                $listed = Assert-RuntimeSelectionObserved $ResultId $ListenPort $ExpectedKinds $observed `
                    $Label $provenance
            }
            if (-not $listed) {
                $groupOk = $false
            } elseif ($AdditionalCheck) {
                $groupOk = [bool](& $AdditionalCheck $evidence)
            } else {
                $groupOk = $true
            }
        } finally {
            $script:SessionToken = $primarySession
            Use-RequestOrigin $script:Origin
        }
        return $groupOk
    } finally {
        # Always: restore PATH FIRST (so no teardown step inherits the stub or the filtered
        # PATH), then stop the exact tree (the listener must be gone before the files are
        # touched), then remove the group's own install/data/log directories so a rerun
        # starts from a clean root and no leaked instance can answer for a later acceptance.
        [Environment]::SetEnvironmentVariable('PATH', [string]$savedPath, 'Process')
        Use-RequestOrigin $script:Origin
        $stopId = $ResultId + '_STOP'
        try {
            $stopped = Stop-LoomConsole $launcher $ListenPort $stopId
        } catch {
            Add-Result $stopId 'FAIL' (Hide-Secrets $_.Exception.Message)
            $stopped = $false
        }
        try {
            $removed = Remove-IsolatedRuntimeSelectionDirectories $ResultId $Label $InstallDirectory $DataDirectory `
                $LogDirectory $ListenPort
        } catch {
            Add-Result ($ResultId + '_CLEANUP') 'FAIL' (Hide-Secrets $_.Exception.Message)
            $removed = $false
        }
        # A failure to release the port or to remove the group's directories is already
        # reported by the two calls above; nothing else is needed here, and a failed group
        # is already a FAIL through its own rows.
        $null = $stopped, $removed
    }
}

function Remove-IsolatedRuntimeSelectionDirectories([string]$ResultId, [string]$Label,
    [string]$InstallDirectory, [string]$DataDirectory, [string]$LogDirectory, [int]$ListenPort) {
    # The group owns everything it created: (install, data) are removed by their parent
    # selection root, and the log directory is kept only for the report. Removal runs only
    # after the listener is gone, and a directory that survives the removal is a FAIL: a
    # left-behind root is exactly what would make the next run's readiness check pass
    # against the wrong build (Assert-ShortWorkRoot refuses to reuse it).
    $ok = $true
    foreach ($target in @($InstallDirectory, $DataDirectory)) {
        if (-not $target) { continue }
        if (-not [IO.Directory]::Exists($target)) { continue }
        try {
            [IO.Directory]::Delete($target, $true)
        } catch {
            Add-Result ($ResultId + '_CLEANUP') 'FAIL' ("{0}: could not remove {1}: {2}" -f `
                    $Label, $target, (Hide-Secrets $_.Exception.Message))
            $ok = $false
        }
        if ([IO.Directory]::Exists($target)) {
            Add-Result ($ResultId + '_CLEANUP') 'FAIL' ("{0}: {1} still exists after cleanup" -f $Label, $target)
            $ok = $false
        }
    }
    if ($LogDirectory -and [IO.Directory]::Exists($LogDirectory)) {
        # The log directory is reported, not deleted: it is the only forensic trace of a
        # failed isolated install, and it holds no instance state.
        Add-Result ($ResultId + '_CLEANUP') 'PASS' ("{0}: port {1} released and instance directories removed; logs kept in {2}" -f `
                $Label, $ListenPort, $LogDirectory)
    } elseif ($ok) {
        Add-Result ($ResultId + '_CLEANUP') 'PASS' ("{0}: port {1} released and instance directories removed" -f $Label, $ListenPort)
    }
    return $ok
}

function Get-PlatformAdmissionRow($StatusPayload, [string]$RuntimeKind) {
    # runtime.status.get answers {hostPlatform, runtimePlatformAdmission[], ...}
    # (crates/rovai-core/src/application.rs:4969-5035). The row that counts is the one for
    # the reported host platform and the asked RuntimeKind, exactly like the renderer picks
    # it (apps/desktop/src/renderer/src/runtime-status.ts:138-145).
    $hostPlatform = [string](Get-Value $StatusPayload 'hostPlatform')
    $admissions = @(Get-Value $StatusPayload 'runtimePlatformAdmission')
    if (-not $hostPlatform) { throw 'runtime.status.get reported no hostPlatform; the admission row cannot be attributed.' }
    if ($admissions.Count -eq 0) { throw 'runtime.status.get reported no runtimePlatformAdmission rows.' }
    foreach ($row in $admissions) {
        if ([string](Get-Value $row 'runtimeKind') -ceq $RuntimeKind -and
            [string](Get-Value $row 'platform') -ceq $hostPlatform) {
            return $row
        }
    }
    return $null
}

function Test-AdmissionAllowsUse($Row) {
    # The product's own predicate: only qualified and preview allow Runtime use
    # (crates/rovai-core/src/runtime_platform_admission.rs:218-223 and
    # apps/desktop/src/renderer/src/runtime-status.ts:149-153). Anything else — including
    # the `disabled` + runtime_disabled_by_policy answer of the un-opted-in policy — denies.
    $status = [string](Get-Value $Row 'status')
    return ($status -ceq 'qualified' -or $status -ceq 'preview')
}

function Assert-ClaudeAdmissionReleased($Evidence) {
    # Group 3's extra judge. Per the 06:00 decision the Claude admission has exactly ONE
    # gate, read back from the instance itself:
    #   runtime.status.get must report a runtimePlatformAdmission row for claude-code-cli on
    #   the host platform whose status allows Runtime use (`qualified`/`preview`).
    # A probe that is not ready and a model that is not installed are NOT required: the
    # instance runs on a fake claude CLI that only answers `--version`.
    # The runtime.product.check answer is still collected, but it is ADVISORY only (its own
    # row, never a FAIL and never part of this function's result): a stub CLI cannot be
    # expected to satisfy the product's own probe.
    # Everything here is an observation: nothing launches a probe on its own, writes probe
    # state or sets LOOM_CLAUDE_RUNTIME_ENABLED. If the instance had not been opted in by the
    # installer, the admission row is `disabled`/`runtime_disabled_by_policy` and this
    # FAILS, which is exactly the case a real regression would produce.
    $ok = $true
    $row = $null
    try {
        $statusPayload = Invoke-CoreRequest 'runtime.status.get' ([ordered]@{}) 180
        $row = Get-PlatformAdmissionRow $statusPayload 'claude-code-cli'
        $hostPlatform = [string](Get-Value $statusPayload 'hostPlatform')
        $Evidence['hostPlatform'] = $hostPlatform
        if (-not $row) {
            Add-Result 'RUNTIME_SELECTION_CLAUDE_ADMISSION' 'FAIL' ("the claude-code-cli instance reports no runtimePlatformAdmission row for {0}; the admission is unknown." -f $hostPlatform)
            $ok = $false
        } elseif (-not (Test-AdmissionAllowsUse $row)) {
            Add-Result 'RUNTIME_SELECTION_CLAUDE_ADMISSION' 'FAIL' ("claude-code-cli is listed but not admitted on {0}: status={1} reasonCode={2}; expected qualified or preview, so a selection without the installer's opt-in is a FAIL." -f `
                    $hostPlatform, [string](Get-Value $row 'status'), [string](Get-Value $row 'reasonCode'))
            $ok = $false
        } else {
            Add-Result 'RUNTIME_SELECTION_CLAUDE_ADMISSION' 'PASS' ("claude-code-cli is admitted on {0}: status={1} reasonCode={2} evidenceRevision={3}; no probe-ready and no model requirement is applied." -f `
                    $hostPlatform, [string](Get-Value $row 'status'), [string](Get-Value $row 'reasonCode'), [string](Get-Value $row 'evidenceRevision'))
        }
        $Evidence['platformAdmission'] = [ordered]@{
            hostPlatform = $hostPlatform
            runtimeKind = [string](Get-Value $row 'runtimeKind')
            platform = [string](Get-Value $row 'platform')
            status = [string](Get-Value $row 'status')
            reasonCode = [string](Get-Value $row 'reasonCode')
            evidenceRevision = [string](Get-Value $row 'evidenceRevision')
            allowsRuntimeUse = [bool](Test-AdmissionAllowsUse $row)
            gate = 'runtime.status.get runtimePlatformAdmission (qualified|preview)'
        }
    } catch {
        Add-Result 'RUNTIME_SELECTION_CLAUDE_ADMISSION' 'FAIL' ("runtime.status.get failed on the claude-code-cli instance: {0}" -f `
                (Hide-Secrets $_.Exception.Message))
        $ok = $false
    }
    # ADVISORY ONLY: recorded, never gated (see the comment at the top of this function).
    $check = $null
    $advisory = $null
    try {
        $check = Invoke-CoreRequest 'runtime.product.check' ([ordered]@{ runtimeKind = 'claude-code-cli' }) 300
        $advisory = "runtime.product.check answered completed={0} ready={1} outcome={2}" -f `
            [bool](Get-Value $check 'completed'), [bool](Get-Value $check 'ready'), [string](Get-Value $check 'outcome')
        $Evidence['productCheck'] = [ordered]@{
            runtimeKind = [string](Get-Value $check 'runtimeKind')
            completed = [bool](Get-Value $check 'completed')
            ready = [bool](Get-Value $check 'ready')
            outcome = [string](Get-Value $check 'outcome')
            status = [string](Get-Value $check 'status')
            gate = 'advisory only: the 06:00 decision judges the Claude admission on runtime.status.get and does not require a ready probe on the fake CLI'
        }
    } catch {
        $advisory = "runtime.product.check could not be observed ({0})" -f (Hide-Secrets $_.Exception.Message)
        $Evidence['productCheck'] = [ordered]@{
            runtimeKind = 'claude-code-cli'
            completed = $false
            ready = $false
            outcome = 'not observed'
            status = 'not observed'
            readFailure = $advisory
            gate = 'advisory only: the 06:00 decision judges the Claude admission on runtime.status.get and does not require a ready probe on the fake CLI'
        }
    }
    Add-Result 'RUNTIME_SELECTION_CLAUDE_PRODUCT_CHECK' 'PASS' ("{0}; ADVISORY only, not a gate: the Claude admission is judged by runtime.status.get runtimePlatformAdmission (qualified|preview), so a probe that cannot reach ready on the fake claude CLI does not fail this order." -f $advisory)
    return $ok
}

function Invoke-RuntimeSelectionPiDshCheck {
    # B. `-Runtimes pi,dsh` in a second, fully isolated instance. pi,dsh are the
    # installer's own aliases for pi and deepseek-harness
    # (scripts/manage-loom-personal.ps1:28-49), and the installer normalizes them to the
    # canonical pair before writing installation.json (:65-95,:519-529). No credential, no
    # model, no member and no Mission are involved: the group only installs, starts, logs
    # in, reads runtime.installations.list and stops. The helper stops and cleans this
    # instance itself, before the primary instance is stopped.
    # This group needs NO fake CLI (pi and deepseek-harness ship inside the package), so it
    # deliberately runs without -UseFakeCli: the stub directory is not on its PATH.
    [void](Invoke-IsolatedRuntimeSelection -ResultId 'RUNTIME_SELECTION_PI_DSH' `
            -Label 'isolated -Runtimes pi,dsh install' -RuntimeSelection 'pi,dsh' `
            -ListenPort $RuntimeSelectionPort -ExpectedKinds @('pi', 'deepseek-harness') `
            -InstallDirectory $script:SelectionInstallDirectory -DataDirectory $script:SelectionDataDirectory `
            -LogDirectory $script:Paths['selLogs'] -LogPrefix 'sel-server' `
            -EvidenceKey 'runtimeSelectionPiDsh')
}

function Invoke-RuntimeSelectionClaudeCheck {
    # C. `-Runtimes claude` in a THIRD, fully isolated instance (its own port, install,
    # data and log directories). claude is the installer's alias for claude-code-cli
    # (scripts/manage-loom-personal.ps1:30). Two things are required, and both are read
    # back from the instance, never assumed:
    #   1. runtime.installations.list reports exactly claude-code-cli;
    #   2. the Claude admission is released (Assert-ClaudeAdmissionReleased), i.e.
    #      runtime.status.get reports qualified/preview for claude-code-cli. A ready probe
    #      and an installed model are explicitly NOT required (06:00 decision).
    # -UseFakeCli puts the fake claude.cmd on PATH for this group only, because the runner
    # has no real Claude Code; the helper restores PATH in its own finally block.
    # The opt-in LOOM_CLAUDE_RUNTIME_ENABLED is NOT written here: the installer derives it
    # from the selection (Set-ClaudeRuntimeEnvironment), and the helper strips any value
    # inherited from the calling shell before the child starts.
    [void](Invoke-IsolatedRuntimeSelection -ResultId 'RUNTIME_SELECTION_CLAUDE' `
            -Label 'isolated -Runtimes claude install' -RuntimeSelection 'claude' `
            -ListenPort $ClaudeRuntimePort -ExpectedKinds @('claude-code-cli') `
            -InstallDirectory $script:ClaudeInstallDirectory -DataDirectory $script:ClaudeDataDirectory `
            -LogDirectory $script:Paths['selClaudeLogs'] -LogPrefix 'selclaude-server' `
            -EvidenceKey 'runtimeSelectionClaude' -UseFakeCli `
            -AdditionalCheck ${function:Assert-ClaudeAdmissionReleased})
}

function Invoke-RuntimeSelectionClaudeMissingCheck {
    # D. `-Runtimes claude` on a machine WITHOUT a claude CLI, in a FOURTH isolated instance
    # (its own port, install, data and log directories). The stub directory is NOT on PATH
    # here and every PATH entry that holds a real claude/codex executable is dropped
    # (New-MissingRuntimeSearchPath), so the instance really cannot find Claude Code.
    # The 06:00 decision fixes the expectation:
    #   * install, start, login and runtime.installations.list must all WORK - a request that
    #     errors is the only FAIL of this group (Assert-RuntimeSelectionUnavailable);
    #   * an empty / claude-less list is the documented product gap, recorded as PASS with
    #     the follow-up "the UI should tell the user to install Claude Code".
    # installation.json must still record exactly claude-code-cli: the SELECTION is what is
    # being installed, independently of what the machine has.
    $searchPath = New-MissingRuntimeSearchPath
    [void](Invoke-IsolatedRuntimeSelection -ResultId 'RUNTIME_SELECTION_CLAUDE_MISSING' `
            -Label 'isolated -Runtimes claude install without a claude CLI' -RuntimeSelection 'claude' `
            -ListenPort $ClaudeMissingPort -ExpectedKinds @('claude-code-cli') `
            -InstallDirectory $script:MissingClaudeInstallDirectory -DataDirectory $script:MissingClaudeDataDirectory `
            -LogDirectory $script:Paths['selMissingLogs'] -LogPrefix 'selmissing-server' `
            -EvidenceKey 'runtimeSelectionClaudeMissing' -AssertListUnavailable -SearchPath $searchPath)
}

function Select-MemberAndModel {
    # Fail fast on the credential and write the oct-chat provider catalog before any Pi
    # probe runs, so the runtime snapshot can report the model this acceptance needs. The
    # catalog is written after start: <data> only exists once the Host created it with its
    # protected DACL.
    [void](Set-PiOctChatGateway)
    $agentId = Find-PiAssistantId
    if (-not $agentId) {
        $agentId = New-PiAssistant
        Add-Result 'MEMBER_CREATE' 'PASS' "members.create created the Pi assistant $agentId"
    }
    $adapterKind = 'pi'

    # Freeze the member runtime BEFORE waiting for a probe. The startup binding and every
    # members.runtime.set are configuration changes, and a runtime check that finishes
    # afterwards is reported as Superseded: it publishes no ready installation snapshot
    # (crates/rovai-core/src/application.rs:2324-2342, :28570-28582). A wait that starts
    # before the set therefore never observes ready. The explicit model also replaces the
    # startup binding's runtime_default, so the conversation runs on oct-chat.
    $installation = Find-RuntimeInstallation $adapterKind
    if (-not $installation) {
        throw "runtime $adapterKind is not installed; the member runtime cannot be configured."
    }
    $permissions = Get-Value (Get-Value $installation 'memberRuntimeDefaults') 'permissions'
    if (-not $permissions) {
        throw "runtime $adapterKind reports no member runtime defaults; its permissions are unknown."
    }
    # Pi reports memberRuntimeDefaults.permissions.values as an empty object, so a verbatim
    # freeze would leave loom_file_access unset, every Run would fall back to Native
    # execution (rovai_loom is not provided there) and PPTX_PREVIEW could not succeed.
    # Force the workspace_workflow grant on a private copy and keep schemaVersion,
    # adapterKind and every other reported value
    # (scripts/acceptance/cloud-workspace-chain.mjs:162-164). values is read before the
    # conversion: on a dictionary the key 'values' is ambiguous with .Values.
    $permissionValues = ConvertTo-OrderedMap (Get-Value $permissions 'values')
    if ($null -eq $permissionValues) {
        $permissionValues = [ordered]@{}
    } elseif ($permissionValues -isnot [System.Collections.IDictionary]) {
        throw "runtime $adapterKind reports permissions.values that are not an object."
    }
    $permissionValues['loom_file_access'] = 'workspace_workflow'
    $permissions = ConvertTo-OrderedMap $permissions
    if ($permissions -isnot [System.Collections.IDictionary]) {
        throw "runtime $adapterKind reports permissions that are not an object."
    }
    $permissions['values'] = $permissionValues
    # Not $modelId: PowerShell variable names are case-insensitive, so that name would
    # overwrite the script-level $ModelId parameter and Test-PiModelId would compare the
    # bare model id against the full pi:// identity.
    $piExplicitModelId = Resolve-PiModelId $installation

    $profile = $null
    $configured = $null
    foreach ($attempt in 1..3) {
        $profile = Invoke-CoreRequest 'members.get' ([ordered]@{ agentId = $agentId })
        $configured = Invoke-CoreRequest 'members.runtime.set' ([ordered]@{
                commandId = (New-CommandId)
                command = [ordered]@{
                    agentId = $agentId
                    expectedVersion = (Get-Value $profile 'version')
                    adapterKind = $adapterKind
                    model = [ordered]@{ mode = 'explicit'; modelId = $piExplicitModelId; options = [ordered]@{} }
                    permissions = $permissions
                }
            })
        if ([string](Get-Value $configured 'status') -eq 'applied') { break }
        $code = [string](Get-Value $configured 'code')
        if ($code -ne 'version_conflict' -or $attempt -eq 3) {
            throw "members.runtime.set for $piExplicitModelId was not applied: $code"
        }
        # A concurrent writer bumped the profile version; re-read and retry.
        Start-Sleep -Milliseconds 500
    }

    # runtime.product.check blocks until this round's probe finishes
    # (crates/rovai-core/src/application.rs:4821-4868), but its reply is not evidence: a
    # superseded or deferred attempt completes the operation without publishing a ready
    # snapshot, so only runtime.installations.list decides and every round is retried.
    $deadline = (Get-Date).AddSeconds($ReadyTimeoutSeconds)
    $probeFailure = $null
    $installation = Find-RuntimeInstallation $adapterKind -ReadyOnly
    while (-not $installation -and (Get-Date) -lt $deadline) {
        try {
            [void](Invoke-CoreRequest 'runtime.product.check' ([ordered]@{ runtimeKind = $adapterKind }))
            $probeFailure = $null
        } catch {
            $probeFailure = $_.Exception.Message
        }
        $installation = Find-RuntimeInstallation $adapterKind -ReadyOnly
        if ($installation) { break }
        Start-Sleep -Seconds 2
    }
    if (-not $installation) {
        $detail = if ($probeFailure) { ": $probeFailure" } else { '.' }
        throw "runtime $adapterKind did not become ready $ReadyTimeoutSeconds s after members.runtime.set$detail"
    }

    $profile = Invoke-CoreRequest 'members.get' ([ordered]@{ agentId = $agentId })
    $runtimeConfiguration = Get-Value $profile 'runtimeConfiguration'
    $resolvedModel = [string](Get-Value (Get-Value $runtimeConfiguration 'model') 'modelId')
    $readiness = [string](Get-Value (Get-Value $profile 'runtimeReadiness') 'status')
    if ([string](Get-Value $runtimeConfiguration 'adapterKind') -ne $adapterKind) {
        throw "the member runtime adapter is not $adapterKind after members.runtime.set."
    }
    if (-not (Test-PiModelId $resolvedModel)) { throw "the member frozen model is $resolvedModel, not $ModelId." }
    # A configured member profile stops at installed_unverified
    # (crates/rovai-core/src/agent_profile.rs:5650-5701); ready, light_ready and
    # installed_unverified are the launch-eligible states
    # (crates/rovai-core/src/member_execution_availability.rs:38-46). The ready Pi snapshot
    # above is the proof that the runtime itself is verified.
    if (@('ready', 'light_ready', 'installed_unverified') -notcontains $readiness) {
        throw "member runtime readiness is $readiness, not launch-eligible."
    }
    $script:Evidence['member'] = [ordered]@{
        agentId = $agentId
        adapterKind = $adapterKind
        modelId = $resolvedModel
        readiness = $readiness
        installationId = [string](Get-Value $installation 'id')
        probeStatus = [string](Get-Value (Get-Value $installation 'snapshot') 'probeStatus')
    }
    Add-Result 'MEMBER_MODEL' 'PASS' "$agentId uses $adapterKind / $resolvedModel"
    return $agentId
}

function Invoke-RealModelTurn([string]$ThreadId, [string]$AgentId) {
    $nonce = 'LOOM-REPLY-' + (Get-Random -Minimum 100000 -Maximum 999999)
    $before = Get-CampSnapshot $ThreadId
    $excluded = New-Object 'Collections.Generic.HashSet[string]'
    foreach ($run in @(Get-Value $before 'agentRuns')) { if ($run) { [void]$excluded.Add([string](Get-Value $run 'id')) } }
    $messageId = Send-ThreadMessage $ThreadId $AgentId `
        "Real-model smoke: reply with exactly the token $nonce and nothing else. Do not use tools." @()
    $run = Wait-Until -TimeoutSeconds 60 -IntervalMilliseconds 200 -Probe {
        $snapshot = Get-CampSnapshot $ThreadId
        return (Get-NewRun $snapshot $messageId $excluded)
    }
    if (-not $run) { throw 'no AgentRun was created for the real-model message.' }
    $run = Wait-RunTerminal $ThreadId $run
    if (-not $run) { throw "the real-model AgentRun did not reach a terminal state within $RunTimeoutSeconds s." }
    $status = [string](Get-Value $run 'status')
    if ($status -ne 'succeeded') {
        throw ("the real-model AgentRun ended {0} (reason {1})." -f $status, [string](Get-Value $run 'terminalReasonCode'))
    }
    $snapshot = Get-CampSnapshot $ThreadId
    $reply = Get-AgentReply $snapshot $messageId
    $body = ''
    if ($reply) { $body = [string](Get-Value $reply 'body') }
    if ($body -notlike "*$nonce*") { throw 'the assistant reply did not contain the request token.' }
    $observedModel = Get-Value $run 'runtimeModel'
    if (-not $observedModel) { $observedModel = Get-Value $reply 'runtimeModel' }
    $observedModelId = [string](Get-Value $observedModel 'modelId')
    # The Run reports the explicit pi:// identity (crates/rovai-core/src/pi/host.rs:2198-2205),
    # so compare through Test-PiModelId instead of the bare id.
    if ($observedModelId -and -not (Test-PiModelId $observedModelId)) {
        throw "the run reported model $observedModelId, not $ModelId."
    }
    if (-not $observedModelId) {
        Add-Result 'REAL_MODEL_IDENTITY' 'SKIP' 'the Run and the reply reported no runtimeModel.modelId'
    } else {
        Add-Result 'REAL_MODEL_IDENTITY' 'PASS' "run reported $observedModelId"
    }
    $script:Evidence['realModel'] = [ordered]@{
        threadId = $ThreadId
        messageId = $messageId
        agentRunId = [string](Get-Value $run 'id')
        runStatus = $status
        observedModelId = $observedModelId
        replyPreview = $body.Substring(0, [Math]::Min(200, $body.Length))
    }
    Add-Result 'REAL_MODEL' 'PASS' "real reply received for $nonce"
}

function Invoke-DocxCheck([string]$ThreadId, [string]$AgentId) {
    $marker = 'LOOM-DOCX-MARKER-' + (Get-Random -Minimum 100000 -Maximum 999999)
    $path = Join-Path $script:Paths['files'] 'acceptance.docx'
    [void](New-DocxFile $path ("$marker first acceptance paragraph."))
    $extracted = Get-OoxmlText $path 'word/document.xml'
    if ($extracted -notlike "*$marker*") { throw 'the generated docx does not contain its own marker.' }
    $draft = Invoke-Upload $ThreadId $path 'acceptance.docx'
    $source = New-SourceRef $draft $extracted
    $before = Get-CampSnapshot $ThreadId
    $excluded = New-Object 'Collections.Generic.HashSet[string]'
    foreach ($run in @(Get-Value $before 'agentRuns')) { if ($run) { [void]$excluded.Add([string](Get-Value $run 'id')) } }
    $messageId = Send-ThreadMessage $ThreadId $AgentId `
        "Read the attached acceptance.docx text and reply with the single line that starts with LOOM-DOCX-MARKER. Never guess." @($source)
    $run = Wait-Until -TimeoutSeconds 60 -IntervalMilliseconds 200 -Probe {
        $snapshot = Get-CampSnapshot $ThreadId
        return (Get-NewRun $snapshot $messageId $excluded)
    }
    if (-not $run) { throw 'no AgentRun was created for the docx message.' }
    $run = Wait-RunTerminal $ThreadId $run
    if (-not $run) { throw "the docx AgentRun did not reach a terminal state within $RunTimeoutSeconds s." }
    if ([string](Get-Value $run 'status') -ne 'succeeded') {
        throw ("the docx AgentRun ended {0} (reason {1})." -f [string](Get-Value $run 'status'), [string](Get-Value $run 'terminalReasonCode'))
    }
    $reply = Get-AgentReply (Get-CampSnapshot $ThreadId) $messageId
    $body = ''
    if ($reply) { $body = [string](Get-Value $reply 'body') }
    if ($body -notlike "*$marker*") { throw 'the assistant reply did not quote the docx marker.' }
    $script:Evidence['docx'] = [ordered]@{
        marker = $marker
        sourcePath = [string](Get-Value $source 'sourcePath')
        attachmentId = [string](Get-Value $source 'id')
        agentRunId = [string](Get-Value $run 'id')
        replyPreview = $body.Substring(0, [Math]::Min(200, $body.Length))
    }
    Add-Result 'DOCX_MARKER' 'PASS' "assistant quoted $marker from the uploaded docx"
}

function Test-PptxPreviewInterface([string]$ThreadId, [string]$AgentId) {
    $marker = 'LOOM-PPTX-MARKER-' + (Get-Random -Minimum 100000 -Maximum 999999)
    $path = Join-Path $script:Paths['files'] 'acceptance.pptx'
    [void](New-PptxFile $path ("$marker slide one."))
    $expectedSlides = Get-PptxSlideCount $path
    $draft = Invoke-Upload $ThreadId $path 'acceptance.pptx'
    $sourcePath = [string](Get-Value $draft 'sourcePath')
    if (-not $sourcePath) { throw 'the pptx upload returned no source path.' }
    Add-Result 'PPTX_UPLOAD' 'PASS' "uploaded acceptance.pptx as $([string](Get-Value $draft 'id')) with $expectedSlides slide(s)"

    # The quick_chat Mission workspace is <data>\quick-chat
    # (scripts/accept-live-device-workspace.mjs:152), so the already uploaded file is copied
    # there BEFORE the Mission starts and the agent registers that exact file.
    $workspacePptx = Join-Path (New-Directory (Join-Path $script:DataDirectory 'quick-chat')) 'acceptance.pptx'
    Copy-Item -LiteralPath $path -Destination $workspacePptx -Force
    if (-not [IO.File]::Exists($workspacePptx)) { throw 'acceptance.pptx was not copied into the Mission workspace.' }

    # Registration, claims and task release are not Web capabilities
    # (crates/rovai-web/src/operations.rs:39-43): the bundled agent reaches them through
    # rovai_loom -> the rovai CLI (crates/rovai-core/src/pi/managed-workflow-tool.ts:33-54),
    # so the Mission goal is the chain from scripts/lib/loom-pi-purge-production-ui.test.mjs:460-467
    # with "write the file" replaced by "register the file already in the workspace".
    $goal = @(
        'Windows real-install acceptance: register the pptx already in the workspace and submit the candidate, do not rewrite the file.'
        "You are the Default Lead and the only executor; member ID is $AgentId."
        'acceptance.pptx is already in this Mission workspace; do not rewrite, regenerate or rename it.'
        "Use rovai_loom in order: loom.status -> loom.plan (exactly 1 task, assigneeAgentId set to $AgentId) -> loom.release -> loom.claim."
        "Then use loom.evidence with relativePath='acceptance.pptx' to register that file and bind it to that task, and loom.submit to submit the returned artifactId."
        'Then stop: the candidate stays pending; do not review, do not accept, do not use bash/shell/MCP, and write no other files.'
    ) -join "`r`n"

    $created = Invoke-CoreRequest 'missions.create' ([ordered]@{
            commandId = New-CommandId
            command = [ordered]@{
                title = "LOOM Windows acceptance pptx preview $((Get-Date).ToString('yyyyMMdd-HHmmss'))"
                description = $goal
                projectPath = ''
                projectBindingKind = 'quick_chat'
                memberAgentIds = @($AgentId)
                defaultLeadAgentId = $AgentId
                tags = @('windows-acceptance', 'pptx-preview')
            }
        })
    $createdStatus = [string](Get-Value $created 'status')
    $missionId = [string](Get-Value (Get-Value $created 'payload') 'missionId')
    $missionThreadId = [string](Get-Value (Get-Value $created 'payload') 'threadId')
    if ($createdStatus -cne 'applied' -or -not $missionId -or -not $missionThreadId) {
        throw ("missions.create was not applied: {0}" -f $createdStatus)
    }

    $started = Invoke-CoreRequest 'missions.start' ([ordered]@{
            commandId = New-CommandId
            command = [ordered]@{ missionId = $missionId }
        })
    $startedStatus = [string](Get-Value $started 'status')
    if (@('applied', 'accepted') -notcontains $startedStatus) {
        throw ("missions.start was not accepted for {0}: {1}" -f $missionId, $startedStatus)
    }

    # Poll the artifacts of THIS Mission until the agent has registered acceptance.pptx. No
    # placeholder artifact is ever previewed: only the row Core lists for this Mission counts.
    $deadline = (Get-Date).AddSeconds($RunTimeoutSeconds)
    $artifact = $null
    $runNote = 'no AgentRun reported yet'
    while (-not $artifact -and (Get-Date) -lt $deadline) {
        $listed = Try-CoreRequest 'loom.artifacts.list' ([ordered]@{ missionId = $missionId })
        if ($listed.Ok) {
            $rows = @()
            $nested = Get-Value $listed.Result 'artifacts'
            if ($nested) { $rows = @($nested) }
            elseif ($listed.Result -is [System.Collections.IEnumerable] -and $listed.Result -isnot [string]) { $rows = @($listed.Result) }
            foreach ($row in $rows) {
                if (-not $row) { continue }
                if ([string](Get-Value $row 'relativePath').Trim() -ceq 'acceptance.pptx') { $artifact = $row; break }
            }
        }
        if ($artifact) { break }
        try { $snapshot = Get-CampSnapshot $missionThreadId } catch { $snapshot = $null }
        foreach ($run in @(Get-Value $snapshot 'agentRuns')) {
            if (-not $run) { continue }
            $runStatus = [string](Get-Value $run 'status')
            $runNote = "agentRun $([string](Get-Value $run 'id')) is $runStatus"
            if ($runStatus -ceq 'failed' -or $runStatus -ceq 'cancelled') {
                throw ("the Mission Run {0} ended {1} (reason {2}) without registering acceptance.pptx" -f `
                        [string](Get-Value $run 'id'), $runStatus, [string](Get-Value $run 'terminalReasonCode'))
            }
        }
        Start-Sleep -Seconds 2
    }
    if (-not $artifact) { throw ("no acceptance.pptx artifact was registered within {0} s ({1})." -f $RunTimeoutSeconds, $runNote) }
    $artifactId = [string](Get-Value $artifact 'artifactId')
    if (-not $artifactId) { throw 'loom.artifacts.list reported acceptance.pptx without an artifactId.' }

    # loom.artifact.preview renders the ARCHIVED bytes on demand
    # (crates/rovai-core/src/loom.rs:1236-1245, 3689-3696).
    $preview = Invoke-CoreRequest 'loom.artifact.preview' ([ordered]@{ missionId = $missionId; artifactId = $artifactId })
    $pptxPreview = Get-Value $preview 'pptxPreview'
    if (-not $pptxPreview) { throw "loom.artifact.preview returned no pptxPreview for $artifactId." }
    $previewStatus = [string](Get-Value $pptxPreview 'status')
    $previewSlides = @()
    foreach ($slide in @(Get-Value $pptxPreview 'slides')) { if ($null -ne $slide) { $previewSlides += $slide } }
    if ($previewStatus -cne 'ready') {
        throw ("pptxPreview.status is {0} (missingDependency={1} error={2})." -f $previewStatus, `
                [string](Get-Value $pptxPreview 'missingDependency'), [string](Get-Value $pptxPreview 'error'))
    }
    if ($previewSlides.Count -ne $expectedSlides) {
        throw ("pptxPreview.slides.Count is {0} but the uploaded acceptance.pptx declares {1} slide(s)." -f `
                $previewSlides.Count, $expectedSlides)
    }

    $script:Evidence['pptx'] = [ordered]@{
        attachmentId = [string](Get-Value $draft 'id')
        sourcePath = $sourcePath
        missionId = $missionId
        artifactId = $artifactId
        sha256 = (Get-FileSha256 $path)
        expectedSlides = $expectedSlides
        previewStatus = $previewStatus
        previewSlides = $previewSlides.Count
    }
    Add-Result 'PPTX_PREVIEW' 'PASS' "pptxPreview.status is ready with $($previewSlides.Count) slide(s) for $artifactId, equal to the $expectedSlides slide(s) in the uploaded acceptance.pptx"
}

function Invoke-StopCheck([string]$ThreadId, [string]$AgentId) {
    $before = Get-CampSnapshot $ThreadId
    $excluded = New-Object 'Collections.Generic.HashSet[string]'
    foreach ($run in @(Get-Value $before 'agentRuns')) { if ($run) { [void]$excluded.Add([string](Get-Value $run 'id')) } }
    $messageId = Send-ThreadMessage $ThreadId $AgentId `
        'Stop check: write a long, slow answer. Produce at least 800 words and keep working until you are interrupted.' @()
    $running = Wait-Until -TimeoutSeconds 60 -IntervalMilliseconds 200 -Probe {
        $snapshot = Get-CampSnapshot $ThreadId
        $run = Get-NewRun $snapshot $messageId $excluded
        if (-not $run) { return $null }
        $status = [string](Get-Value $run 'status')
        if ($status -eq 'running') { return $run }
        if (@('succeeded', 'failed', 'cancelled') -contains $status) { return 'terminal' }
        return $null
    }
    if ($null -eq $running) { throw 'no AgentRun appeared for the stop check.' }
    if ($running -is [string]) {
        Add-Result 'STOP' 'FAIL' 'stop API was not exercised because the run reached terminal state before cancellation'
        return
    }
    $cancelled = Invoke-CoreRequest 'agentRuns.cancel' ([ordered]@{
            commandId = New-CommandId
            command = [ordered]@{
                threadId = $ThreadId
                agentRunId = [string](Get-Value $running 'id')
                expectedVersion = Get-Value $running 'version'
            }
        })
    if ([string](Get-Value $cancelled 'status') -eq 'rejected') {
        throw "agentRuns.cancel was rejected: $(Hide-Secrets ([string](Get-Value $cancelled 'code')))"
    }
    $settled = Wait-Until -TimeoutSeconds $StopTimeoutSeconds -IntervalMilliseconds 300 -Probe {
        $snapshot = Get-CampSnapshot $ThreadId
        foreach ($run in @(Get-Value $snapshot 'agentRuns')) {
            if ($run -and [string](Get-Value $run 'id') -eq [string](Get-Value $running 'id')) {
                if (@('succeeded', 'failed', 'cancelled') -contains [string](Get-Value $run 'status')) { return $run }
            }
        }
        return $null
    }
    if (-not $settled) { throw "the cancelled AgentRun did not settle within $StopTimeoutSeconds s." }
    $status = [string](Get-Value $settled 'status')
    if ($status -ne 'cancelled') { throw "agentRuns.cancel left the Run $status." }
    $script:Evidence['stop'] = [ordered]@{
        threadId = $ThreadId
        agentRunId = [string](Get-Value $settled 'id')
        finalStatus = $status
        cancelAcknowledgedAt = Get-Value $settled 'cancelAcknowledgedAt'
    }
    Add-Result 'STOP' 'PASS' "agentRuns.cancel settled the Run as cancelled"
}

# --------------------------------------------------------------------------------------
# -InstallOnly steps (CI): member reuse, a real pptx upload, and a model-free STOP
# --------------------------------------------------------------------------------------

function Get-RunById([string]$ThreadId, [string]$RunId) {
    foreach ($run in @(Get-Value (Get-CampSnapshot $ThreadId) 'agentRuns')) {
        if ($run -and [string](Get-Value $run 'id') -eq $RunId) { return $run }
    }
    return $null
}

function Select-InstallOnlyMember {
    # Reuse whatever the personal roster already holds and only create a member when the
    # roster stays empty. A pi-adapted member is preferred because it is the member the
    # real-machine run configures, but any mentionable member is enough here: install-only
    # mode configures no model, so members.runtime.set is never sent.
    $selected = Wait-Until -TimeoutSeconds 45 -IntervalMilliseconds 1500 -Probe {
        try { $members = @(Invoke-CoreRequest 'members.list' ([ordered]@{})) }
        catch { $members = @() }
        $fallback = $null
        foreach ($member in $members) {
            if (-not $member) { continue }
            $candidate = [string](Get-Value $member 'agentId')
            if (-not $candidate) { continue }
            $adapterKind = [string](Get-Value (Get-Value $member 'runtimeConfiguration') 'adapterKind')
            if ($adapterKind -eq 'pi') {
                return [pscustomobject]@{ agentId = $candidate; adapterKind = $adapterKind }
            }
            if (-not $fallback) {
                $fallback = [pscustomobject]@{ agentId = $candidate; adapterKind = $adapterKind }
            }
        }
        if ($null -ne $fallback) { return $fallback }
        return $null
    }
    $agentId = $null
    $adapterKind = ''
    if ($null -ne $selected) {
        $agentId = [string](Get-Value $selected 'agentId')
        $adapterKind = [string](Get-Value $selected 'adapterKind')
        $reported = if ($adapterKind) { $adapterKind } else { 'none reported' }
        Add-Result 'MEMBER_CREATE' 'SKIP' ("member {0} is already present (adapter {1}); members.create was not called" -f $agentId, $reported)
    } else {
        $agentId = New-PiAssistant
        Add-Result 'MEMBER_CREATE' 'PASS' "members.create created member $agentId"
    }
    Add-Result 'MEMBER_MODEL' 'N/A' 'install-only mode: provider credential and model lane are out of scope; members.runtime.set was not called'
    $script:Evidence['member'] = [ordered]@{
        agentId = $agentId
        adapterKind = $adapterKind
        modelId = $null
        mode = 'install-only (no members.runtime.set)'
    }
    return $agentId
}

function Invoke-PptxUploadInstallOnly([string]$ThreadId) {
    # The same minimal OOXML file the real-machine run uploads, through the same upload
    # endpoint. Nothing is copied into a quick-chat workspace and no Mission is created.
    $marker = 'LOOM-PPTX-MARKER-' + (Get-Random -Minimum 100000 -Maximum 999999)
    $path = Join-Path $script:Paths['files'] 'acceptance.pptx'
    [void](New-PptxFile $path ("$marker slide one."))
    $expectedSlides = Get-PptxSlideCount $path
    $draft = Invoke-Upload $ThreadId $path 'acceptance.pptx'
    $sourcePath = [string](Get-Value $draft 'sourcePath')
    if (-not $sourcePath) { throw 'the pptx upload returned no source path.' }
    if (-not [IO.File]::Exists($sourcePath)) { throw "the uploaded pptx source is not readable: $sourcePath" }
    $uploadedSlides = Get-PptxSlideCount $sourcePath
    if ($uploadedSlides -ne $expectedSlides) {
        throw ("the uploaded pptx at {0} declares {1} slide(s), not the {2} slide(s) written by this run." -f `
                $sourcePath, $uploadedSlides, $expectedSlides)
    }
    $localSha = Get-FileSha256 $path
    $uploadedSha = Get-FileSha256 $sourcePath
    if ($uploadedSha -cne $localSha) {
        throw ("the uploaded pptx bytes ({0}) are not the generated acceptance.pptx ({1})." -f $uploadedSha, $localSha)
    }
    $expectedBytes = (Get-Item -LiteralPath $path).Length
    $observedBytes = Get-Value $draft 'observedByteSize'
    if ($null -ne $observedBytes -and [int64]$observedBytes -ne [int64]$expectedBytes) {
        throw ("the upload observed {0} byte(s) but the generated pptx is {1} byte(s)." -f $observedBytes, $expectedBytes)
    }
    $attachmentId = [string](Get-Value $draft 'id')
    $script:Evidence['pptxUpload'] = [ordered]@{
        attachmentId = $attachmentId
        sourcePath = $sourcePath
        sha256 = $localSha
        slides = $expectedSlides
        byteSize = [int64]$expectedBytes
        mode = 'install-only (upload only, no Mission, no preview)'
    }
    Add-Result 'PPTX_UPLOAD' 'PASS' ("uploaded acceptance.pptx as {0} from {1}: {2} slide(s), sha256 {3}, {4} byte(s)" -f `
            $attachmentId, $sourcePath, $uploadedSlides, $uploadedSha, $expectedBytes)
}

# Install-only STOP: the failure reasons that mean "this Run never needed a cancel".
# Core records them as the Run's terminal_reason_code / last_error_code (the exact set
# read_model.rs:3208-3231 promotes onto the public view) and as the blocked
# member's runtimeReadiness blockers (agent_profile.rs:5650-5700, 4874-4933): a Run in
# install-only mode has no configured adapter, Runtime, model, credential or provider, so
# it fails on admission instead of ever becoming cancellable. This list is the ONLY
# accepted explanation; nothing else is pattern-matched, and a `failed` Run whose reason is
# absent or unknown stays a FAIL.
$script:InstallOnlyUnavailableReasonCodes = @(
    'agent_unavailable',
    'member_away',
    'member_removed',
    'runtime_not_configured',
    'runtime_configuration_invalid',
    'runtime_configuration_adapter_mismatch',
    'conversation_runtime_override_unsupported',
    'adapter_installation_missing',
    'adapter_installation_disabled',
    'runtime_permission_adapter_mismatch',
    'runtime_permission_schema_mismatch',
    'runtime_permission_values_invalid',
    'runtime_permission_option_unknown',
    'runtime_permission_option_unsupported',
    'runtime_permission_value_invalid',
    'runtime_permission_value_required',
    'runtime_model_options_invalid',
    'runtime_model_unavailable',
    'runtime_model_option_unknown',
    'runtime_model_option_invalid',
    'runtime_adapter_not_implemented',
    'remote_run_creation_not_connected',
    # Core's public RuntimeFailureView codes for the same admission lane
    # (crates/rovai-core/src/runtime_failure.rs:23-41, agent_profile.rs:5755-5765).
    'runtime_authentication_required',
    'runtime_path_missing',
    'runtime_probe_transient_failure',
    'runtime_identity_changed',
    'runtime_capability_incompatible'
)

function Get-InstallOnlyRunReasonCodes($Run) {
    # Read the reason from the Run's own fields only - failure.code/detail/summary, the
    # terminal reason, the last error code and the wait reason - and return the codes that
    # are on the allow-list above. Free text is never matched, so an unrelated `failed`
    # Run cannot be explained away.
    $codes = New-Object 'Collections.Generic.List[string]'
    $add = {
        param($Value)
        if ($null -eq $Value) { return }
        $text = ([string]$Value).Trim()
        if (-not $text) { return }
        foreach ($candidate in @($text -split '[\s,;|/]+')) {
            $trimmed = $candidate.Trim()
            if ($script:InstallOnlyUnavailableReasonCodes -contains $trimmed -and -not $codes.Contains($trimmed)) {
                $codes.Add($trimmed)
            }
        }
    }
    foreach ($field in @('terminalReasonCode', 'lastErrorCode', 'waitReason', 'reasonCode')) {
        & $add (Get-Value $Run $field)
    }
    $failure = Get-Value $Run 'failure'
    foreach ($field in @('code', 'detail', 'summary')) { & $add (Get-Value $failure $field) }
    return @($codes)
}

function Get-InstallOnlyStopNarrative($Run) {
    # A short, secret-free quote of what the Run itself says, for the evidence and detail.
    $failure = Get-Value $Run 'failure'
    $parts = New-Object 'Collections.Generic.List[string]'
    foreach ($pair in @(
            @('status', (Get-Value $Run 'status')),
            @('terminalReasonCode', (Get-Value $Run 'terminalReasonCode')),
            @('lastErrorCode', (Get-Value $Run 'lastErrorCode')),
            @('waitReason', (Get-Value $Run 'waitReason')),
            @('failure.code', (Get-Value $failure 'code')),
            @('failure.origin', (Get-Value $failure 'origin')),
            @('failure.phase', (Get-Value $failure 'phase')),
            @('failure.summary', (Get-Value $failure 'summary')),
            @('failure.detail', (Get-Value $failure 'detail'))
        )) {
        $value = $pair[1]
        if ($null -eq $value) { continue }
        $text = Hide-Secrets (([string]$value) -replace '\r?\n', ' ').Trim()
        if (-not $text) { continue }
        if ($text.Length -gt 240) { $text = $text.Substring(0, 240) + '...' }
        $parts.Add(($pair[0] + '=' + $text))
    }
    return ($parts -join '; ')
}

function Invoke-StopCheckInstallOnly([string]$ThreadId, [string]$AgentId) {
    # No provider credential exists in install-only mode, so the Run this message creates is
    # either left queued/waiting (and cancelled through agentRuns.cancel) or, because Core
    # admission has no Runtime/model/credential/provider to start it with, already `failed`
    # with an explicit configuration reason before the first observation. Both outcomes are
    # acceptable here, but they prove different things:
    #   * a live (non-terminal) Run and every non-install-only run must reach `cancelled`
    #     through the real agentRuns.cancel control path, otherwise FAIL;
    #   * an install-only Run that is already `failed` for an allow-listed
    #     runtime/model/adapter/credential/provider reason reports N/A, because the cancel
    #     path belongs to the model lane this mode does not exercise;
    #   * a `failed` Run with no recognizable reason, or any other terminal outcome, is a
    #     FAIL - nothing is inferred from an unattributable failure.
    $terminal = @('succeeded', 'failed', 'cancelled')
    $before = Get-CampSnapshot $ThreadId
    $excluded = New-Object 'Collections.Generic.HashSet[string]'
    foreach ($run in @(Get-Value $before 'agentRuns')) { if ($run) { [void]$excluded.Add([string](Get-Value $run 'id')) } }

    try {
        $messageId = Send-ThreadMessage $ThreadId $AgentId `
            'Stop check: do not answer this message. It exists only to create the AgentRun this acceptance cancels through agentRuns.cancel.' @()
    } catch {
        Add-Result 'STOP' 'FAIL' ('install-only stop check could not send thread.messages.send: ' + (Hide-Secrets $_.Exception.Message))
        return
    }

    $deadline = (Get-Date).AddSeconds($StopTimeoutSeconds)
    $run = $null
    while (-not $run -and (Get-Date) -lt $deadline) {
        $run = Get-NewRun (Get-CampSnapshot $ThreadId) $messageId $excluded
        if (-not $run) { Start-Sleep -Milliseconds 100 }
    }
    if (-not $run) {
        Add-Result 'STOP' 'FAIL' ("thread.messages.send created no AgentRun within {0} s, so agentRuns.cancel had nothing to cancel" -f $StopTimeoutSeconds)
        return
    }

    $runId = [string](Get-Value $run 'id')
    $status = [string](Get-Value $run 'status')
    $observed = New-Object 'Collections.Generic.List[string]'
    [void]$observed.Add($status)

    # The message is accepted and the Run exists (checked above), so this Run is the only
    # Run that can be judged. An already-failed Run is decided before any cancel attempt:
    # cancelling a failed Run would prove nothing about the cancel control path.
    if ($status -eq 'failed' -and $script:InstallOnly) {
        $reasonCodes = @(Get-InstallOnlyRunReasonCodes $run)
        $narrative = Get-InstallOnlyStopNarrative $run
        if ($reasonCodes.Count -gt 0) {
            $script:Evidence['stop'] = [ordered]@{
                threadId = $ThreadId
                messageId = $messageId
                agentRunId = $runId
                observedStatuses = @($observed)
                finalStatus = $status
                reasonCodes = @($reasonCodes)
                reason = $narrative
                cancelCommands = 0
                mode = 'install-only (model-free: Run failed on Runtime/model admission before any cancel)'
            }
            Add-Result 'STOP' 'N/A' ("install-only model-free run: thread.messages.send was accepted as message {0} and created AgentRun {1}, which Core admission already failed as {2} ({3}); the agentRuns.cancel control path belongs to the model-running lane this install-only run does not exercise" -f `
                    $messageId, $runId, $status, (@($reasonCodes) -join ','))
            return
        }
        Add-Result 'STOP' 'FAIL' ("the AgentRun {0} for message {1} was already {2}, but its reason is not a recognizable no-Runtime/no-model/no-credential/no-provider admission code, so the failure cannot be attributed to install-only mode ({3})" -f `
                $runId, $messageId, $status, $(if ($narrative) { $narrative } else { 'no failure, terminal-reason or error field recorded' }))
        return
    }

    $cancelCommands = 0
    while ($terminal -notcontains $status -and $cancelCommands -lt 5 -and (Get-Date) -lt $deadline) {
        $cancelCommands++
        $reply = Try-CoreRequest 'agentRuns.cancel' ([ordered]@{
                commandId = New-CommandId
                command = [ordered]@{
                    threadId = $ThreadId
                    agentRunId = $runId
                    expectedVersion = Get-Value $run 'version'
                }
            })
        if (-not $reply.Ok) {
            $code = [string]$reply.Code
            if (-not $code) { $code = 'transport' }
            # A concurrent status/version bump is not a rejection of the control path: the
            # Run is re-read and cancelled again with its current version.
            $current = Get-RunById $ThreadId $runId
            if ($code -notlike '*version_conflict*' -or -not $current) {
                Add-Result 'STOP' 'FAIL' ("agentRuns.cancel was rejected for run {0}: {1}" -f $runId, (Hide-Secrets $code))
                return
            }
            $run = $current
        } else {
            $settled = Wait-Until -TimeoutSeconds 30 -IntervalMilliseconds 200 -Probe {
                $candidate = Get-RunById $ThreadId $runId
                if ($candidate -and $terminal -contains [string](Get-Value $candidate 'status')) { return $candidate }
                return $null
            }
            if ($settled) { $run = $settled } else { $run = Get-RunById $ThreadId $runId }
            if (-not $run) {
                Add-Result 'STOP' 'FAIL' ("AgentRun {0} disappeared from camps.open after agentRuns.cancel" -f $runId)
                return
            }
        }
        $status = [string](Get-Value $run 'status')
        if ($observed -notcontains $status) { [void]$observed.Add($status) }
    }

    $firstStatus = [string]$observed[0]
    $current = Get-RunById $ThreadId $runId
    if ($status -eq 'cancelled') {
        $script:Evidence['stop'] = [ordered]@{
            threadId = $ThreadId
            messageId = $messageId
            agentRunId = $runId
            observedStatuses = @($observed)
            finalStatus = $status
            cancelCommands = $cancelCommands
            cancelAcknowledgedAt = Get-Value $current 'cancelAcknowledgedAt'
            mode = 'install-only (model-free queued/nonterminal cancel control path)'
        }
        Add-Result 'STOP' 'PASS' ("model-free queued/nonterminal cancel control path: thread.messages.send created Run {0} ({1}) and agentRuns.cancel settled it cancelled after {2} cancel command(s)" -f `
                $runId, $firstStatus, $cancelCommands)
        return
    }
    if ($cancelCommands -eq 0 -and $terminal -contains $status) {
        # Reachable only for a non-install-only Run (install-only failed Runs are decided
        # above) or for a Run that settled on its own before the first cancel command.
        Add-Result 'STOP' 'FAIL' ("the AgentRun {0} for message {1} was already {2} when it was first observed, so agentRuns.cancel could not cancel it and the cancel control path is unproven" -f `
                $runId, $messageId, $status)
        return
    }
    if ($terminal -contains $status) {
        Add-Result 'STOP' 'FAIL' ("agentRuns.cancel left the AgentRun {0} {1}, not cancelled" -f $runId, $status)
        return
    }
    Add-Result 'STOP' 'FAIL' ("the AgentRun {0} stayed {1} {2} s after agentRuns.cancel and never reached cancelled" -f `
            $runId, $status, $StopTimeoutSeconds)
}

# --------------------------------------------------------------------------------------
# log collection
# --------------------------------------------------------------------------------------

function Clear-SecretFromFile([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return }
    $text = [IO.File]::ReadAllText($Path)
    $hidden = Hide-Secrets $text
    if ($hidden -ne $text) { [IO.File]::WriteAllText($Path, $hidden, $script:Utf8) }
}

function Write-AcceptanceArtifacts {
    $logRoot = $script:Paths['logs']
    foreach ($name in @('install.out.txt', 'install.err.txt', 'server.out.txt', 'server.err.txt')) {
        Clear-SecretFromFile (Join-Path $logRoot $name)
    }
    # The two isolated selection instances log into their own directories; their
    # server-tokens are the only secret-shaped values they can carry, so the same redaction
    # pass runs over every log file.
    foreach ($selectionLogRoot in @($script:Paths['selLogs'], $script:Paths['selClaudeLogs'], $script:Paths['selMissingLogs'])) {
        if ($selectionLogRoot -and (Test-Path -LiteralPath $selectionLogRoot -PathType Container)) {
            foreach ($file in @(Get-ChildItem -LiteralPath $selectionLogRoot -Filter '*.txt' -File -Force -ErrorAction SilentlyContinue)) {
                Clear-SecretFromFile $file.FullName
            }
        }
    }
    if ($script:InstallDirectory -and (Test-Path -LiteralPath $script:InstallDirectory)) {
        Get-ChildItem -LiteralPath $script:InstallDirectory -Force |
            Select-Object Name, Length, LastWriteTime |
            Format-Table -AutoSize | Out-String |
            Set-Content -LiteralPath (Join-Path $logRoot 'install-dir.txt') -Encoding UTF8
        $statePath = Join-Path $script:InstallDirectory 'installation.json'
        if (Test-Path -LiteralPath $statePath) {
            Copy-Item -LiteralPath $statePath -Destination (Join-Path $logRoot 'installation.json') -Force
        }
    }
    if ($script:SelectionInstallDirectory -and (Test-Path -LiteralPath $script:SelectionInstallDirectory)) {
        $selectionStatePath = Join-Path $script:SelectionInstallDirectory 'installation.json'
        if (Test-Path -LiteralPath $selectionStatePath) {
            Copy-Item -LiteralPath $selectionStatePath -Destination (Join-Path $logRoot 'installation-pi-dsh.json') -Force
        }
    }
    if ($script:ClaudeInstallDirectory -and (Test-Path -LiteralPath $script:ClaudeInstallDirectory)) {
        $claudeStatePath = Join-Path $script:ClaudeInstallDirectory 'installation.json'
        if (Test-Path -LiteralPath $claudeStatePath) {
            Copy-Item -LiteralPath $claudeStatePath -Destination (Join-Path $logRoot 'installation-claude.json') -Force
        }
    }
    if ($script:MissingClaudeInstallDirectory -and (Test-Path -LiteralPath $script:MissingClaudeInstallDirectory)) {
        $missingStatePath = Join-Path $script:MissingClaudeInstallDirectory 'installation.json'
        if (Test-Path -LiteralPath $missingStatePath) {
            Copy-Item -LiteralPath $missingStatePath -Destination (Join-Path $logRoot 'installation-claude-missing.json') -Force
        }
    }
    if ($script:DataDirectory -and (Test-Path -LiteralPath $script:DataDirectory)) {
        Get-ChildItem -LiteralPath $script:DataDirectory -Force |
            Select-Object Name, Length, LastWriteTime |
            Format-Table -AutoSize | Out-String |
            Set-Content -LiteralPath (Join-Path $logRoot 'data-dir.txt') -Encoding UTF8
    }
    $failed = @($script:Results | Where-Object { $_.status -eq 'FAIL' }).Count -gt 0
    # Every status is counted as reported, N/A included: a step that does not belong to this
    # mode is never folded into PASS or FAIL.
    $statusCounts = [ordered]@{}
    foreach ($entry in $script:Results) {
        $status = [string]$entry.status
        if ($statusCounts.Contains($status)) { $statusCounts[$status] = [int]$statusCounts[$status] + 1 }
        else { $statusCounts[$status] = 1 }
    }
    $credentialSource = if ($script:InstallOnly) {
        'N/A: install-only mode reads, requires and stores no provider credential'
    } else {
        'OCT_API_KEY (value never recorded)'
    }
    $summary = [ordered]@{
        kind = 'loom-windows-real-install-acceptance'
        mode = if ($script:InstallOnly) { 'install-only' } else { 'real' }
        installOnly = [bool]$script:InstallOnly
        status = if ($failed) { 'FAIL' } else { 'PASS' }
        finishedAt = (Get-Date).ToString('o')
        port = $Port
        modelId = if ($script:InstallOnly) { $null } else { $ModelId }
        modelLane = if ($script:InstallOnly) { 'N/A: install-only mode configures no member model' } else { "explicit $ModelId" }
        installDirectory = $script:InstallDirectory
        dataDirectory = $script:DataDirectory
        runtimeSelectionInstallDirectory = $script:SelectionInstallDirectory
        runtimeSelectionDataDirectory = $script:SelectionDataDirectory
        runtimeSelectionPort = $RuntimeSelectionPort
        claudeRuntimeInstallDirectory = $script:ClaudeInstallDirectory
        claudeRuntimeDataDirectory = $script:ClaudeDataDirectory
        claudeRuntimePort = $ClaudeRuntimePort
        claudeMissingInstallDirectory = $script:MissingClaudeInstallDirectory
        claudeMissingDataDirectory = $script:MissingClaudeDataDirectory
        claudeMissingPort = $ClaudeMissingPort
        fakeCliDirectory = $script:Paths['fakeCli']
        fakeCliStubSha256 = @($script:FakeCliStubs | ForEach-Object { [string]$_.sha256 })
        claudeRuntimeEnvironmentVariable = $script:ClaudeRuntimeEnvName
        claudeRuntimeEnvironmentSetByHarness = $false
        packageRoot = $packageRoot
        credentialSource = $credentialSource
        statusCounts = $statusCounts
        evidence = $script:Evidence
        results = $script:Results
    }
    $summary | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath (Join-Path $logRoot 'summary.json') -Encoding UTF8
    $lines = New-Object 'Collections.Generic.List[string]'
    $lines.Add('LOOM Windows real-install acceptance')
    $lines.Add("finished: $((Get-Date).ToString('o'))")
    $lines.Add("install: $($script:InstallDirectory)")
    $lines.Add("data:    $($script:DataDirectory)")
    if ($script:InstallOnly) {
        $lines.Add("port:    $Port   model: N/A (install-only)")
        $lines.Add('mode:    install-only - no provider credential, no provider catalog, no member model; the model lane is covered by the cloud VM real deepseek acceptance')
    } else {
        $lines.Add("port:    $Port   model: $ModelId")
        $lines.Add('mode:    real - $env:OCT_API_KEY (value never recorded), oct-chat Pi catalog, explicit member model')
    }
    $lines.Add('')
    # Every runtime-selection row is always printed, even when the run aborted before it was
    # measured: a missing row must never read like a pass in the report.
    $runtimeSelectionIds = @('RUNTIME_SELECTION', 'RUNTIME_SELECTION_PI_DSH',
        'RUNTIME_SELECTION_CLAUDE', 'RUNTIME_SELECTION_CLAUDE_ADMISSION',
        'RUNTIME_SELECTION_CLAUDE_PRODUCT_CHECK', 'RUNTIME_SELECTION_CLAUDE_MISSING')
    foreach ($id in $runtimeSelectionIds) {
        if (@($script:Results | Where-Object { $_.id -eq $id }).Count -eq 0) {
            $lines.Add(('{0,-18} {1}: not reached; the acceptance did not measure this row' -f 'NOT_MEASURED', $id))
        }
    }
    foreach ($status in @('PASS', 'N/A', 'FAIL', 'SKIP', 'SKIP_STOP_WINDOW')) {
        foreach ($entry in @($script:Results | Where-Object { $_.status -eq $status })) {
            $lines.Add(('{0,-18} {1}: {2}' -f $entry.status, $entry.id, $entry.detail))
        }
    }
    $lines.Add('')
    $lines.Add("exit code: $(if ($failed) { 1 } else { 0 })")
    [IO.File]::WriteAllLines((Join-Path $logRoot 'report.txt'), $lines, $script:Utf8)
    return $failed
}

# --------------------------------------------------------------------------------------
# main
# --------------------------------------------------------------------------------------

$packageRoot = $null
$exitCode = 0
try {
    Assert-ShortWorkRoot
    Set-Content -LiteralPath (Join-Path $script:Paths['logs'] 'report.txt') -Value 'acceptance started' -Encoding UTF8

    # The Claude opt-in is the installer's decision, never the harness's. Strip whatever this
    # process inherited from the parent shell before any child starts (Invoke-Manager and
    # Start-LoomConsole strip it again per child) and record that fact in the report.
    $inheritedClaudeOptIn = Clear-InheritedClaudeRuntimeEnvironment
    $script:Evidence['claudeRuntimeEnvironment'] = [ordered]@{
        variable = $script:ClaudeRuntimeEnvName
        inheritedFromParent = $null -ne $inheritedClaudeOptIn
        inheritedValueRecorded = $false
        setByHarness = $false
        decisionOwner = 'installer (scripts/manage-loom-personal.ps1 Set-ClaudeRuntimeEnvironment)'
    }
    $runtimeSelectionEnvDetail = if ($null -ne $inheritedClaudeOptIn) {
        "an inherited {0} was removed from the acceptance process; every child instance starts with it unset and only the installer may set it" -f $script:ClaudeRuntimeEnvName
    } else {
        "{0} was unset in the parent environment; every child instance starts with it unset and only the installer may set it" -f $script:ClaudeRuntimeEnvName
    }
    Add-Result 'RUNTIME_SELECTION_ENV' 'PASS' $runtimeSelectionEnvDetail

    if ($script:InstallOnly) {
        # Install-only mode never reads, requires or sets a provider credential, and it never
        # starts a provider: the model lane belongs to the cloud VM real deepseek acceptance.
        Add-Result 'CREDENTIAL' 'N/A' 'install-only mode: provider credential and model lane are out of scope'
    } else {
        # FAIL_FAST: the credential is read from the environment only and never echoed.
        $credential = $env:OCT_API_KEY
        if (-not $credential -or $credential.Trim().Length -eq 0) {
            Add-Result 'CREDENTIAL' 'FAIL' 'OCT_API_KEY is not set in this process; FAIL_FAST before install'
            $exitCode = 2
            throw 'FAIL_FAST: OCT_API_KEY is missing.'
        }
        Add-Secret $credential
        $credential = $null
        Add-Result 'CREDENTIAL' 'PASS' 'OCT_API_KEY present and held only in the process environment'
    }

    $packageRoot = Expand-Package
    Add-Result 'EXTRACT' 'PASS' "package extracted under $($script:Paths['work'])"

    # The fake codex/claude CLI stubs are written once, under <workRoot>\fakecli, and removed
    # in the finally block below. They are only put on PATH for the two instances that need
    # them (the default all-four instance here and the Claude-only instance in group C); the
    # pi,dsh group and the missing-Claude group deliberately run without them.
    [void](Initialize-FakeCliStubs)

    $installation = $null
    $primaryPathBeforeStubs = $null
    try {
        # The default install reports four Runtimes but the runner ships neither codex nor
        # claude, so this instance is installed, started and measured with the stubs on PATH.
        $primaryPathBeforeStubs = Push-FakeCliPath
        $script:Evidence['runtimeSelectionDefaultFakeCli'] = [ordered]@{
            directory = $script:FakeCliPath
            appliedTo = 'default all-four instance: install, start and RUNTIME_SELECTION measure'
        }
        $installation = Install-Package $script:InstallDirectory $script:DataDirectory $Port $script:Paths['logs'] $null
        $script:Evidence['installation'] = $installation
        Add-Result 'INSTALL' 'PASS' ("installed {0} on port {1}" -f $installation.current, $Port)

        $script:Launcher = Start-LoomConsole $script:InstallDirectory $script:Paths['logs'] 'server'
        $script:Evidence['listener'] = Wait-ServerReady $script:Launcher $Port $script:InstallDirectory
        Add-Result 'START' 'PASS' "installed Server answers $($script:Origin)/"

        $script:AdminToken = Get-AdministratorToken $script:DataDirectory
        $script:SessionToken = Connect-Administrator $script:Origin $script:AdminToken
        $script:Evidence['app'] = [ordered]@{ name = [string](Get-Value (Invoke-CoreRequest 'app.info' ([ordered]@{})) 'name') }
        Add-Result 'LOGIN' 'PASS' 'administrator token accepted by /api/v1/login'

        # A. the default install this run started: exactly the four shipped Runtimes.
        Invoke-RuntimeSelectionCheck
    } finally {
        # PATH is restored as soon as the default instance is measured: every later group and
        # every later acceptance step must see the untouched PATH unless it asks for the
        # stubs itself.
        Pop-FakeCliPath $primaryPathBeforeStubs
    }

    # B. an independent `-Runtimes pi,dsh` instance: exactly pi and deepseek-harness (no
    #    fake CLI needed).
    # C. an independent `-Runtimes claude` instance: exactly claude-code-cli AND an
    #    admission that allows Runtime use, measured with the fake claude stub on PATH.
    # D. an independent `-Runtimes claude` instance with NO claude CLI reachable: the list
    #    request must succeed; an empty list is a PASS carrying the product follow-up.
    # Each group runs while the primary instance is still up, on its own port, install,
    # data and log directories, and each one stops and cleans its own instance in its own
    # finally block (Invoke-IsolatedRuntimeSelection), so the listeners never overlap after
    # the rows are judged and a leaked extra instance is impossible. A failure in one group
    # never prevents the others from being measured.
    Invoke-RuntimeSelectionPiDshCheck
    Invoke-RuntimeSelectionClaudeCheck
    Invoke-RuntimeSelectionClaudeMissingCheck

    $agentId = if ($script:InstallOnly) { Select-InstallOnlyMember } else { Select-MemberAndModel }
    $threadId = New-Camp $agentId "Windows real install acceptance $((Get-Date).ToString('yyyyMMdd-HHmmss'))"
    Add-Result 'CAMP' 'PASS' "created thread $threadId"

    if ($script:InstallOnly) {
        # No model message, no docx turn, no Mission and no preview: those rows are N/A
        # because the model lane runs in the cloud VM real deepseek acceptance instead.
        $modelLaneDetail = 'N/A on Windows Actions: the model lane is covered by the cloud VM real deepseek acceptance; this install-only run sends no model message, no docx turn and no pptx Mission'
        foreach ($id in @('REAL_MODEL_IDENTITY', 'REAL_MODEL', 'DOCX_MARKER')) {
            Add-Result $id 'N/A' $modelLaneDetail
        }
        Invoke-PptxUploadInstallOnly $threadId
        Add-Result 'PPTX_PREVIEW' 'N/A' 'N/A on Windows Actions: no Mission and no artifact preview are created here; the pptx preview lane belongs to the cloud VM real deepseek acceptance'
        Invoke-StopCheckInstallOnly $threadId $agentId
    } else {
        Invoke-RealModelTurn $threadId $agentId
        Invoke-DocxCheck $threadId $agentId
        Test-PptxPreviewInterface $threadId $agentId
        Invoke-StopCheck $threadId $agentId
    }
} catch {
    Add-Result 'ACCEPTANCE' 'FAIL' (Hide-Secrets $_.Exception.Message)
    # No selection row may silently disappear when the run aborts before reaching it:
    # a step that never ran is a FAIL, never a SKIP (the rows are only added when absent).
    foreach ($id in @('RUNTIME_SELECTION', 'RUNTIME_SELECTION_PI_DSH', 'RUNTIME_SELECTION_CLAUDE',
            'RUNTIME_SELECTION_CLAUDE_ADMISSION', 'RUNTIME_SELECTION_CLAUDE_PRODUCT_CHECK',
            'RUNTIME_SELECTION_CLAUDE_MISSING')) {
        if (@($script:Results | Where-Object { $_.id -eq $id }).Count -eq 0) {
            Add-Result $id 'FAIL' 'the acceptance aborted before this row could be measured'
        }
    }
} finally {
    # The isolated instances tear themselves down inside Invoke-IsolatedRuntimeSelection,
    # including their directories, and that helper also stops a half-started instance in
    # its own finally. This block restores the request origin, so a later teardown or report
    # can never talk to an isolated listener, and then removes the fake CLI stubs.
    Use-RequestOrigin $script:Origin
    try { if ($script:Launcher) { [void](Stop-LoomConsole $script:Launcher $Port 'STOP_CONSOLE') } } catch {
        Add-Result 'STOP_CONSOLE' 'FAIL' (Hide-Secrets $_.Exception.Message)
    }
    # The fake codex/claude stubs are throwaway: they are removed here whether the run passed,
    # failed or threw, and their PATH is restored first (Remove-FakeCliStubs does both). A
    # stub that survives is reported as a FAIL by that function itself.
    try {
        [void](Remove-FakeCliStubs)
    } catch {
        Add-Result 'RUNTIME_SELECTION_FAKE_CLI_CLEANUP' 'FAIL' (Hide-Secrets $_.Exception.Message)
    }
    try {
        $failed = Write-AcceptanceArtifacts
        if ($failed -and $exitCode -eq 0) { $exitCode = 1 }
    } catch {
        Write-Host ('log collection failed: ' + (Hide-Secrets $_.Exception.Message))
        if ($exitCode -eq 0) { $exitCode = 1 }
    }
}

$passed = @($script:Results | Where-Object { $_.status -eq 'PASS' }).Count
$notApplicable = @($script:Results | Where-Object { $_.status -eq 'N/A' }).Count
$skipped = @($script:Results | Where-Object { $_.status -like 'SKIP*' }).Count
$failed = @($script:Results | Where-Object { $_.status -eq 'FAIL' }).Count
Write-Host ''
Write-Host ("acceptance: {0} PASS / {1} N/A / {2} SKIP / {3} FAIL; logs in {4}" -f $passed, $notApplicable, $skipped, $failed, $script:Paths['logs'])
exit $exitCode
