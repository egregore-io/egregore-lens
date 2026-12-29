<#
.SYNOPSIS
  Build the exact non-trial Windows x64 Lens installer (NSIS) from a Lens checkout, staged Nexus
  runtime, locked Nexus Python SDK zip, and pactree wheel. Rejects LENS_TRIAL_BUILD and stale
  artifacts, and writes a basename-only .sha256 sidecar.
.EXAMPLE
  .\scripts\windows\build-lens-installer.ps1 -LensRepo C:\src\egregore-lens -RuntimeDir C:\stage\runtime -NexusSdkZip C:\stage\nexus-sdk.zip -PactreeWheel C:\stage\pactree-0.1.0-cp313-cp313-win_amd64.whl -RunNpmCi
#>
param(
  [Parameter(Mandatory = $true)][string]$LensRepo,
  [Parameter(Mandatory = $true)][string]$RuntimeDir,
  [Parameter(Mandatory = $true)][string]$NexusSdkZip,
  [Parameter(Mandatory = $true)][string]$PactreeWheel,
  [string]$MakeNsis = "makensis.exe",
  [switch]$RunNpmCi
)
$ErrorActionPreference = "Stop"

if (-not [string]::IsNullOrWhiteSpace($env:LENS_TRIAL_BUILD)) {
  throw "Refusing to build release installer with LENS_TRIAL_BUILD set ('$env:LENS_TRIAL_BUILD')"
}

$LensRepo = (Resolve-Path -LiteralPath $LensRepo).Path
$RuntimeDir = (Resolve-Path -LiteralPath $RuntimeDir).Path
$NexusSdkZip = (Resolve-Path -LiteralPath $NexusSdkZip).Path
$PactreeWheel = (Resolve-Path -LiteralPath $PactreeWheel).Path

$pkg = Get-Content -LiteralPath (Join-Path $LensRepo "package.json") -Raw | ConvertFrom-Json
$lensVersion = $pkg.version
if (-not $lensVersion) { throw "Could not read version from $LensRepo\package.json" }

$env:LENS_BUNDLE_NEXUS_DIR = $RuntimeDir
$env:LENS_BUNDLE_NEXUS_SDK_ZIP = $NexusSdkZip
$env:LENS_BUNDLE_PACTREE_WHEEL = $PactreeWheel
$env:MAKENSIS = $MakeNsis

Push-Location -LiteralPath $LensRepo
try {
  if ($RunNpmCi) {
    $t = Get-Date
    Write-Host "=== npm ci ==="
    & npm.cmd ci --prefer-offline --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "npm ci failed ($LASTEXITCODE)" }
    Write-Host "=== npm ci done in $([int]((Get-Date) - $t).TotalSeconds)s ==="
  }

  $t = Get-Date
  Write-Host "=== test:history-gate ==="
  & npm.cmd run test:history-gate
  if ($LASTEXITCODE -ne 0) { throw "test:history-gate failed ($LASTEXITCODE)" }
  Write-Host "=== test:history-gate done in $([int]((Get-Date) - $t).TotalSeconds)s ==="

  $buildStart = Get-Date
  $t = $buildStart
  Write-Host "=== electron:win32:installer ($lensVersion) ==="
  & npm.cmd run electron:win32:installer
  if ($LASTEXITCODE -ne 0) { throw "electron:win32:installer failed ($LASTEXITCODE)" }
  Write-Host "=== installer done in $([int]((Get-Date) - $t).TotalSeconds)s ==="

  $expectedName = "Egregore_Lens-$lensVersion-win32-x64-setup.exe"
  $expectedPath = Join-Path (Join-Path $LensRepo "dist-electron") $expectedName
  if (-not (Test-Path -LiteralPath $expectedPath)) {
    throw "Expected non-trial x64 installer not found: $expectedPath"
  }
  $setup = Get-Item -LiteralPath $expectedPath
  if ($setup.LastWriteTime -lt $buildStart) {
    throw "Installer artifact is stale (LastWriteTime $($setup.LastWriteTime) < build start $buildStart)"
  }

  $sha = (Get-FileHash -LiteralPath $setup.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
  $shaFile = "$($setup.FullName).sha256"
  Set-Content -Encoding ASCII -NoNewline -LiteralPath $shaFile -Value "$sha  $($setup.Name)`n"
  Write-Host "INSTALLER: $($setup.FullName)"
  Write-Host "SIZE:      $($setup.Length)"
  Write-Host "SHA-256:   $sha"
  Write-Host "CHECKSUM:  $shaFile (basename only)"
} finally {
  Pop-Location
}
