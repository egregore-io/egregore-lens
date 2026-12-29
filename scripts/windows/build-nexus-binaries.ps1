<#
.SYNOPSIS
  Build Windows release binaries (nexus.exe and nexus-tray.exe) from a verified clean checkout
  with static CRT, static OpenSSL, explicit cargo target-dir, and stamped SHA256SUMS.
.EXAMPLE
  .\scripts\windows\build-nexus-binaries.ps1 -NexusRepo C:\src\egregore-nexus -NexusCommit <full-40-sha> -OutDir C:\out\bin
#>
param(
  [Parameter(Mandatory = $true)][string]$NexusRepo,
  [Parameter(Mandatory = $true)][string]$NexusCommit,
  [Parameter(Mandatory = $true)][string]$OutDir,
  [string]$TargetDir = "",
  [string]$OpenSslDir = "C:\OpenSSL-Win64",
  [string]$BuildToolsDir = "C:\BuildTools",
  [int]$Jobs = 4
)
$ErrorActionPreference = "Stop"

if ($NexusCommit -notmatch '^[0-9a-fA-F]{40}$') {
  throw "NexusCommit must be a full 40-character hexadecimal SHA: '$NexusCommit'"
}
$NexusCommit = $NexusCommit.ToLowerInvariant()

$NexusRepo = (Resolve-Path -LiteralPath $NexusRepo).Path
$head = (& git -C $NexusRepo rev-parse HEAD | Out-String).Trim().ToLowerInvariant()
if ($LASTEXITCODE -ne 0 -or $head -ne $NexusCommit) {
  throw "NexusRepo HEAD ($head) does not match requested NexusCommit ($NexusCommit)"
}
$dirty = (& git -C $NexusRepo status --porcelain | Out-String).Trim()
if ($LASTEXITCODE -ne 0) { throw "git status failed for $NexusRepo" }
if ($dirty) {
  throw "NexusRepo checkout is dirty; commit or clean changes before building release binaries:`n$dirty"
}

$versionFile = Join-Path $NexusRepo "VERSION"
if (-not (Test-Path -LiteralPath $versionFile)) { throw "Missing VERSION file in $NexusRepo" }
$nexusVersion = (Get-Content -LiteralPath $versionFile -Raw).Trim()
if (-not $nexusVersion) { throw "VERSION file is empty in $NexusRepo" }

$OutDirFull = [System.IO.Path]::GetFullPath($OutDir)
New-Item -ItemType Directory -Force -Path $OutDirFull | Out-Null
if (-not $TargetDir) { $TargetDir = Join-Path $OutDirFull "cargo-target" }
$TargetDirFull = [System.IO.Path]::GetFullPath($TargetDir)
New-Item -ItemType Directory -Force -Path $TargetDirFull | Out-Null

$mtDir = Join-Path $OpenSslDir "lib\VC\x64\MT"
if (-not (Test-Path -LiteralPath $mtDir)) { throw "Static OpenSSL MT library directory not found: $mtDir" }
$cryptoLib = Get-ChildItem -LiteralPath $mtDir -Filter "*crypto*.lib" | Sort-Object Length -Descending | Select-Object -First 1
$sslLib = Get-ChildItem -LiteralPath $mtDir -Filter "*ssl*.lib" | Sort-Object Length -Descending | Select-Object -First 1
if (-not $cryptoLib -or -not $sslLib) { throw "Missing static OpenSSL crypto/ssl .lib files under $mtDir" }
$sslBase = [IO.Path]::GetFileNameWithoutExtension($sslLib.Name)
$cryptoBase = [IO.Path]::GetFileNameWithoutExtension($cryptoLib.Name)

