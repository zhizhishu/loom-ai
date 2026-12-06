[CmdletBinding()]
param(
    [ValidateSet('Install', 'Start', 'Portable', 'Rollback', 'Status')]
    [string]$Action = 'Install',
    [string]$PackageDirectory = $PSScriptRoot,
    [string]$InstallDirectory = (Join-Path $env:LOCALAPPDATA 'Programs\LOOM-Personal'),
    [string]$DataDirectory,
    [ValidateRange(1024, 65535)][int]$Port = 64852,
    # Comma-separated runtimes for this personal installation. Short names
    # (codex, pi, dsh, claude) and canonical AdapterKind ids are both accepted.
    # Empty means "not chosen yet": install keeps the saved selection, the first
    # interactive install asks, and every non-interactive path defaults to all.
    [string]$Runtimes
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ([Environment]::OSVersion.Platform -ne 'Win32NT' -or -not [Environment]::Is64BitOperatingSystem) {
    throw 'LOOM requires Windows x64.'
}
$utf8 = New-Object Text.UTF8Encoding($false)

# Installation-time runtime selection (light edition). Every runtime is always
# copied; this only decides which ones the launcher advertises to LOOM through
# LOOM_ENABLED_RUNTIMES. Canonical order is the AdapterKind order used by the
# product catalog, so the exported list is stable across platforms.
$runtimeAliases = [ordered]@{
    'codex-cli' = @('codex', 'codex-cli')
    'pi' = @('pi')
    'deepseek-harness' = @('dsh', 'deepseek-harness', 'deepseek', 'harness')
    'claude-code-cli' = @('claude', 'claude-code', 'claude-code-cli')
}
$defaultRuntimes = @('codex-cli', 'pi', 'deepseek-harness', 'claude-code-cli')

function ConvertFrom-RuntimeSelection([string]$Value) {
    # Returns $null for an empty value so the caller keeps the saved selection
    # or the all-four default; a name that is not a known runtime is rejected
    # instead of silently narrowing the installation.
    foreach ($token in ($Value -split '[,;\s]+')) {
        if ($token.Trim()) {
            $known = $false
            foreach ($entry in $runtimeAliases.GetEnumerator()) {
                if ($entry.Value -contains $token.Trim().ToLowerInvariant()) { $known = $true; break }
            }
            if (-not $known) { throw "Unknown LOOM runtime: $($token.Trim()). Use codex, pi, dsh or claude." }
        }
    }
    $chosen = New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    foreach ($part in ($Value -split '[,;\s]+')) {
        $token = $part.Trim().ToLowerInvariant()
        if (-not $token) { continue }
        $canonical = $null
        foreach ($entry in $runtimeAliases.GetEnumerator()) {
            foreach ($alias in $entry.Value) {
                if ($alias -eq $token) { $canonical = $entry.Key; break }
            }
            if ($canonical) { break }
        }
        if (-not $canonical) { continue }
        [void]$chosen.Add($canonical)
    }
    if ($chosen.Count -eq 0) { return $null }
    return @($defaultRuntimes | Where-Object { $chosen.Contains($_) })
}

function Get-CanonicalRuntimes($Selection) {
    # canonical string[] (AdapterKind order), the only shape written to
    # installation.json. Accepts a real array, a comma/semicolon/space string,
    # or a mixture of both, because older managers stored either form.
    $set = New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    foreach ($value in @($Selection)) {
        if ($null -eq $value) { continue }
        foreach ($token in ([string]$value -split '[,;\s]+')) {
            if (-not $token.Trim()) { continue }
            $token = $token.Trim().ToLowerInvariant()
            $canonical = $null
            foreach ($entry in $runtimeAliases.GetEnumerator()) {
                if ($entry.Value -contains $token) { $canonical = $entry.Key; break }
            }
            if ($canonical) { [void]$set.Add($canonical) }
            elseif (-not $set.Contains($token)) { [void]$set.Add($token) }
        }
    }
    if ($set.Count -eq 0) { return $defaultRuntimes }
    return @($defaultRuntimes | Where-Object { $set.Contains($_) })
}

function Format-RuntimeSelection($Selection) {
    # Canonical comma list for LOOM_ENABLED_RUNTIMES. The comma is emitted as a
    # single-element array so PowerShell does not unroll the result into a plain
    # string; callers that write JSON must pass it through Get-CanonicalRuntimes.
    $canonical = @(Get-CanonicalRuntimes $Selection)
    if ($canonical.Count -eq 0) { $canonical = @($defaultRuntimes) }
    return (,$(($canonical) -join ','))
}

function Test-RuntimeSelected($Selection, [string]$Canonical) {
    # True when the (already validated) effective selection contains the given
    # canonical AdapterKind id. Used to derive the Claude opt-in from exactly the
    # same selection the launcher exports, never from a separate saved field.
    foreach ($name in @(Get-CanonicalRuntimes $Selection)) {
        if ([string]::Equals([string]$name, $Canonical, [StringComparison]::OrdinalIgnoreCase)) { return $true }
    }
    return $false
}

function Set-ClaudeRuntimeEnvironment($Selection) {
    # Claude Code is disabled by product policy unless the Server process is
    # explicitly opted in with LOOM_CLAUDE_RUNTIME_ENABLED=1. For an installed
    # launch the installer decides it: selecting claude-code-cli at install time
    # (or on Start) sets the variable, a selection without it must not set it.
    # The variable is removed rather than set to 0 so a value inherited from the
    # console that launched LOOM can never leak into a non-Claude launch, and it
    # is never written to installation.json.
    Remove-Item Env:\LOOM_CLAUDE_RUNTIME_ENABLED -ErrorAction SilentlyContinue
    if (Test-RuntimeSelected $Selection 'claude-code-cli') { $env:LOOM_CLAUDE_RUNTIME_ENABLED = '1' }
}

function Select-RuntimesInteractively([string]$DefaultList) {
    if (-not [Environment]::UserInteractive -or [Console]::IsInputRedirected) { return $null }
    Write-Host ''
    Write-Host 'Light edition: choose the runtimes to enable at launch.'
    for ($i = 0; $i -lt $runtimeAliases.Count; $i++) {
        $canonical = @($runtimeAliases.Keys)[$i]
        $alias = $runtimeAliases[$canonical][0]
        $label = "$alias / $canonical"
        Write-Host "  $($i + 1). $label"
    }
    Write-Host 'Enter numbers separated by commas, or press Enter to enable all four.'
    $answer = $null
    try { $answer = Read-Host 'Runtimes' } catch { return $null }
    if (-not $answer -or -not $answer.Trim()) { return (ConvertFrom-RuntimeSelection $DefaultList) }
    $names = New-Object 'Collections.Generic.List[string]'
    foreach ($token in ($answer -split '[,;\s]+')) {
        $token = $token.Trim()
        if (-not $token) { continue }
        if ($token -match '^\d+$') {
            $index = [int]$token - 1
            if ($index -ge 0 -and $index -lt $runtimeAliases.Count) { $names.Add(@($runtimeAliases.Keys)[$index]) }
        } else { $names.Add($token) }
    }
    return (ConvertFrom-RuntimeSelection ($names -join ','))
}

function Test-StateKey($State, [string]$Name) {
    # Key lookup that works for every dictionary shape Read-Json can return:
    # PowerShell 5.1's JavaScriptSerializer dictionary (Dictionary[string,object])
    # exposes ContainsKey but not Contains, Hashtable/OrderedDictionary expose
    # both, and PS 6+ -AsHashtable is a plain Hashtable. Scan Keys so no single
    # method name is assumed.
    foreach ($key in @($State.Keys)) {
        if ([string]::Equals([string]$key, $Name, [StringComparison]::OrdinalIgnoreCase)) { return $true }
    }
    return $false
}

function Test-SavedKey($State, [string]$Name) {
    if (-not $State) { return $false }
    if ($State -is [Collections.IDictionary]) { return Test-StateKey $State $Name }
    return $null -ne $State.PSObject.Properties[$Name]
}

function Get-SavedValue($State, [string]$Name) {
    # StrictMode-safe read of installation.json properties that older versions
    # may not have written yet.
    if (-not $State) { return $null }
    if ($State -is [Collections.IDictionary]) {
        if (Test-StateKey $State $Name) { return $State[$Name] }
        return $null
    }
    $property = $State.PSObject.Properties[$Name]
    if ($property) { return $property.Value }
    return $null
}

function Get-SavedRuntimes($State) {
    # StrictMode-safe read of the optional installation.json runtime selection.
    if (-not $State) { return $null }
    if ($State -is [Collections.IDictionary]) {
        if (Test-StateKey $State 'runtimes') { return $State['runtimes'] }
        return $null
    }
    $property = $State.PSObject.Properties['runtimes']
    if ($property) { return $property.Value }
    return $null
}

function Set-SavedRuntimes($State, $Selection) {
    # installation.json always stores the selection as a canonical JSON array
    # (["codex-cli","pi"]), never a single comma-joined string, so upgrades and
    # Start can read it back without guessing.
    # A state file written before the light edition has no runtimes property:
    # adding it through the ordered-dictionary route works for every shape
    # Read-Json can produce (hashtable, generic dictionary, PSCustomObject).
    $canonical = @(Get-CanonicalRuntimes $Selection)
    if ($State -is [Collections.IDictionary]) { $State['runtimes'] = $canonical }
    elseif ($State.PSObject.Properties['runtimes']) { $State.runtimes = $canonical }
    else {
        $null = $State.PSObject.Properties.Add([Management.Automation.PSNoteProperty]::new('runtimes', $canonical))
    }
}

function Set-SavedValue($State, [string]$Name, $Value) {
    # StrictMode/legacy-safe property write for installation.json. PowerShell 5.1
    # Read-Json returns a JavaScriptSerializer dictionary, where `$State.x = v`
    # fails outright when x is absent; an ordered dictionary accepts assignments
    # that insert the new key.
    $entries = New-Object 'Collections.Specialized.OrderedDictionary' ([StringComparer]::OrdinalIgnoreCase)
    if ($State -is [Collections.IDictionary]) {
        foreach ($key in @($State.Keys)) { $entries[$key] = $State[$key] }
    } else {
        foreach ($property in $State.PSObject.Properties) { $entries[$property.Name] = $property.Value }
    }
    $entries[$Name] = $Value
    return $entries
}

function Resolve-Directory([string]$Value) {
    if (-not [IO.Path]::IsPathRooted($Value) -or $Value -match '(^|[\\/])\.\.?([\\/]|$)') {
        throw 'Use an absolute directory without . or .. segments.'
    }
    $resolved = [IO.Path]::GetFullPath($Value).TrimEnd('\', '/')
    if ($resolved -eq [IO.Path]::GetPathRoot($resolved).TrimEnd('\', '/')) { throw 'A drive root cannot be used.' }
    $part = $resolved
    while ($part) {
        if (Test-Path -LiteralPath $part) {
            if ((Get-Item -LiteralPath $part -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw "Linked directories are not supported: $part"
            }
        }
        $parent = [IO.Directory]::GetParent($part)
        $part = if ($parent) { $parent.FullName } else { $null }
    }
    return $resolved
}

function Read-Json([string]$Path) {
    $json = [IO.File]::ReadAllText($Path)
    if ($PSVersionTable.PSVersion.Major -ge 6) { return ($json | ConvertFrom-Json -AsHashtable) }
    # A PSCustomObject with thousands of long property names is quadratic on
    # Windows PowerShell 5.1. Use the framework JSON dictionary there.
    Add-Type -AssemblyName System.Web.Extensions
    $serializer = New-Object Web.Script.Serialization.JavaScriptSerializer
    $serializer.MaxJsonLength = 16777216
    return $serializer.DeserializeObject($json)
}

function File-Hash([string]$Path) {
    $hash = [Security.Cryptography.SHA256]::Create()
    # Windows PowerShell 5.1 still applies MAX_PATH to ordinary FileStream
    # paths. Pi dependencies legitimately exceed it in a Downloads folder.
    $nativePath = if ($Path.StartsWith('\\')) { '\\?\UNC\' + $Path.Substring(2) } else { '\\?\' + $Path }
    $stream = [IO.File]::OpenRead($nativePath)
    try { return [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
    finally { $stream.Dispose(); $hash.Dispose() }
}

function Package-Files([string]$Root) {
    $queue = New-Object 'Collections.Generic.Queue[string]'
    $nativeRoot = if ($Root.StartsWith('\\')) { '\\?\UNC\' + $Root.Substring(2) } else { '\\?\' + $Root }
    $queue.Enqueue($nativeRoot)
    $found = New-Object 'Collections.Generic.List[string]'
    while ($queue.Count) {
        foreach ($path_ in [IO.Directory]::EnumerateFileSystemEntries($queue.Dequeue())) {
            $attributes = [IO.File]::GetAttributes($path_)
            if ($attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw "Package contains a linked path: $path_"
            }
            if ($attributes -band [IO.FileAttributes]::Directory) { $queue.Enqueue($path_) }
            elseif ($path_.StartsWith('\\?\UNC\')) { $found.Add('\\' + $path_.Substring(8)) }
            else { $found.Add($path_.Substring(4)) }
        }
    }
    # One object, not 33k pipeline items: the closure check walks this list.
    return ,$found
}

# Serial batch hasher used by the parallel closure check. One SHA-256 instance
# per worker, an explicit Initialize() before every file, and the bytes still
# read in full. Nothing here skips a file or trusts a timestamp.
$closureWorker = {
    param([string[]]$Relative, [string[]]$Native, [string[]]$Expected)
    $algorithm = [Security.Cryptography.SHA256]::Create()
    $count = 0
    $bytes = 0L
    $damaged = New-Object 'Collections.Generic.List[string]'
    try {
        for ($i = 0; $i -lt $Relative.Count; $i++) {
            $stream = [IO.File]::OpenRead($Native[$i])
            try {
                $bytes += $stream.Length
                $algorithm.Initialize()
                $digest = $algorithm.ComputeHash($stream)
            } finally { $stream.Dispose() }
            if ([BitConverter]::ToString($digest).Replace('-', '') -cne $Expected[$i]) { $damaged.Add($Relative[$i]) }
            $count++
        }
    } finally { $algorithm.Dispose() }
    , @($count, $bytes, $damaged.ToArray())
}

# Full closure check over every file in the package, in parallel batches.
# Every byte of the packaged closure is read and compared to the manifest; the
# only change against the serial version is that the same work is spread over
# ProcessorCount workers instead of one PowerShell statement stream.
function Verify-Closure([string]$Root, $Manifest, $Allowed) {
    $hashes = $Manifest.files
    $relative = New-Object 'Collections.Generic.List[string]'
    $native = New-Object 'Collections.Generic.List[string]'
    $expected = New-Object 'Collections.Generic.List[string]'
    $seen = New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    foreach ($file in (Package-Files $Root)) {
        $name = $file.Substring($Root.Length + 1).Replace('\', '/')
        if ($name -eq 'candidate-manifest.json') { continue }
        if (-not $Allowed.Contains($name)) { throw "Unexpected package file: $name" }
        if (-not $hashes.ContainsKey($name)) { throw "Package file list is invalid: $name" }
        $relative.Add($name)
        $native.Add('\\?\' + $file)
        $expected.Add($hashes[$name].ToUpperInvariant())
        [void]$seen.Add($name)
    }
    if ($seen.Count -ne $Allowed.Count) { throw 'Package files are missing. Extract the complete download again.' }
    $degree = [Math]::Min([Math]::Max(1, [Environment]::ProcessorCount), 8)
    $batch = [Math]::Max(64, [int][Math]::Ceiling($relative.Count / ($degree * 4)))
    $batches = New-Object 'Collections.Generic.List[object]'
    for ($start = 0; $start -lt $relative.Count; $start += $batch) {
        $take = [Math]::Min($batch, $relative.Count - $start)
        $batches.Add(@($relative.GetRange($start, $take).ToArray(),
            $native.GetRange($start, $take).ToArray(), $expected.GetRange($start, $take).ToArray()))
    }
    $pool = [runspacefactory]::CreateRunspacePool(1, [Math]::Min($degree, $batches.Count))
    $pool.Open()
    try {
        $handles = New-Object 'Collections.Generic.List[object]'
        foreach ($work in $batches) {
            $shell = [powershell]::Create()
            $shell.RunspacePool = $pool
            [void]$shell.AddScript($closureWorker).AddArgument($work[0]).AddArgument($work[1]).AddArgument($work[2])
            $handles.Add([pscustomobject]@{ Shell = $shell; Handle = $shell.BeginInvoke() })
        }
        $count = 0
        $bytes = 0L
        $damaged = New-Object 'Collections.Generic.List[string]'
        foreach ($item in $handles) {
            try {
                $result = @($item.Shell.EndInvoke($item.Handle))
                if ($result.Count -ne 1) {
                    $detail = if ($item.Shell.Streams.Error.Count) { $item.Shell.Streams.Error[0].ToString() } else { 'no result' }
                    throw "Package verification worker failed: $detail"
                }
                $count += $result[0][0]
                $bytes += $result[0][1]
                if ($result[0][2]) { foreach ($name in $result[0][2]) { $damaged.Add($name) } }
            } finally { $item.Shell.Dispose() }
        }
        if ($damaged.Count) {
            throw "Damaged package file: $($damaged[0])"
        }
        if ($count -ne $Allowed.Count) { throw 'Package files are missing. Extract the complete download again.' }
    } finally {
        $pool.Close()
        $pool.Dispose()
    }
    return $bytes
}

function Verify-Package([string]$Root, [switch]$Installed, [switch]$EntryCheckOnly) {
    $Root = Resolve-Directory $Root
    $manifestPath = Join-Path $Root 'candidate-manifest.json'
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) { throw 'Extract the complete LOOM package before installing.' }
    $manifest = Read-Json $manifestPath
    if ($manifest.target -cne 'windows-x64' -or $manifest.commit -cnotmatch '^[0-9a-f]{40}$' -or
        $manifest.qualification -cne 'isolated-personal-development-preview' -or $manifest.dailyDataIncluded) {
        throw 'This is not a supported LOOM personal package.'
    }
    $allowed = New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    foreach ($entry in $manifest.files.GetEnumerator()) {
        $relative = $entry.Key
        if ($relative -match '[:\\]' -or [IO.Path]::IsPathRooted($relative) -or
            @($relative.Split('/') | Where-Object { $_ -in @('', '.', '..') }).Count -or
            $entry.Value -cnotmatch '^[0-9a-f]{64}$' -or -not $allowed.Add($relative)) {
            throw 'Package file list is invalid.'
        }
    }
    # The common closure every LOOM package carries, whatever generation of
    # program names it ships. Checked on install and on installed start alike.
    foreach ($required in @('loom-node.exe', 'web-ui/index.html', 'Start-Loom.cmd', 'LICENSE')) {
        if (-not $allowed.Contains($required)) { throw "Package is incomplete: $required" }
    }
    # Program names are the one part of the closure that depends on the
    # version's own manifest, so the requirement differs by purpose:
    #
    # * A package being installed or upgraded to is a new package. It must ship
    #   the current loom* program names; a legacy rovai*-only package is
    #   rejected here and can never become an installation.
    # * An installed version being verified is bound by its own manifest. It may
    #   predate the LOOM rename, so its rovai* spelling is what must resolve,
    #   and demanding loom* here would make rollback compatibility unreachable.
    #
    # Get-ProgramKey is the single resolver for both spellings; these two calls
    # only decide which spellings are admissible for the caller's purpose.
    $programs = $null
    if ($Installed) {
        $programs = @(foreach ($base in @('loom-server', 'loom-host', 'loom-core', 'loom')) {
            $key = Get-ProgramKey $manifest $base
            if (-not $key) {
                throw "Package is incomplete: $($base -replace '^loom', 'rovai').exe or $base.exe"
            }
            $key
        })
    } else {
        foreach ($required in @('loom-server.exe', 'loom-host.exe', 'loom-core.exe', 'loom.exe')) {
            if (-not $allowed.Contains($required)) { throw "Package is incomplete: $required" }
        }
    }
    if ($manifest.ContainsKey('computerRuntime')) {
        foreach ($required in @('runtime/computer/computer-bundle.json', 'runtime/computer/python/python.exe',
            'runtime/computer/python/python314._pth', 'runtime/computer/host_desktop.py',
            'runtime/computer/mcp_bridge.py', 'runtime/computer/THIRD-PARTY-NOTICES.txt')) {
            if (-not $allowed.Contains($required)) { throw "Computer runtime is incomplete: $required" }
        }
    }
    if ($manifest.ContainsKey('dshHookExecutor')) {
        $hook = $manifest.dshHookExecutor
        foreach ($required in @('runtime/dsh-hook-executor/hook-executor-bundle.json',
            'runtime/dsh-hook-executor/executor.mjs', 'runtime/dsh-hook-executor/verify.mjs',
            'runtime/dsh-hook-executor/package.json', 'runtime/dsh-hook-executor/package-lock.json',
            'runtime/dsh-hook-executor/THIRD-PARTY-NOTICES.txt')) {
            if (-not $allowed.Contains($required)) { throw "DSH Hook runtime is incomplete: $required" }
        }
        if ($hook.manifestSha256 -cnotmatch '^[0-9a-f]{64}$' -or
            $hook.manifestSha256 -cne $manifest.files.'runtime/dsh-hook-executor/hook-executor-bundle.json') {
            throw 'DSH Hook manifest does not match the package file list.'
        }
    }
    if ($manifest.ContainsKey('dshRuntime')) {
        $dsh = $manifest.dshRuntime
        foreach ($required in @('runtime/dsh/dsh-runtime-bundle.json', 'runtime/dsh/dsh.cmd',
            'runtime/dsh/node/node.exe', 'runtime/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js')) {
            if (-not $allowed.Contains($required)) { throw "DSH runtime is incomplete: $required" }
        }
        if ($dsh.platform -cne 'windows' -or $dsh.arch -cne 'x86_64' -or
            $dsh.manifestSha256 -cnotmatch '^[0-9a-f]{64}$' -or
            $dsh.manifestSha256 -cne $manifest.files.'runtime/dsh/dsh-runtime-bundle.json') {
            throw 'DSH runtime manifest does not match the package file list.'
        }
    }
    if ($EntryCheckOnly) {
        # Start runs on every launch, so it rechecks only entry points instead of
        # rereading thousands of Pi dependency files; the whole closure was
        # verified before activation. Only Start passes this switch: Rollback and
        # Install take the full closure path below.
        # $programs holds exactly one key per Server/Host/Core/CLI slot, resolved
        # from this version's own manifest above, so each entry point is
        # re-verified under the spelling the version actually shipped.
        $entries = @($programs) +
            @('web-ui/index.html') +
            @($allowed | Where-Object { $_.StartsWith('runtime/computer/', [StringComparison]::Ordinal) }) +
            @($allowed | Where-Object {
                $_ -match '^runtime/dsh-hook-executor/(hook-executor-bundle\.json|executor\.mjs|verify\.mjs|package(?:-lock)?\.json|THIRD-PARTY-NOTICES\.txt)$'
            })
        $entries += 'runtime/pi/node/node.exe'
        if ($manifest.ContainsKey('dshRuntime')) {
            $entries += @('runtime/dsh/dsh-runtime-bundle.json', 'runtime/dsh/dsh.cmd', 'runtime/dsh/node/node.exe')
        }
        foreach ($relative in $entries) {
            $file = Resolve-Directory (Join-Path $Root $relative)
            if ((File-Hash $file) -cne $manifest.files[$relative]) { throw "Damaged program file: $relative" }
        }
        return $manifest
    }
    [void](Verify-Closure $Root $manifest $allowed)
    return $manifest
}

function Get-ProgramKey($Manifest, [string]$BaseName) {
    # The manifest file map is the authority for which program spelling a given
    # version actually ships: a package built before the LOOM rename lists
    # rovai-server.exe, a current one lists loom-server.exe. Resolve by the
    # version's own file list so an older installed version is still readable;
    # never assume the current spelling and never fall back to one that the
    # manifest does not declare.
    foreach ($candidate in @("$BaseName.exe", "$($BaseName -replace '^loom', 'rovai').exe")) {
        if ($Manifest.files.ContainsKey($candidate)) { return $candidate }
    }
    return $null
}

function Get-ServerProgramKey($Manifest) {
    # The Server is the program the launcher starts, so its key is required.
    $key = Get-ProgramKey $Manifest 'loom-server'
    if (-not $key) { throw 'Package is incomplete: no Server program in the file list.' }
    return $key
}

function Write-AtomicJson([string]$Path, $Value) {
    $temp = $Path + '.new-' + [Guid]::NewGuid().ToString('N')
    [IO.File]::WriteAllText($temp, ($Value | ConvertTo-Json -Depth 8), $utf8)
    try {
        if (Test-Path -LiteralPath $Path) { [IO.File]::Replace($temp, $Path, [NullString]::Value) }
        else { [IO.File]::Move($temp, $Path) }
    } finally {
        if (Test-Path -LiteralPath $temp) { [IO.File]::Delete($temp) }
    }
}

function Read-State([string]$Root) {
    $state = Read-Json (Join-Path $Root 'installation.json')
    foreach ($required in @('schema', 'current', 'previous', 'lastStarted', 'dataDirectory', 'port')) {
        if (-not (Test-SavedKey $state $required)) { throw 'LOOM installation information is invalid.' }
    }
    $previous = Get-SavedValue $state 'previous'
    $lastStarted = Get-SavedValue $state 'lastStarted'
    if ((Get-SavedValue $state 'schema') -ne 1 -or (Get-SavedValue $state 'current') -cnotmatch '^[0-9a-f]{40}$' -or
        ($previous -and $previous -cnotmatch '^[0-9a-f]{40}$') -or
        ($lastStarted -and $lastStarted -cnotmatch '^[0-9a-f]{40}$') -or
        (Get-SavedValue $state 'port') -lt 1024 -or (Get-SavedValue $state 'port') -gt 65535) { throw 'LOOM installation information is invalid.' }
    [void](Resolve-Directory (Get-SavedValue $state 'dataDirectory'))
    return $state
}

function Assert-DataSeparate([string]$DataRoot, [string]$ProgramRoot) {
    if ($DataRoot.Equals($ProgramRoot, [StringComparison]::OrdinalIgnoreCase) -or
        $DataRoot.StartsWith($ProgramRoot + '\', [StringComparison]::OrdinalIgnoreCase) -or
        $ProgramRoot.StartsWith($DataRoot + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Keep program files and personal data in separate directories.'
    }
}

function Assert-Stopped([string]$Root) {
    # Both naming generations are watched, still restricted to this installation
    # tree: an upgrade launched over an older Rovai-named program must not copy
    # files under a running Server. A process whose path cannot be read is left
    # alone rather than assumed to belong here.
    foreach ($process_ in @(Get-Process -Name 'loom-server', 'loom-host', 'rovai-server', 'rovai-host' -ErrorAction SilentlyContinue)) {
        if ($process_.Path -and $process_.Path.StartsWith($Root + '\', [StringComparison]::OrdinalIgnoreCase)) {
            throw 'Close this LOOM console before updating or switching versions.'
        }
    }
}

function Data-Contract($Manifest) {
    if (-not $Manifest.ContainsKey('dataContract')) { return $null }
    $value = $Manifest['dataContract']
    if ($value.version -cnotmatch '^[A-Za-z0-9_.-]+$' -or
        ($value.projectionSchema -isnot [int] -and $value.projectionSchema -isnot [long]) -or
        $value.projectionSchema -lt 1) { return $null }
    return "$($value.version):$($value.projectionSchema)"
}

function Run-Loom([string]$Root, [string]$DataRoot, [int]$ListenPort, $Manifest, $EnabledRuntimes) {
    Assert-DataSeparate $DataRoot $Root
    # Every packaged runtime stays installed; this list only tells LOOM which
    # ones this installation advertises to the Host and the web UI.
    $env:LOOM_ENABLED_RUNTIMES = Format-RuntimeSelection $EnabledRuntimes
    Set-ClaudeRuntimeEnvironment $EnabledRuntimes
    $env:ROVAI_EMBEDDED_PI_ROOT = Join-Path $Root 'runtime\pi'
    # Only fill the embedded DSH root when the user has not chosen one.
    if (-not $env:ROVAI_EMBEDDED_DSH_ROOT) { $env:ROVAI_EMBEDDED_DSH_ROOT = Join-Path $Root 'runtime\dsh' }
    $env:PI_CODING_AGENT_DIR = Join-Path $DataRoot 'runtime-home\pi'
    $env:CODEX_HOME = Join-Path $DataRoot 'runtime-home\codex'
    $env:CLAUDE_CONFIG_DIR = Join-Path $DataRoot 'runtime-home\claude'
    $env:DSH_HOME = Join-Path $DataRoot 'runtime-home\dsh'
    # Host-owned configuration only. The browser still requires independent
    # view/control consent; the assistant bridge still requires its own grant.
    if ($Manifest.ContainsKey('computerRuntime')) {
        $computer = Join-Path $Root 'runtime\computer'
        $env:LOOM_COMPUTER_PYTHON = Join-Path $computer 'python\python.exe'
        $env:LOOM_COMPUTER_HELPER = Join-Path $computer 'host_desktop.py'
        $env:LOOM_COMPUTER_AGENT_PYTHON = $env:LOOM_COMPUTER_PYTHON
        $env:LOOM_COMPUTER_AGENT_BRIDGE = Join-Path $computer 'mcp_bridge.py'
        $env:LOOM_COMPUTER_AGENT_PI_MCP = '1'
    }
    Write-Host "LOOM: http://127.0.0.1:$ListenPort/"
    Write-Host 'Keep this window open. Press Ctrl+C to stop.'
    Write-Host "Personal data: $DataRoot"
    Write-Host "Enabled runtimes: $($env:LOOM_ENABLED_RUNTIMES)"
    $claudeRuntime = if ($env:LOOM_CLAUDE_RUNTIME_ENABLED) { $env:LOOM_CLAUDE_RUNTIME_ENABLED } else { 'off' }
    Write-Host "Claude runtime: $claudeRuntime"
    # The native Server prepares its private data root, Skill library and MCP
    # path. Never create this directory with inherited ACLs in the launcher.
    # The program name is the one this version's manifest declares, so older
    # installations keep starting the executable they were installed with.
    & (Join-Path $Root (Get-ServerProgramKey $Manifest)) --data-dir $DataRoot --listen "127.0.0.1:$ListenPort"
    if ($LASTEXITCODE -ne 0) { throw "LOOM could not start (exit $LASTEXITCODE). Your data was kept." }
}

$InstallDirectory = Resolve-Directory $InstallDirectory
if ($Action -in @('Install', 'Portable')) {
    if (-not $PackageDirectory) { $PackageDirectory = $PSScriptRoot }
    $PackageDirectory = Resolve-Directory $PackageDirectory
}
$lease = $null
$incoming = $null
try {
    if ($Action -eq 'Portable') {
        $manifest = Verify-Package $PackageDirectory
        if (-not $DataDirectory) { $DataDirectory = Join-Path $env:LOCALAPPDATA 'LOOM\personal-preview-20261116' }
        # Portable has no installation.json. Use the explicit -Runtimes value
        # when one was accepted and otherwise the same default of all runtimes.
        $portableRuntimes = ConvertFrom-RuntimeSelection $Runtimes
        Run-Loom $PackageDirectory (Resolve-Directory $DataDirectory) $Port $manifest $portableRuntimes
        return
    }
    $manifest = if ($Action -eq 'Install') { Verify-Package $PackageDirectory } else { $null }
    $marker = Join-Path $InstallDirectory 'INSTALLER-V1'
    if (Test-Path -LiteralPath $InstallDirectory) {
        if (-not (Test-Path -LiteralPath $marker -PathType Leaf) -or
            [IO.File]::ReadAllText($marker).Trim() -cne 'loom-personal') { throw 'Choose a new folder for LOOM. This folder belongs to another installation.' }
    } elseif ($Action -eq 'Install') {
        [void][IO.Directory]::CreateDirectory($InstallDirectory)
        [IO.File]::WriteAllText($marker, "loom-personal`n", $utf8)
    } else { throw 'LOOM is not installed in this folder.' }
    try { $lease = [IO.File]::Open((Join-Path $InstallDirectory '.install-lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
    catch { throw 'LOOM is running or another installation is in progress. Close its console and try again.' }
    $statePath = Join-Path $InstallDirectory 'installation.json'
    # LOOM has not shipped a persistent personal installation yet. A state file
    # that cannot be read as the current format is ignored as a fresh install;
    # there is no legacy-format compatibility branch to maintain.
    $state = if (Test-Path -LiteralPath $statePath) {
        try { Read-State $InstallDirectory } catch { $null }
    } else { $null }

    if ($Action -eq 'Install') {
        Assert-Stopped $InstallDirectory
        if ($state) {
            if ($DataDirectory -and (Resolve-Directory $DataDirectory) -cne $state.dataDirectory) {
                throw 'An upgrade keeps the existing personal data directory.'
            }
            $DataDirectory = $state.dataDirectory
            $Port = $state.port
        } elseif (-not $DataDirectory) { $DataDirectory = Join-Path $env:LOCALAPPDATA 'LOOM\personal-preview-20261116' }
        # Runtime selection: an explicit -Runtimes wins, an upgrade keeps what
        # the owner saved, and only a first interactive install asks. Anything
        # unanswered, redirected or invalid stays on the safe four-runtime
        # default so unattended installs can never block or fail here.
        $requestedRuntimes = ConvertFrom-RuntimeSelection $Runtimes
        if ($requestedRuntimes) { $selectedRuntimes = $requestedRuntimes }
        elseif ($state) { $selectedRuntimes = @(Get-CanonicalRuntimes (Get-SavedRuntimes $state)) }
        elseif ([Environment]::UserInteractive -and -not [Console]::IsInputRedirected) {
            $picked = Select-RuntimesInteractively ($defaultRuntimes -join ',')
            $selectedRuntimes = if ($picked) { $picked } else { $defaultRuntimes }
        } else { $selectedRuntimes = $defaultRuntimes }
        $DataDirectory = Resolve-Directory $DataDirectory
        Assert-DataSeparate $DataDirectory $InstallDirectory
        Assert-DataSeparate $DataDirectory $PackageDirectory
        Assert-DataSeparate $InstallDirectory $PackageDirectory
        $releases = Join-Path $InstallDirectory 'versions'
        [void][IO.Directory]::CreateDirectory($releases)
        $destination = Join-Path $releases $manifest.commit
        if (Test-Path -LiteralPath $destination) {
            [void](Verify-Package $destination)
            if ((File-Hash (Join-Path $destination 'candidate-manifest.json')) -cne
                (File-Hash (Join-Path $PackageDirectory 'candidate-manifest.json'))) {
                throw 'This source version is already installed with different package contents.'
            }
        } else {
            $incoming = Join-Path $InstallDirectory ('.incoming-' + [Guid]::NewGuid().ToString('N'))
            # Robocopy preserves hidden dependencies and supports long paths
            # on stock Windows; /SL and /XJ never follow links during copying.
            & robocopy.exe $PackageDirectory $incoming /E /COPY:DAT /DCOPY:DAT /SL /XJ /R:0 /W:0 /NFL /NDL /NJH /NJS /NP | Out-Null
            if ($LASTEXITCODE -gt 7) { throw 'Package copy failed. The active version was kept.' }
            [void](Verify-Package $incoming)
            [IO.Directory]::Move($incoming, $destination)
            $incoming = $null
        }
        # Stable entry points never carry account data. All versions remain
        # available until the owner explicitly removes them.
        Copy-Item -LiteralPath $PSCommandPath -Destination (Join-Path $InstallDirectory 'Manage-Loom.ps1') -Force
        $launcher = "@echo off`r`nsetlocal EnableExtensions`r`npowershell.exe -NoLogo -NoProfile -File `"%~dp0Manage-Loom.ps1`" -Action Start -InstallDirectory `"%~dp0\`"`r`nif errorlevel 1 pause`r`n"
        [IO.File]::WriteAllText((Join-Path $InstallDirectory 'Start-Loom.cmd'), $launcher, $utf8)
        $rollback = $launcher.Replace('-Action Start ', '-Action Rollback ')
        [IO.File]::WriteAllText((Join-Path $InstallDirectory 'Rollback-Loom.cmd'), $rollback, $utf8)
        [IO.File]::WriteAllText((Join-Path $InstallDirectory 'Open-Loom.url'), "[InternetShortcut]`r`nURL=http://127.0.0.1:$Port/`r`n", $utf8)
        $previous = if ($state -and $state.current -ne $manifest.commit) { $state.current } elseif ($state) { $state.previous } else { $null }
        $lastStarted = if ($state) { $state.lastStarted } else { $null }
        # schema stays 1: this is an added JSON property, not a data-contract
        # change, and older managers simply ignore it.
        $state = [ordered]@{ schema = 1; current = $manifest.commit; previous = $previous; dataDirectory = $DataDirectory
            port = $Port; lastStarted = $lastStarted; runtimes = $defaultRuntimes }
        Set-SavedRuntimes $state $selectedRuntimes
        Write-AtomicJson $statePath $state
        Write-Host "LOOM installed. Open: $(Join-Path $InstallDirectory 'Start-Loom.cmd')"
        Write-Host "Personal data: $DataDirectory"
        Write-Host "Enabled runtimes: $($state.runtimes -join ',')"
    } elseif ($Action -eq 'Status') {
        if (-not $state) { throw 'LOOM installation did not finish. Run Install-Loom.cmd again.' }
        # Older installations predate the runtime selection; report the default
        # the launcher would actually export instead of a missing property.
        Set-SavedRuntimes $state (Get-SavedRuntimes $state)
        $state | ConvertTo-Json -Depth 4
    } elseif ($Action -eq 'Rollback') {
        if (-not $state -or -not $state.previous) { throw 'There is no previous version to switch to.' }
        Assert-Stopped $InstallDirectory
        # Both operands are already-installed versions, never a package being
        # installed. A rollback target installed before the LOOM rename ships
        # rovai* program names, so each side is resolved through its own
        # manifest with -Installed. Applying the strict new-package loom* name
        # list here would reject every legacy version and make rollback
        # impossible exactly where it is needed.
        #
        # The full closure is still verified for both versions: switching
        # versions is the one moment the program the owner will run changes
        # without a fresh download, so a damaged or tampered file must be caught
        # here. Rollback therefore never uses -EntryCheckOnly, and a launch-speed
        # shortcut cannot downgrade it.
        $current = Verify-Package (Join-Path $InstallDirectory "versions\$($state.current)") -Installed
        $previous = Verify-Package (Join-Path $InstallDirectory "versions\$($state.previous)") -Installed
        # Before a newer build ever starts, switching back cannot downgrade
        # data. Afterwards require the Core's declared data contract to match.
        if ($state.lastStarted -eq $state.current) {
            $currentContract = Data-Contract $current
            $previousContract = Data-Contract $previous
            if (-not $currentContract -or $currentContract -cne $previousContract) {
                throw 'The versions do not declare the same data format. Automatic rollback was not performed; LOOM does not migrate personal data, so keep this program or install a fresh data directory.'
            }
        }
        $from = $state.current
        # Rebuild instead of assigning: a legacy state may lack these properties
        # and PowerShell 5.1 dictionary state rejects writes to absent keys.
        $state = Set-SavedValue $state 'current' $state.previous
        $state = Set-SavedValue $state 'previous' $from
        Write-AtomicJson $statePath $state
        Write-Host 'Previous program version selected. Personal data was kept. Open Start-Loom.cmd to continue.'
    } elseif ($Action -eq 'Start') {
        if (-not $state) { throw 'LOOM installation did not finish. Run Install-Loom.cmd again.' }
        $release = Join-Path $InstallDirectory "versions\$($state.current)"
        # Start is the hot path: it rechecks entry points only, and the full
        # closure was verified when this version was installed or rolled back to.
        $selected = Verify-Package $release -Installed -EntryCheckOnly
        if ($state.lastStarted -and $state.lastStarted -ne $state.current) {
            $last = Verify-Package (Join-Path $InstallDirectory "versions\$($state.lastStarted)") -Installed -EntryCheckOnly
            # Compare the Server bytes of both versions by the key each version's
            # own manifest declares: an older rovai-named version and a current
            # loom-named one are the same program under a different name.
            $selectedServer = $selected.files[(Get-ServerProgramKey $selected)]
            $lastServer = $last.files[(Get-ServerProgramKey $last)]
            if ($lastServer -cne $selectedServer) {
                $selectedContract = Data-Contract $selected
                $lastContract = Data-Contract $last
                # Zero migration: the selected program may only open a store created by
                # exactly the same declared data contract (version + projection schema).
                # A newer projection is refused too, so a 189 package never upgrades a
                # 184/187/188 store; the owner reinstalls into a fresh data directory.
                if (-not $selectedContract -or -not $lastContract -or $selectedContract -cne $lastContract) {
                    throw 'This program cannot safely open data from the last-started version. LOOM does not migrate personal data: install the same data format or choose a new data directory for a fresh installation.'
                }
            }
        }
        $state = Set-SavedValue $state 'lastStarted' $state.current
        # An explicit -Runtimes on Start changes the saved choice; otherwise the
        # installation keeps the selection recorded at install time. Either way
        # the value is normalized and persisted here: a state file written
        # before the light edition has no runtimes property, and Start is the
        # first write path that upgrades it (schema stays 1). An absent or
        # unusable saved selection normalizes to the all-four default.
        $startRuntimes = ConvertFrom-RuntimeSelection $Runtimes
        if ($startRuntimes) { Set-SavedRuntimes $state $startRuntimes }
        else { Set-SavedRuntimes $state (Get-SavedRuntimes $state) }
        Write-AtomicJson $statePath $state
        Run-Loom $release $state.dataDirectory $state.port $selected (Format-RuntimeSelection (Get-SavedRuntimes $state))
    }
} finally {
    if ($incoming -and (Test-Path -LiteralPath $incoming)) {
        try { [IO.Directory]::Delete(('\\?\' + $incoming), $true) }
        catch { Write-Warning "The incomplete copy remains at $incoming. Your active version was kept." }
    }
    if ($lease) { $lease.Dispose() }
}
