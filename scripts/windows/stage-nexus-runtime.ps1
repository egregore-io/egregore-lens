<#
.SYNOPSIS
  Stage a fresh Windows Nexus runtime directory from a base runtime and verified built binaries.
  Refuses pre-existing or overlapping output paths, verifies build SHA256SUMS and binary version,
  preserves required sentinels, rejects foreign provider executables, and regenerates checksums.
.EXAMPLE
  .\scripts\windows\stage-nexus-runtime.ps1 -BaseRuntimeDir C:\base\runtime -BinDir C:\stage\bin -OutRuntimeDir C:\stage\runtime -NexusVersion 0.3.8 -SourceCommit <full-40-sha>
#>
param(
  [Parameter(Mandatory = $true)][string]$BaseRuntimeDir,
  [Parameter(Mandatory = $true)][string]$BinDir,
  [Parameter(Mandatory = $true)][string]$OutRuntimeDir,
  [Parameter(Mandatory = $true)][string]$NexusVersion,
  [Parameter(Mandatory = $true)][string]$SourceCommit
)
$ErrorActionPreference = "Stop"

if ($SourceCommit -notmatch '^[0-9a-fA-F]{40}$') {
  throw "SourceCommit must be a full 40-character hexadecimal SHA: '$SourceCommit'"
}
$SourceCommit = $SourceCommit.ToLowerInvariant()

