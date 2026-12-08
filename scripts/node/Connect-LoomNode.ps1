# Loom Windows Node kit: connect or reconnect this machine.
#
# Pure ASCII on purpose: Windows PowerShell 5.1 reads a BOM-less script as ANSI.
#
# The pairing code never touches argv, the environment, a file, or a log. It is
# read once from a hidden interactive prompt or from the first stdin line and
# handed to loom-node only through its stdin pipe (--pair-code-stdin).
#
# Two optional devices are opt-in and mirror loom-node's own contract: the
# physical desktop is --computer-helper plus --computer-python, the virtual
# screen is the six LOOM_SHOWER_* values. See README.md before enabling either.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Server,
    [string]$DataDir = '',
    [string]$ComputerHelper = '',
    [string]$ComputerPython = '',
    [string]$ShowerSidecar = '',
    [string]$ShowerNode = ''
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$connectPath = '/api/v1/nodes/connect'
$loopbackHosts = @('localhost', '127.0.0.1', '::1')

# One absolute path for a value the operator typed. PowerShell 5.1's
# Set-Location does not move the .NET process working directory, so a relative
# path must be joined with the provider location: [IO.Path]::GetFullPath alone
# would resolve it against the directory PowerShell started in, and a cd'ed
# session would then look for the kit in the wrong place.
function Resolve-KitPath([string]$Value) {
    if ([IO.Path]::IsPathRooted($Value)) { return [IO.Path]::GetFullPath($Value) }
    return [IO.Path]::GetFullPath((Join-Path $PWD.ProviderPath $Value))
}

# Server: absolute ws/wss URL that ends at the outbound node channel path.
if ([string]::IsNullOrWhiteSpace($Server)) {
    throw 'Server is empty. Pass -Server wss://host/api/v1/nodes/connect.'
}
if ($Server -match '\s') { throw 'Server must not contain whitespace.' }
if ($Server.Contains('"')) { throw 'Server must not contain a double quote.' }
$parsed = [Uri]$null
if (-not [Uri]::TryCreate($Server, [UriKind]::Absolute, [ref]$parsed)) {
    throw 'Server must be an absolute ws:// or wss:// URL.'
}
if ($null -eq $parsed) { throw 'Server must be an absolute ws:// or wss:// URL.' }
$scheme = $parsed.Scheme.ToLowerInvariant()
if ($scheme -ne 'ws' -and $scheme -ne 'wss') {
    throw 'Server must use the ws:// or wss:// scheme.'
}
if ([string]::IsNullOrEmpty($parsed.Host)) { throw 'Server is missing a host.' }
if (-not $parsed.AbsolutePath.EndsWith($connectPath, [StringComparison]::Ordinal)) {
    throw "Server path must end with ${connectPath}."
}
if ($scheme -eq 'ws') {
    $hostName = $parsed.Host.Trim('[', ']').ToLowerInvariant()
    if ($loopbackHosts -notcontains $hostName) {
        throw 'Plaintext ws:// is only allowed to a loopback host. Use wss:// for a remote server.'
    }
}
$serverUrl = $parsed.AbsoluteUri

