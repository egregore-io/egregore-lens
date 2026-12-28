param(
    [Parameter(Mandatory = $true)]
    [string]$InstallDir
)
$ErrorActionPreference = 'SilentlyContinue'

$taskName = 'EgregoreNexusDaemon'
$installRoot = [System.IO.Path]::GetFullPath($InstallDir).TrimEnd('\') + '\'
$localAppData = if ($env:LOCALAPPDATA -and $env:LOCALAPPDATA.Trim()) {
    $env:LOCALAPPDATA.Trim()
} elseif ($env:USERPROFILE -and $env:USERPROFILE.Trim()) {
    Join-Path $env:USERPROFILE 'AppData\Local'
} else {
    ''
}
$runtimeRoot = if ($localAppData) {
    [System.IO.Path]::GetFullPath((Join-Path $localAppData 'Egregore\nexus\runtime')).TrimEnd('\') + '\'
} else {
    ''
}
$nexusHome = if ($env:NEXUS_HOME -and $env:NEXUS_HOME.Trim()) {
    [System.IO.Path]::GetFullPath($env:NEXUS_HOME.Trim()).TrimEnd('\')
} elseif ($env:USERPROFILE -and $env:USERPROFILE.Trim()) {
    [System.IO.Path]::GetFullPath((Join-Path $env:USERPROFILE '.nexus')).TrimEnd('\')
} else {
    ''
}

$ownedRoots = @($installRoot)
if ($runtimeRoot) { $ownedRoots += $runtimeRoot }

function Test-OwnedPath([string]$candidate) {
    if (-not $candidate) { return $false }
    $clean = $candidate.Trim().Trim('"').Trim("'")
    foreach ($root in $ownedRoots) {
        if ($clean.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)) {
            return $true
        }
    }
    return $false
}

$taskXmlRaw = (& schtasks.exe /Query /TN $taskName /XML 2>$null) -join "`n"
if ($LASTEXITCODE -eq 0 -and $taskXmlRaw) {
    $isOwned = $false
    try {
        [xml]$doc = $taskXmlRaw
        $execs = @($doc.Task.Actions.Exec)
        foreach ($exec in $execs) {
            $cmd = [string]$exec.Command
            $argText = [string]$exec.Arguments
            if (Test-OwnedPath $cmd) {
                $isOwned = $true
                break
            }
            if ($cmd -match '(?i)powershell(\.exe)?$' -and $nexusHome) {
                $legacyScript = Join-Path $nexusHome 'daemon-task.ps1'
                if ($argText.IndexOf($legacyScript, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and (Test-Path -LiteralPath $legacyScript)) {
                    $body = Get-Content -LiteralPath $legacyScript -Raw -ErrorAction SilentlyContinue
                    foreach ($root in $ownedRoots) {
                        if ($body -and $body.IndexOf($root, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                            $isOwned = $true
                            break
                        }
                    }
                }
            }
        }
    } catch {
        $isOwned = $false
    }

    if ($isOwned) {
        # Ask our active managed Nexus tray service / daemon to drain cleanly before ending/deleting the task.
        if ($runtimeRoot) {
            $currentJsonPath = Join-Path $runtimeRoot 'current.json'
            if (Test-Path -LiteralPath $currentJsonPath) {
                try {
                    $cur = Get-Content -LiteralPath $currentJsonPath -Raw | ConvertFrom-Json
                    if ($cur.activeLauncherPath -and (Test-OwnedPath ([string]$cur.activeLauncherPath)) -and (Test-Path -LiteralPath $cur.activeLauncherPath)) {
                        $trayStop = Start-Process -FilePath $cur.activeLauncherPath `
                            -ArgumentList @('--nexus-home', $nexusHome, '--stop') `
                            -WindowStyle Hidden -PassThru -ErrorAction SilentlyContinue
                        if ($trayStop -and -not $trayStop.WaitForExit(8000)) {
                            Stop-Process -Id $trayStop.Id -Force -ErrorAction SilentlyContinue
                        }
                    } elseif ($cur.activeBinaryPath -and (Test-OwnedPath ([string]$cur.activeBinaryPath)) -and (Test-Path -LiteralPath $cur.activeBinaryPath)) {
                        $stopProc = Start-Process -FilePath $cur.activeBinaryPath `
                            -ArgumentList @('daemon', 'stop') `
                            -WindowStyle Hidden -PassThru -ErrorAction SilentlyContinue
                        if ($stopProc -and -not $stopProc.WaitForExit(5000)) {
                            Stop-Process -Id $stopProc.Id -Force -ErrorAction SilentlyContinue
                        }
                    }
                } catch {}
            }
        }
        & schtasks.exe /End /TN $taskName 2>$null | Out-Null
        & schtasks.exe /Delete /TN $taskName /F 2>$null | Out-Null
        if ($nexusHome) {
            $legacyScript = Join-Path $nexusHome 'daemon-task.ps1'
            if (Test-Path -LiteralPath $legacyScript) {
                Remove-Item -LiteralPath $legacyScript -Force -ErrorAction SilentlyContinue
            }
        }
    }
}

# Stop any remaining processes running from our own versioned runtime folder (e.g., nexus-tray,
# nexus, or bundled node Gateway) without touching any unrelated install outside $runtimeRoot.
if ($runtimeRoot) {
    $runtimeProcs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        $_.ExecutablePath -and $_.ExecutablePath.StartsWith($runtimeRoot, [System.StringComparison]::OrdinalIgnoreCase)
    }
    foreach ($p in $runtimeProcs) {
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    }
    if ($runtimeProcs) {
        Start-Sleep -Milliseconds 500
    }
}

# Remove the Lens-managed versioned runtime folder while leaving user data at %USERPROFILE%\.nexus intact.
if ($runtimeRoot -and (Test-Path -LiteralPath $runtimeRoot)) {
    Remove-Item -LiteralPath $runtimeRoot -Recurse -Force -ErrorAction SilentlyContinue
}
exit 0