function Assert-NonOverlapping([string]$Candidate, [string]$Other, [string]$Label) {
  $a = [System.IO.Path]::GetFullPath($Candidate).TrimEnd('\', '/') + '\'
  $b = [System.IO.Path]::GetFullPath($Other).TrimEnd('\', '/') + '\'
  if ($a.Equals($b, [System.StringComparison]::OrdinalIgnoreCase) -or
      $a.StartsWith($b, [System.StringComparison]::OrdinalIgnoreCase) -or
      $b.StartsWith($a, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "OutRuntimeDir overlaps with $Label ($Candidate vs $Other)"
  }
}

$BaseFull = (Resolve-Path -LiteralPath $BaseRuntimeDir).Path
$BinFull = (Resolve-Path -LiteralPath $BinDir).Path
$OutFull = [System.IO.Path]::GetFullPath($OutRuntimeDir)

if (Test-Path -LiteralPath $OutFull) {
  throw "Refusing to delete or overwrite existing OutRuntimeDir: $OutFull (pass a fresh path)"
}
Assert-NonOverlapping -Candidate $OutFull -Other $BaseFull -Label "BaseRuntimeDir"
Assert-NonOverlapping -Candidate $OutFull -Other $BinFull -Label "BinDir"

# Require and strictly validate build SHA256SUMS, SOURCE-COMMIT, NEXUS-VERSION, and binary version.
$binSumsPath = Join-Path $BinFull "SHA256SUMS"
$binVersionFile = Join-Path $BinFull "NEXUS-VERSION"
$binCommitFile = Join-Path $BinFull "SOURCE-COMMIT"
foreach ($req in @($binSumsPath, $binVersionFile, $binCommitFile, (Join-Path $BinFull "nexus.exe"), (Join-Path $BinFull "nexus-tray.exe"))) {
  if (-not (Test-Path -LiteralPath $req)) {
    throw "Missing required build artifact/stamp in BinDir: $req"
  }
}
$reportedVersion = (& (Join-Path $BinFull "nexus.exe") --version | Out-String).Trim()
if ($LASTEXITCODE -ne 0) { throw "nexus.exe --version failed (exit=$LASTEXITCODE)" }
$guards = Join-Path $PSScriptRoot "release-guards.mjs"
$stampPayloadPath = [System.IO.Path]::GetTempFileName()
try {
  $stampPayload = @{
    binSumsText         = (Get-Content -LiteralPath $binSumsPath -Raw)
    actualNexusHash     = (Get-FileHash -LiteralPath (Join-Path $BinFull "nexus.exe") -Algorithm SHA256).Hash.ToLowerInvariant()
    actualTrayHash      = (Get-FileHash -LiteralPath (Join-Path $BinFull "nexus-tray.exe") -Algorithm SHA256).Hash.ToLowerInvariant()
    builtVersionFile    = (Get-Content -LiteralPath $binVersionFile -Raw).Trim()
    builtCommitFile     = (Get-Content -LiteralPath $binCommitFile -Raw).Trim()
    reportedVersionText = $reportedVersion
    expectedVersion     = $NexusVersion
    expectedCommit      = $SourceCommit
  }
  [System.IO.File]::WriteAllText($stampPayloadPath, ($stampPayload | ConvertTo-Json -Depth 4), (New-Object System.Text.UTF8Encoding($false)))
  & node $guards stamps $stampPayloadPath | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Build stamp/hash/version validation failed" }
} finally {
  Remove-Item -LiteralPath $stampPayloadPath -Force -ErrorAction SilentlyContinue
}

# Preserve required sentinel files from the base runtime.
$requiredSentinels = @(
  "PACT-MEMORY-COMMIT",
  "plugins\known-bundled-digests.json",
  "acp\SHA256SUMS",
  "acp\manifest.json"
)
foreach ($rel in $requiredSentinels) {
  $sp = Join-Path $BaseFull $rel
  if (-not (Test-Path -LiteralPath $sp)) {
    throw "BaseRuntimeDir missing required sentinel: $sp"
  }
}

New-Item -ItemType Directory -Force -Path $OutFull | Out-Null
Get-ChildItem -LiteralPath $BaseFull -Force | ForEach-Object {
  Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $OutFull $_.Name) -Recurse -Force
}

$outBinDir = Join-Path $OutFull "bin"
New-Item -ItemType Directory -Force -Path $outBinDir | Out-Null
Copy-Item -LiteralPath (Join-Path $BinFull "nexus.exe") -Destination (Join-Path $outBinDir "nexus.exe") -Force
Copy-Item -LiteralPath (Join-Path $BinFull "nexus-tray.exe") -Destination (Join-Path $outBinDir "nexus-tray.exe") -Force
Set-Content -Encoding ASCII -NoNewline -LiteralPath (Join-Path $OutFull "SOURCE-COMMIT") -Value "$SourceCommit`n"
Set-Content -Encoding ASCII -NoNewline -LiteralPath (Join-Path $OutFull "NEXUS-VERSION") -Value "$NexusVersion`n"

$banned = @("claude", "codex", "agy", "opencode", "anthropic", "openai")
$exes = Get-ChildItem -LiteralPath $OutFull -Recurse -Filter "*.exe"
foreach ($f in $exes) {
  $n = $f.Name.ToLowerInvariant()
  foreach ($b in $banned) {
    if ($n -like "*$b*") {
      throw "Refusing to stage foreign provider executable: $($f.FullName)"
    }
  }
}

# Regenerate fresh binary and top-level checksum manifests (never keep stale hashes).
$lines = @()
foreach ($rel in @("bin/nexus.exe", "bin/nexus-tray.exe", "bin/nexus-identities.exe", "bin/nexus-mcp-hub.exe")) {
  $fp = Join-Path $OutFull ($rel.Replace("/", "\"))
  if (Test-Path -LiteralPath $fp) {
    $hash = (Get-FileHash -LiteralPath $fp -Algorithm SHA256).Hash.ToLowerInvariant()
    $lines += "$hash  $rel"
  }
}
Set-Content -Encoding ASCII -LiteralPath (Join-Path $OutFull "runtime-bin-sha256.txt") -Value $lines

$sumsOut = @()
$sumsOut += $lines
foreach ($rel in @("SOURCE-COMMIT", "NEXUS-VERSION", "PACT-MEMORY-COMMIT", "acp/manifest.json", "acp/SHA256SUMS", "plugins/known-bundled-digests.json")) {
  $fp = Join-Path $OutFull ($rel.Replace("/", "\"))
  if (Test-Path -LiteralPath $fp) {
    $hash = (Get-FileHash -LiteralPath $fp -Algorithm SHA256).Hash.ToLowerInvariant()
    $sumsOut += "$hash  $rel"
  }
}
Set-Content -Encoding ASCII -LiteralPath (Join-Path $OutFull "SHA256SUMS") -Value $sumsOut

Write-Host "Staged runtime $NexusVersion ($SourceCommit) at $OutFull"
$lines | ForEach-Object { Write-Host "  $_" }
