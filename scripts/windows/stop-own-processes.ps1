param(
    [Parameter(Mandatory = $true)]
    [string]$InstallDir
)
$ErrorActionPreference = 'SilentlyContinue'

$installRoot = [System.IO.Path]::GetFullPath($InstallDir).TrimEnd('\') + '\'
$nexusHome = if ($env:NEXUS_HOME -and $env:NEXUS_HOME.Trim()) {
    [System.IO.Path]::GetFullPath($env:NEXUS_HOME.Trim()).TrimEnd('\')
} elseif ($env:USERPROFILE -and $env:USERPROFILE.Trim()) {
    [System.IO.Path]::GetFullPath((Join-Path $env:USERPROFILE '.nexus')).TrimEnd('\')
} else {
    ''
}

$ownedRoots = @($installRoot)
if ($nexusHome) {
    $ownedRoots += ($nexusHome + '\plugins\')
    $ownedRoots += ($nexusHome + '\bin\')
}

function Test-OwnedPath([string]$exePath) {
    if (-not $exePath) { return $false }
    foreach ($root in $ownedRoots) {
        if ($exePath.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)) {
            return $true
        }
    }
    return $false
}

function Get-ProtectedAncestorIds([object[]]$allProcs, [int]$startPid) {
    $parentByPid = @{}
    foreach ($p in $allProcs) {
        $parentByPid[[int]$p.ProcessId] = [int]$p.ParentProcessId
    }
    $protected = New-Object 'System.Collections.Generic.HashSet[int]'
    $cur = $startPid
    while ($cur -gt 0 -and $protected.Add($cur)) {
        if ($parentByPid.ContainsKey($cur)) {
            $cur = $parentByPid[$cur]
        } else {
            break
        }
    }
    return ,$protected
}

function Get-OwnedProcessTreeIds([object[]]$allProcs) {
    $seeds = New-Object 'System.Collections.Generic.HashSet[int]'
    $childrenByParent = @{}
    $createdByPid = @{}
    foreach ($p in $allProcs) {
        $pidVal = [int]$p.ProcessId
        $ppidVal = [int]$p.ParentProcessId
        $createdByPid[$pidVal] = $p.CreationDate
        if (-not $childrenByParent.ContainsKey($ppidVal)) {
            $childrenByParent[$ppidVal] = New-Object 'System.Collections.Generic.List[int]'
        }
        $childrenByParent[$ppidVal].Add($pidVal)
        if ($p.ExecutablePath -and (Test-OwnedPath ([string]$p.ExecutablePath))) {
            [void]$seeds.Add($pidVal)
        }
    }
    # Walk descendants strictly from owned executables (never match by image name alone,
    # so a standalone opencode.exe started by the user stays running). Guard against Windows
    # PID reuse by requiring the child to have been created at or after its parent.
    $queue = New-Object 'System.Collections.Generic.Queue[int]'
    foreach ($id in $seeds) { $queue.Enqueue($id) }
    while ($queue.Count -gt 0) {
        $cur = $queue.Dequeue()
        if ($childrenByParent.ContainsKey($cur)) {
            $curCreated = $createdByPid[$cur]
            foreach ($child in $childrenByParent[$cur]) {
                $childCreated = $createdByPid[$child]
                if ($null -ne $curCreated -and $null -ne $childCreated -and $childCreated -lt $curCreated) {
                    continue
                }
                if ($seeds.Add($child)) { $queue.Enqueue($child) }
            }
        }
    }
    return @($seeds)
}

# 1. Ask our own Nexus daemon to stop gracefully with a bounded timeout.
$snapshot = @(Get-CimInstance Win32_Process)
$ownNexus = $snapshot | Where-Object {
    $_.ExecutablePath -and $_.Name -ieq 'nexus.exe' -and (Test-OwnedPath ([string]$_.ExecutablePath))
} | Select-Object -First 1

if ($ownNexus -and (Test-Path -LiteralPath $ownNexus.ExecutablePath)) {
    $stopProc = Start-Process -FilePath $ownNexus.ExecutablePath `
        -ArgumentList @('daemon', 'stop') `
        -WindowStyle Hidden -PassThru -ErrorAction SilentlyContinue
    if ($stopProc) {
        if (-not $stopProc.WaitForExit(4000)) {
            Stop-Process -Id $stopProc.Id -Force -ErrorAction SilentlyContinue
        }
    }
    Start-Sleep -Milliseconds 600
}

# 2. Terminate owned roots + their descendant trees (never ourselves, our installer ancestors, or unrelated apps).
$selfPid = $PID
$snapshot = @(Get-CimInstance Win32_Process)
$protectedIds = Get-ProtectedAncestorIds $snapshot $selfPid
$targetIds = @(Get-OwnedProcessTreeIds $snapshot | Where-Object { -not $protectedIds.Contains($_) })
foreach ($id in $targetIds) {
    Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
}

# 3. Wait until all owned processes exit and release executable/DLL handles (up to 8s).
for ($i = 0; $i -lt 40; $i++) {
    $snapshot = @(Get-CimInstance Win32_Process)
    $protectedIds = Get-ProtectedAncestorIds $snapshot $selfPid
    $remaining = @(Get-OwnedProcessTreeIds $snapshot | Where-Object { -not $protectedIds.Contains($_) })
    if ($remaining.Count -eq 0) { break }
    foreach ($id in $remaining) {
        Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Milliseconds 200
}
exit 0