# Data directory: holds loom-node's own node.json credential.
if ([string]::IsNullOrWhiteSpace($DataDir)) {
    if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        throw 'LOCALAPPDATA is not set. Pass -DataDir explicitly.'
    }
    $DataDir = Join-Path $env:LOCALAPPDATA 'LoomNode'
}
if ($DataDir.Contains('"')) { throw 'DataDir must not contain a double quote.' }
$dataDirPath = Resolve-KitPath $DataDir
while ($dataDirPath.EndsWith('\') -or $dataDirPath.EndsWith('/')) {
    # A trailing separator before a closing quote would escape it in argv.
    $dataDirPath = $dataDirPath.Substring(0, $dataDirPath.Length - 1)
}
if ($dataDirPath.Length -lt 3 -or $dataDirPath.EndsWith(':')) {
    throw 'DataDir must be a directory below a drive or share root.'
}
if (-not (Test-Path -LiteralPath $dataDirPath -PathType Container)) {
    [void][IO.Directory]::CreateDirectory($dataDirPath)
}
if (-not (Test-Path -LiteralPath $dataDirPath -PathType Container)) {
    throw "Could not create the data directory: $dataDirPath"
}

$nodePath = Join-Path $PSScriptRoot 'loom-node.exe'
if (-not (Test-Path -LiteralPath $nodePath -PathType Leaf)) {
    throw "loom-node.exe was not found beside this script: $nodePath"
}
if ($nodePath.Contains('"')) { throw 'loom-node.exe path must not contain a double quote.' }

# ---- optional devices: physical (Computer) and virtual (Shower) ------------
# loom-node keeps a device off unless an operator names it: the physical
# desktop needs --computer-helper and --computer-python as absolute existing
# files, the virtual screen needs all six LOOM_SHOWER_* values. Every option
# below forwards one of those trusted values; no path, identity or fallback is
# invented here, and nothing is enabled unless it was asked for.
function Resolve-KitFile([string]$Label, [string]$Value) {
    if ($Value.Contains('"')) { throw "$Label must not contain a double quote." }
    $full = Resolve-KitPath $Value
    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { throw "$Label is not a file: $full" }
    return $full
}
function Resolve-KitTool([string]$Label, [string]$Value) {
    if ($Value.Contains('"')) { throw "$Label must not contain a double quote." }
    $candidate = $Value
    if ($Value.IndexOf('\') -lt 0 -and $Value.IndexOf('/') -lt 0) {
        # A bare program name is looked up on PATH once, so loom-node still
        # receives one absolute file.
        $command = Get-Command -Name $Value -CommandType Application -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if ($null -eq $command) { throw "$Label was not found on PATH: $Value" }
        $candidate = $command.Source
    }
    return Resolve-KitFile $Label $candidate
}

if ($ComputerHelper -ne '' -or $ComputerPython -ne '') {
    if ($ComputerHelper -eq '' -or $ComputerPython -eq '') {
        throw 'Pass both -ComputerHelper and -ComputerPython, or neither: loom-node keeps the physical desktop off unless both are existing files.'
    }
    $ComputerHelper = Resolve-KitFile '-ComputerHelper' $ComputerHelper
    $ComputerPython = Resolve-KitTool '-ComputerPython' $ComputerPython
    Write-Host "Physical desktop helper: $ComputerHelper"
}

if ($ShowerSidecar -ne '' -or $ShowerNode -ne '') {
    if ($ShowerSidecar -eq '' -or $ShowerNode -eq '') {
        throw 'Pass both -ShowerSidecar and -ShowerNode, or neither.'
    }
    $ShowerSidecar = Resolve-KitFile '-ShowerSidecar' $ShowerSidecar
    $ShowerNode = Resolve-KitTool '-ShowerNode' $ShowerNode
    # Child-only: this launcher never writes these to disk or to argv.
    $env:LOOM_SHOWER_SIDECAR = $ShowerSidecar
    $env:LOOM_SHOWER_NODE = $ShowerNode
    Write-Host "Virtual screen sidecar: $ShowerSidecar"
}

# loom-node reads all six LOOM_SHOWER_* values and keeps the virtual screen off
# when any one is missing. Refuse a half-configured operator here instead of
# letting the node drop the device with a single stderr line.
$showerNames = @('LOOM_SHOWER_NODE', 'LOOM_SHOWER_SIDECAR', 'LOOM_SHOWER_DATA_ROOT',
    'LOOM_SHOWER_TENANT_ID', 'LOOM_SHOWER_DEVICE_ID', 'LOOM_SHOWER_BOT_ID')
$showerConfigured = $false
foreach ($showerName in $showerNames) {
    if (-not [string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($showerName, 'Process'))) {
        $showerConfigured = $true
    }
}
if ($showerConfigured) {
    $showerMissing = @()
    foreach ($showerName in $showerNames) {
        if ([string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($showerName, 'Process'))) {
            $showerMissing += $showerName
        }
    }
    if ($showerMissing.Count -gt 0) {
        throw ('The virtual screen needs all six LOOM_SHOWER_* values; missing: ' + ($showerMissing -join ', '))
    }
    $env:LOOM_SHOWER_NODE = Resolve-KitTool 'LOOM_SHOWER_NODE' $env:LOOM_SHOWER_NODE
    $env:LOOM_SHOWER_SIDECAR = Resolve-KitFile 'LOOM_SHOWER_SIDECAR' $env:LOOM_SHOWER_SIDECAR
    if ($env:LOOM_SHOWER_DATA_ROOT.Contains('"')) { throw 'LOOM_SHOWER_DATA_ROOT must not contain a double quote.' }
    $showerRoot = Resolve-KitPath $env:LOOM_SHOWER_DATA_ROOT
    if (-not (Test-Path -LiteralPath $showerRoot -PathType Container)) {
        # The node requires an existing directory; create it like DataDir.
        [void][IO.Directory]::CreateDirectory($showerRoot)
    }
    if (-not (Test-Path -LiteralPath $showerRoot -PathType Container)) {
        throw "Could not create LOOM_SHOWER_DATA_ROOT: $showerRoot"
    }
    $env:LOOM_SHOWER_DATA_ROOT = $showerRoot
    foreach ($identityName in @('LOOM_SHOWER_TENANT_ID', 'LOOM_SHOWER_DEVICE_ID', 'LOOM_SHOWER_BOT_ID')) {
        $identity = [Environment]::GetEnvironmentVariable($identityName, 'Process')
        if ($identity.Length -gt 128 -or $identity -notmatch '^[A-Za-z0-9._-]+$') {
            throw "$identityName may contain only A-Z a-z 0-9 . _ - and at most 128 characters."
        }
    }
    Write-Host ('Virtual screen owner: ' + $env:LOOM_SHOWER_TENANT_ID + ' / ' + $env:LOOM_SHOWER_DEVICE_ID + ' / ' + $env:LOOM_SHOWER_BOT_ID)
}
$credentialPath = Join-Path $dataDirPath 'node.json'
$hasCredential = Test-Path -LiteralPath $credentialPath -PathType Leaf

# First pairing only: one code, never stored by this script.
$pairCode = ''
if (-not $hasCredential) {
    if ([Console]::IsInputRedirected) {
        $piped = [Console]::In.ReadLine()
        if ($null -eq $piped) { throw 'No pairing code was found on the first stdin line.' }
        $pairCode = $piped.Trim()
    } else {
        $secure = Read-Host -AsSecureString -Prompt 'One-time pairing code'
        $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
        try {
            $pairCode = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr).Trim()
        } finally {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
        }
        $secure.Dispose()
    }
    # Errors below never echo the code itself.
    if ($pairCode.Length -eq 0) { throw 'The pairing code is empty.' }
    if ($pairCode.Length -gt 4096) { throw 'The pairing code is longer than loom-node accepts.' }
    foreach ($character in $pairCode.ToCharArray()) {
        if ([char]::IsControl($character)) { throw 'The pairing code contains control characters.' }
    }
    Write-Host "Pairing this node once; the code is used once and not stored by this script."
} else {
    Write-Host "Reconnecting with the stored node credential: $credentialPath"
}

# Arguments after the exe path; ProcessStartInfo takes these beside FileName,
# while WScript.Shell Exec below takes the whole command line.
$nodeArguments = '--data-dir "' + $dataDirPath + '" --server "' + $serverUrl + '"'
if ($ComputerHelper -ne '') {
    # Both paths are absolute, quote-free files by now, so one pair of quotes
    # per value is enough for a directory name with spaces.
    $nodeArguments = $nodeArguments + ' --computer-helper "' + $ComputerHelper + '" --computer-python "' + $ComputerPython + '"'
}
$commandLine = '"' + $nodePath + '" ' + $nodeArguments
if (-not $hasCredential) { $commandLine = $commandLine + ' --pair-code-stdin' }

if (-not $hasCredential) {
    # PowerShell 5.1's Process.StandardInput emits a UTF-8 BOM before the first
    # byte, which loom-node would read as part of the code. The WScript.Shell
    # Exec pipe writes the bare ASCII line, so the one-time pairing goes there
    # and the node trims the line ending itself.
    $shell = New-Object -ComObject WScript.Shell
    $exec = $shell.Exec($commandLine)
    if ($null -eq $exec) { throw 'loom-node.exe did not start.' }
    try {
        $exec.StdIn.WriteLine($pairCode)
        $exec.StdIn.Close()
    } catch {
        # loom-node may exit before reading stdin; its own diagnosis wins.
        [Console]::Error.WriteLine('warning: the pairing code could not be written to loom-node; see the node output that follows.')
    }
    $pairCode = ''
    # Exec pipes both streams back. Draining stderr first keeps the node's
    # diagnosis flowing and its pipe from filling; stdout follows after exit.
    $nodeError = ''
    try { $nodeError = $exec.StdErr.ReadAll() } catch { }
    if ($nodeError.Length -gt 0) { [Console]::Error.Write($nodeError) }
    $nodeOutput = ''
    try { $nodeOutput = $exec.StdOut.ReadAll() } catch { }
    if ($nodeOutput.Length -gt 0) { [Console]::Out.Write($nodeOutput) }
    while ($exec.Status -eq 0) { Start-Sleep -Milliseconds 50 }
    exit $exec.ExitCode
}

# Reconnect: no stdin needed, so the node inherits this console directly.
$startInfo = New-Object System.Diagnostics.ProcessStartInfo
$startInfo.FileName = $nodePath
$startInfo.Arguments = $nodeArguments
$startInfo.UseShellExecute = $false

$process = New-Object System.Diagnostics.Process
$process.StartInfo = $startInfo
if (-not $process.Start()) { throw 'loom-node.exe did not start.' }

$process.WaitForExit()
$nodeExit = $process.ExitCode
$process.Dispose()
exit $nodeExit