$vsVars = Join-Path $BuildToolsDir "VC\Auxiliary\Build\vcvars64.bat"
if (-not (Test-Path -LiteralPath $vsVars)) { throw "vcvars64.bat not found: $vsVars" }
$envLines = cmd.exe /c "`"$vsVars`" >nul && set"
foreach ($line in $envLines) {
  if ($line -match "^([^=]+)=(.*)$") {
    [Environment]::SetEnvironmentVariable($matches[1], $matches[2], "Process")
  }
}

$cargoBin = Join-Path $env:USERPROFILE ".cargo\bin"
$env:PATH = "$cargoBin;$env:PATH"
$env:LIBCLANG_PATH = Join-Path $BuildToolsDir "VC\Tools\Llvm\x64\bin"
$env:OPENSSL_DIR = $OpenSslDir
$env:OPENSSL_INCLUDE_DIR = Join-Path $OpenSslDir "include"
$env:OPENSSL_LIB_DIR = $mtDir
$env:OPENSSL_STATIC = "1"
$env:OPENSSL_LIBS = "${sslBase}:${cryptoBase}"

$env:CARGO_BUILD_JOBS = "$Jobs"
$env:CARGO_INCREMENTAL = "0"
$env:CARGO_PROFILE_RELEASE_STRIP = "symbols"
$env:CARGO_PROFILE_TEST_DEBUG = "0"
$env:CARGO_PROFILE_RELEASE_LTO = "off"
$env:CARGO_PROFILE_RELEASE_CODEGEN_UNITS = "16"
$env:NEXUS_BUILD_REVISION = $head
$env:CFLAGS = "/MT"
$env:CXXFLAGS = "/MT"
Remove-Item Env:\RUSTFLAGS -ErrorAction SilentlyContinue
Remove-Item Env:\CARGO_PROFILE_RELEASE_OPT_LEVEL -ErrorAction SilentlyContinue
Remove-Item Env:\CARGO_TARGET_DIR -ErrorAction SilentlyContinue

$userHome = $env:USERPROFILE
$userHomeSlash = $userHome.Replace("\", "/")
$repoSlash = $NexusRepo.Replace("\", "/")
$sep = [char]0x1f
$env:CARGO_ENCODED_RUSTFLAGS = (@(
  "-C", "target-feature=+crt-static",
  "--remap-path-prefix=${userHome}=/build-home",
  "--remap-path-prefix=${userHomeSlash}=/build-home",
  "--remap-path-prefix=${NexusRepo}=/build-src",
  "--remap-path-prefix=${repoSlash}=/build-src"
) -join $sep)

$rustTarget = "x86_64-pc-windows-msvc"
Push-Location -LiteralPath (Join-Path $NexusRepo "core")
$t0 = Get-Date
try {
  & cargo build -j $Jobs --release --locked --target-dir $TargetDirFull -p egregore-nexus --bin nexus --bin nexus-tray --target $rustTarget
  if ($LASTEXITCODE -ne 0) { throw "nexus + nexus-tray build failed (exit=$LASTEXITCODE)" }

  $builtNexus = Join-Path $TargetDirFull "$rustTarget\release\nexus.exe"
  $builtTray = Join-Path $TargetDirFull "$rustTarget\release\nexus-tray.exe"
  if (-not (Test-Path -LiteralPath $builtNexus) -or -not (Test-Path -LiteralPath $builtTray)) {
    throw "Expected release binaries missing under $TargetDirFull\$rustTarget\release"
  }

  $nexusOut = Join-Path $OutDirFull "nexus.exe"
  $trayOut = Join-Path $OutDirFull "nexus-tray.exe"
  Copy-Item -LiteralPath $builtNexus -Destination $nexusOut -Force
  Copy-Item -LiteralPath $builtTray -Destination $trayOut -Force

  $reportedVersion = (& $nexusOut --version | Out-String).Trim()
  if ($LASTEXITCODE -ne 0) { throw "nexus.exe --version failed (exit=$LASTEXITCODE)" }
  $guards = Join-Path $PSScriptRoot "release-guards.mjs"
  $verPayload = Join-Path $OutDirFull ".version-check.json"
  [System.IO.File]::WriteAllText($verPayload, (@{ reportedVersionText = $reportedVersion; expectedVersion = $nexusVersion } | ConvertTo-Json), (New-Object System.Text.UTF8Encoding($false)))
  try {
    & node $guards version $verPayload | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Built nexus.exe version ('$reportedVersion') does not exactly match VERSION ('$nexusVersion')" }
  } finally {
    Remove-Item -LiteralPath $verPayload -Force -ErrorAction SilentlyContinue
  }

  $sums = @(
    "$((Get-FileHash -LiteralPath $nexusOut -Algorithm SHA256).Hash.ToLowerInvariant())  bin/nexus.exe",
    "$((Get-FileHash -LiteralPath $trayOut -Algorithm SHA256).Hash.ToLowerInvariant())  bin/nexus-tray.exe"
  )
  Set-Content -Encoding ASCII -LiteralPath (Join-Path $OutDirFull "SHA256SUMS") -Value $sums
  Set-Content -Encoding ASCII -NoNewline -LiteralPath (Join-Path $OutDirFull "SOURCE-COMMIT") -Value "$head`n"
  Set-Content -Encoding ASCII -NoNewline -LiteralPath (Join-Path $OutDirFull "NEXUS-VERSION") -Value "$nexusVersion`n"

  $dt = [int]((Get-Date) - $t0).TotalSeconds
  Write-Host "Built nexus $nexusVersion ($head) in ${dt}s:"
  $sums | ForEach-Object { Write-Host "  $_" }
} finally {
  Pop-Location
}
