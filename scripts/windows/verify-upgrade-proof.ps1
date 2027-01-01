<#
.SYNOPSIS
  Normal-user (Session 1 LeastPrivilege) Windows 11 upgrade and lifecycle proof runner.
  Phase 1 uses a unique fresh WorkDir and run-specific task names, enforces exact versions,
  task XML ownership (exact --nexus-home, non-empty launcher), Gateway health, preserved
  seeded agent identities (alpha-worker, beta-worker with distinct durable IDs), live Lens +
  post-exit exact reply correlation, and owned standalone prior-daemon upgrade.
  Phase 2 binds NEXUS_HOME from verified Phase 1 state before IPC and requires a confirmed reboot.
.EXAMPLE
  .\scripts\windows\verify-upgrade-proof.ps1 -Phase 1 -OldSetup C:\test\prev-setup.exe -NewSetup C:\test\new-setup.exe -ExpectedNewVersion 0.3.8
  Restart-Computer -Force
  .\scripts\windows\verify-upgrade-proof.ps1 -Phase 2 -WorkDir <WorkDir-printed-by-Phase-1>
#>
param(
  [ValidateSet(1, 2)][int]$Phase = 1,
  [string]$OldSetup,
  [string]$NewSetup,
  [string]$ExpectedNewVersion = "",
  [string]$WorkDir = ""
)
$ErrorActionPreference = "Stop"

$guards = Join-Path $PSScriptRoot "release-guards.mjs"
$sessionId = (Get-Process -Id $PID).SessionId
if ($sessionId -lt 1) {
  throw "Run verify-upgrade-proof.ps1 in an interactive user session (SessionId >= 1), not Session 0 (got $sessionId)"
}
$realUser = (whoami).Trim()
$currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$nexusHome = Join-Path $env:USERPROFILE ".nexus"
$runtimeRoot = Join-Path $env:LOCALAPPDATA "Egregore\nexus\runtime"
$lensInstallRoot = Join-Path $env:LOCALAPPDATA "Programs\Egregore Lens"

if ($Phase -eq 1) {
  $runId = [guid]::NewGuid().ToString("N")
  if (-not $WorkDir) {
    $WorkDir = Join-Path $env:TEMP ("lens-upgrade-proof-" + $runId)
  }
  $WorkDir = [System.IO.Path]::GetFullPath($WorkDir)
  if (Test-Path -LiteralPath $WorkDir) {
    throw "Phase 1 requires a fresh non-existent WorkDir (found existing: $WorkDir)"
  }
  $nexusHomeCmp = [System.IO.Path]::GetFullPath($nexusHome).TrimEnd('\', '/') + '\'
  $workCmp = $WorkDir.TrimEnd('\', '/') + '\'
  if ($workCmp.StartsWith($nexusHomeCmp, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "WorkDir must not be inside $nexusHome"
  }
  New-Item -ItemType Directory -Force -Path $WorkDir | Out-Null
} else {
  if (-not $WorkDir) { throw "Phase 2 requires -WorkDir matching Phase 1" }
  $WorkDir = [System.IO.Path]::GetFullPath($WorkDir)
  if (-not (Test-Path -LiteralPath $WorkDir)) { throw "Phase 2 WorkDir not found: $WorkDir" }
  $runId = ""
}

$statePath = Join-Path $WorkDir "phase1-state.json"
$proofLog = Join-Path $WorkDir "final-proof.log"
Start-Transcript -LiteralPath $proofLog -Append -Force | Out-Null

function Assert-ExitOk([int]$Code, [string]$Label) {
  if ($Code -ne 0) { throw "$Label failed with exit code $Code" }
}

function Invoke-Guard([string]$Subcommand, [hashtable]$Payload) {
  $tmp = [System.IO.Path]::GetTempFileName()
  try {
    [System.IO.File]::WriteAllText($tmp, ($Payload | ConvertTo-Json -Depth 8), (New-Object System.Text.UTF8Encoding($false)))
    $out = (& node $guards $Subcommand $tmp 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { throw "Guard '$Subcommand' failed: $out" }
    return $out
  } finally {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
  }
}

function Invoke-Session1Task([string]$Name, [string]$Cmd, [string]$ArgLine) {
  # Refuse to overwrite any pre-existing scheduled task.
  & schtasks.exe /Query /TN $Name *> $null
  if ($LASTEXITCODE -eq 0) {
    throw "Refusing to overwrite pre-existing scheduled task '$Name'"
  }
  $escapedCmd = [System.Security.SecurityElement]::Escape($Cmd)
  $escapedArgs = [System.Security.SecurityElement]::Escape($ArgLine)
  $xml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Principals>
    <Principal id="Author">
      <UserId>$realUser</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>$escapedCmd</Command>
      <Arguments>$escapedArgs</Arguments>
    </Exec>
  </Actions>
</Task>
"@
  $xmlPath = Join-Path $WorkDir "$Name.xml"
  [System.IO.File]::WriteAllText($xmlPath, $xml, [System.Text.Encoding]::Unicode)
  & schtasks.exe /Create /TN $Name /XML $xmlPath | Out-Null
  Assert-ExitOk $LASTEXITCODE "schtasks /Create $Name"
  & schtasks.exe /Run /TN $Name | Out-Null
  Assert-ExitOk $LASTEXITCODE "schtasks /Run $Name"
}

function Wait-ForSetup([string]$Name) {
  # The task is unique to this run. /Run only acknowledges scheduling it.
  for ($i = 0; $i -lt 180; $i++) {
    $info = Get-ScheduledTaskInfo -TaskPath '\' -TaskName $Name
    $task = Get-ScheduledTask -TaskPath '\' -TaskName $Name
    if ($info.LastRunTime.Year -gt 2000 -and $task.State -eq 'Ready') {
      Assert-ExitOk $info.LastTaskResult "Setup $Name"
      return
    }
    Start-Sleep 1
  }
  throw "Setup task $Name did not complete"
}

function Get-InteractiveShell {
  if (-not ('LensUpgrade.InteractiveShell' -as [type])) {
    Add-Type -Namespace LensUpgrade -Name InteractiveShell -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
private static extern System.IntPtr GetShellWindow();
[System.Runtime.InteropServices.DllImport("user32.dll")]
private static extern uint GetWindowThreadProcessId(System.IntPtr window, out uint processId);
public static uint ProcessId() {
    var window = GetShellWindow();
    uint id;
    if (window == System.IntPtr.Zero || GetWindowThreadProcessId(window, out id) == 0)
        throw new System.InvalidOperationException("No interactive shell window");
    return id;
}
'@
  }
  $desktopShellPid = [LensUpgrade.InteractiveShell]::ProcessId()
  if (-not $desktopShellPid) { throw "No interactive shell process" }
  $shell = Get-Process -Id $desktopShellPid -ErrorAction Stop
  if ($shell.SessionId -ne $sessionId -or $shell.Path -ne (Join-Path $env:WINDIR "explorer.exe")) {
    throw "The desktop shell is not Explorer in the current session"
  }
  # Keep the process handle open so HasExited refers to this generation.
  $null = $shell.Handle
  if ($shell.HasExited) { throw "Interactive shell exited" }
  return $shell
}

function Assert-LensParent($Launch) {
  $shell = Get-InteractiveShell
  $row = Get-CimInstance Win32_Process -Filter "ProcessId = $($Launch.Lens.Id)"
  if ($shell.Id -ne $Launch.Shell.Id -or $shell.StartTime.ToUniversalTime().Ticks -ne $Launch.ShellTicks -or
      -not $row -or $row.ParentProcessId -ne $shell.Id -or $Launch.Lens.StartTime.ToUniversalTime().Ticks -le $Launch.ShellTicks -or
      $Launch.Shell.HasExited -or $Launch.Lens.HasExited -or $shell.HasExited) {
    throw "Lens no longer has the original live desktop shell as its parent"
  }
}

function Start-LensFromMenu {
  $exe = Join-Path $lensInstallRoot "egregore-lens.exe"
  $link = Join-Path ([Environment]::GetFolderPath('Programs')) "Egregore Lens.lnk"
  if (-not (Test-Path -LiteralPath $link -PathType Leaf)) { throw "Missing shortcut: $link" }
  $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
  if ($shortcut.TargetPath -ne $exe -or $shortcut.Arguments) { throw "Unexpected Lens shortcut" }
  Wait-ForLensExit 20
  $explorer = Join-Path $env:WINDIR "explorer.exe"
  $shell = Get-InteractiveShell
  $shellTicks = $shell.StartTime.ToUniversalTime().Ticks
  Start-Process -FilePath $explorer -ArgumentList ('"{0}"' -f $link)
  for ($i = 0; $i -lt 30; $i++) {
    foreach ($proc in (Get-ExactSessionProcesses "egregore-lens" $exe)) {
      $row = Get-CimInstance Win32_Process -Filter "ProcessId = $($proc.Id)"
      if ($row -and $row.ParentProcessId -eq $shell.Id) {
        $null = $proc.Handle
        $launch = [pscustomobject]@{ Lens = $proc; Shell = $shell; ShellTicks = $shellTicks }
        Assert-LensParent $launch
        Write-Host "START_MENU_LENS_PID=$($proc.Id) EXPLORER_PID=$($row.ParentProcessId)"
        return $launch
      }
    }
    Start-Sleep 1
  }
  throw "Start menu shortcut did not open Lens under the interactive shell"
}

function Wait-ForActiveRuntime($Launch) {
  $current = Join-Path $runtimeRoot "current.json"
  for ($i = 0; $i -lt 120; $i++) {
    if ($Launch.Lens.HasExited -or $Launch.Shell.HasExited) { throw "Lens or the shell exited during upgrade" }
    if (Test-Path -LiteralPath $current) {
      $record = Get-Content -LiteralPath $current -Raw | ConvertFrom-Json
      if ($record.activeVersion -ceq $expectedActive -and
          $record.activeBinaryPath -eq $newNexus -and $record.activeLauncherPath -eq $newLauncher -and
          @(Get-ExactSessionProcesses "nexus" $newNexus).Count -gt 0 -and
          @(Get-ExactSessionProcesses "nexus-tray" $newLauncher).Count -gt 0) {
        Assert-LensParent $Launch
        Write-Host "ACTIVE_RUNTIME=$expectedActive"
        return
      }
    }
    Start-Sleep 2
  }
  throw "Expected active runtime $expectedActive with matching daemon and tray"
}

function Get-DurableAgentPairs([string]$HomeDir) {
  $py = Join-Path $lensInstallRoot "resources\python\python.exe"
  $db = Join-Path $HomeDir "nexus.db"
  $pyCode = "import sqlite3, json; c=sqlite3.connect(r'$db'); print(json.dumps([{'agent_id': r[0], 'name': r[1]} for r in c.execute('SELECT agent_id, name FROM agents ORDER BY name')]))"
  $raw = (& $py -c $pyCode | Out-String).Trim()
  Assert-ExitOk $LASTEXITCODE "query durable agents from nexus.db"
  return ,($raw | ConvertFrom-Json)
}

function New-SeededAgent([string]$Bin, [string]$AgentName, [string]$Harness) {
  for ($try = 1; $try -le 6; $try++) {
    $null = (& $Bin agents create $AgentName --harness $Harness 2>&1 | Out-String)
    if ($LASTEXITCODE -eq 0) { return }
    # Only accept an existing agent if `agents show` explicitly confirms that exact agent exists.
    $showRaw = (& $Bin --json agents show $AgentName 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -eq 0 -and $showRaw) {
      try {
        $showObj = $showRaw | ConvertFrom-Json
        if ($showObj.name -eq $AgentName -or ($showObj.agent -and $showObj.agent.name -eq $AgentName)) {
          return
        }
      } catch { }
    }
    Start-Sleep 4
  }
  throw "Failed creating or verifying seeded agent '$AgentName' after 6 attempts"
}

function Get-TaskXmlObject([string]$TaskName) {
  $raw = (& schtasks.exe /Query /TN $TaskName /XML | Out-String)
  if ($LASTEXITCODE -ne 0 -or -not $raw.Trim()) { return $null }
  return [xml]$raw
}

function Assert-ServiceTaskOwned([xml]$Doc, [string]$ExpectedUser, [string]$ExpectedSid, [string]$ExpectedLauncher, [string]$ExpectedNexusHome) {
  if (-not $Doc) { throw "EgregoreNexusDaemon task XML is missing" }
  $principal = $Doc.Task.Principals.Principal
  $settings = $Doc.Task.Settings
  $exec = $Doc.Task.Actions.Exec
  if (-not $principal -or -not $settings -or -not $exec) { throw "EgregoreNexusDaemon XML missing required sections" }
  $null = Invoke-Guard "task" @{
    userId            = "$($principal.UserId)"
    expectedUser      = $ExpectedUser
    expectedSid       = $ExpectedSid
    logonType         = "$($principal.LogonType)"
    runLevel          = "$($principal.RunLevel)"
    hidden            = "$($settings.Hidden)"
    disallowBatteries = "$($settings.DisallowStartIfOnBatteries)"
    stopBatteries     = "$($settings.StopIfGoingOnBatteries)"
    execLimit         = "$($settings.ExecutionTimeLimit)"
    command           = "$($exec.Command)"
    expectedLauncher  = $ExpectedLauncher
    args              = "$($exec.Arguments)"
    expectedHome      = $ExpectedNexusHome
  }
}

function Get-OwnedSessionProcesses([string[]]$Names, [string[]]$AllowedPrefixes) {
  $owned = @()
  foreach ($proc in (Get-Process -Name $Names -ErrorAction SilentlyContinue)) {
    if ($proc.SessionId -ne $sessionId) { continue }
    $path = $null
    try { $path = $proc.Path } catch { $path = $null }
    if (-not $path) { continue }
    $fullPath = [System.IO.Path]::GetFullPath($path)
    foreach ($prefix in $AllowedPrefixes) {
      $normPrefix = [System.IO.Path]::GetFullPath($prefix).TrimEnd('\', '/') + '\'
      if ($fullPath.StartsWith($normPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        $owned += $proc
        break
      }
    }
  }
  return $owned
}

function Get-ExactSessionProcesses([string]$Name, [string]$ExactPath) {
  $target = [System.IO.Path]::GetFullPath($ExactPath)
  $owned = @()
  foreach ($proc in (Get-Process -Name $Name -ErrorAction SilentlyContinue)) {
    if ($proc.SessionId -ne $sessionId) { continue }
    $path = $null
    try { $path = $proc.Path } catch { $path = $null }
    if (-not $path) { continue }
    if ([System.IO.Path]::GetFullPath($path).Equals($target, [System.StringComparison]::OrdinalIgnoreCase)) {
      $owned += $proc
    }
  }
  return $owned
}

function Wait-ForLensExit([int]$TimeoutSec) {
  for ($i = 0; $i -lt $TimeoutSec; $i++) {
    $running = @(Get-OwnedSessionProcesses -Names @("egregore-lens") -AllowedPrefixes @($lensInstallRoot))
    if ($running.Count -eq 0) { return }
    Start-Sleep 1
  }
  throw "Lens process did not exit within ${TimeoutSec}s"
}

try {
  if ($Phase -eq 1) {
    if (-not $OldSetup -or -not (Test-Path -LiteralPath $OldSetup)) { throw "Missing -OldSetup installer path" }
    if (-not $NewSetup -or -not (Test-Path -LiteralPath $NewSetup)) { throw "Missing -NewSetup installer path" }
    if (-not $ExpectedNewVersion) { throw "Missing -ExpectedNewVersion (required for exact version check)" }
    $oc = Get-Command opencode -ErrorAction SilentlyContinue
    if (-not $oc) { throw "OpenCode CLI is required on PATH for the full proof (refusing to skip mid-turn verification)" }

    $env:NEXUS_HOME = $nexusHome
    $oldSetupFull = (Resolve-Path -LiteralPath $OldSetup).Path
    $newSetupFull = (Resolve-Path -LiteralPath $NewSetup).Path

    Write-Host "RUN_ID=$runId"
    Write-Host "WORK_DIR=$WorkDir"
    Write-Host "=== 1. Install previous version in Session $sessionId (LeastPrivilege) ==="
    Invoke-Session1Task "LensProof-$runId-InstallOld" $oldSetupFull "/S"
    for ($i = 0; $i -lt 90; $i++) {
      if ((Test-Path -LiteralPath (Join-Path $lensInstallRoot "egregore-lens.exe")) -and
          (Get-OwnedSessionProcesses -Names @("nexus") -AllowedPrefixes @($lensInstallRoot)).Count -gt 0) { break }
      Start-Sleep 2
    }
    $oldNexus = Join-Path $lensInstallRoot "resources\nexus\bin\nexus.exe"
    $oldReady = $false
    for ($i = 0; $i -lt 45; $i++) {
      & $oldNexus --json agents list *> $null
      if ($LASTEXITCODE -eq 0) { $oldReady = $true; break }
      Start-Sleep 2
    }
    if (-not $oldReady) { throw "Previous nexus daemon never became IPC-ready" }

    $oldRuntimeBackup = Join-Path $WorkDir "old-nexus"
    if (Test-Path -LiteralPath $oldRuntimeBackup) { throw "Refusing to overwrite existing backup directory: $oldRuntimeBackup" }
    New-Item -ItemType Directory -Force -Path $oldRuntimeBackup | Out-Null
    Copy-Item -LiteralPath (Join-Path $lensInstallRoot "resources\nexus") -Destination $oldRuntimeBackup -Recurse -Force
    $oldRuntimeBackup = Join-Path $oldRuntimeBackup "nexus"

    New-SeededAgent $oldNexus "alpha-worker" "codex"
    New-SeededAgent $oldNexus "beta-worker" "claude"
    $beforePairs = Get-DurableAgentPairs $nexusHome
    $null = Invoke-Guard "agents" @{
      pairs         = @($beforePairs)
      requiredNames = @("alpha-worker", "beta-worker")
    }
    Write-Host "BEFORE_AGENTS=$(($beforePairs | ForEach-Object { "$($_.name)=$($_.agent_id)" }) -join ',')"

    Write-Host "=== 2. Live upgrade while previous Lens runs ==="
    Invoke-Session1Task "LensProof-$runId-InstallNew" $newSetupFull "/S"
    Wait-ForSetup "LensProof-$runId-InstallNew"
    $manifestPath = Join-Path $lensInstallRoot "resources\nexus\nexus-bundle-manifest.json"
    $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    $expectedActive = Invoke-Guard "runtime" @{
      expectedVersion = $ExpectedNewVersion
      nexusVersion = $manifest.nexusVersion
      sourceCommit = $manifest.sourceCommit
    }
    $binDir = Join-Path $runtimeRoot "versions\$expectedActive\bin"
    $newNexus = Join-Path $binDir "nexus.exe"
    $newLauncher = Join-Path $binDir "nexus-tray.exe"
    $startedLens = Start-LensFromMenu
    Wait-ForActiveRuntime $startedLens

    $newReady = $false
    for ($i = 0; $i -lt 45; $i++) {
      & $newNexus --json agents list *> $null
      if ($LASTEXITCODE -eq 0) { $newReady = $true; break }
      Start-Sleep 2
    }
    if (-not $newReady) { throw "Upgraded nexus daemon never became IPC-ready" }

    $newVersionRaw = (& $newNexus --version | Out-String).Trim()
    Assert-ExitOk $LASTEXITCODE "nexus --version"
    $parsedNewVersion = Invoke-Guard "version" @{
      reportedVersionText = $newVersionRaw
      expectedVersion     = $ExpectedNewVersion
    }
    Write-Host "NEW_NEXUS_VERSION=$parsedNewVersion"

    $afterPairs = Get-DurableAgentPairs $nexusHome
    foreach ($bp in $beforePairs) {
      $match = $afterPairs | Where-Object { $_.agent_id -eq $bp.agent_id -and $_.name -eq $bp.name }
      if (-not $match) {
        throw "Durable agent missing or identity changed after upgrade: $($bp.name) ($($bp.agent_id))"
      }
    }
    $null = Invoke-Guard "agents" @{
      pairs         = @($afterPairs)
      requiredNames = @("alpha-worker", "beta-worker")
    }
    Write-Host "AFTER_AGENTS_VERIFIED=$(@($afterPairs).Count) (alpha-worker, beta-worker, and all pre-upgrade IDs preserved)"

    Write-Host "=== 3. Assert EgregoreNexusDaemon task XML ==="
    $taskDoc = Get-TaskXmlObject "EgregoreNexusDaemon"
    Assert-ServiceTaskOwned -Doc $taskDoc -ExpectedUser $realUser -ExpectedSid $currentSid -ExpectedLauncher $newLauncher -ExpectedNexusHome $nexusHome

    Write-Host "=== 4. Strict Gateway health check ==="
    $gwOk = $false
    for ($g = 0; $g -lt 15; $g++) {
      $gwRaw = (& curl.exe -sS --max-time 2 http://127.0.0.1:4100/api/v1/health 2>&1 | Out-String)
      if ($LASTEXITCODE -eq 0 -and $gwRaw.Trim()) {
        try {
          $gwObj = $gwRaw | ConvertFrom-Json
          if ($gwObj.status -eq "ok" -and $gwObj.store -eq "gateway" -and $gwObj.projection.status -eq "ok") {
            Write-Host "GATEWAY_HEALTH=$gwRaw"
            $gwOk = $true
            break
          }
        } catch { }
      }
      Start-Sleep 2
    }
    if (-not $gwOk) { throw "Gateway health did not reach status=ok, store=gateway, projection.status=ok" }

    Write-Host "=== 5. Recursive executable audit (zero foreign provider binaries) ==="
    $allExes = @()
    foreach ($dir in @($lensInstallRoot, $runtimeRoot)) {
      if (Test-Path -LiteralPath $dir) {
        $allExes += Get-ChildItem -LiteralPath $dir -Recurse -Filter "*.exe" | ForEach-Object { $_.FullName }
      }
    }
    $foreign = $allExes | Where-Object { (Split-Path $_ -Leaf) -match '^(claude|codex|agy|opencode|anthropic|openai)' }
    if (@($foreign).Count -gt 0) { throw "Foreign provider binaries found: $($foreign -join ', ')" }
    Write-Host "FOREIGN_EXE_COUNT=0"

    Write-Host "=== 6. Live Lens + active OpenCode turn -> confirm exit -> exact post-exit reply ==="
    $liveLens = @(Get-OwnedSessionProcesses -Names @("egregore-lens") -AllowedPrefixes @($lensInstallRoot))
    if ($liveLens.Count -eq 0) { throw "Lens must be running before sending the mid-turn OpenCode prompt" }
    $launch = (& $newNexus launch opencode --name gamma-worker --headless --detach --cwd $WorkDir 2>&1 | Out-String).Trim()
    Assert-ExitOk $LASTEXITCODE "launch opencode gamma-worker"
    Write-Host "LAUNCH_OPENCODE=$launch"
    $launchedRuntimeId = ""
    if ($launch -match '^gamma-worker:([A-Za-z0-9_-]+)$') {
      $launchedRuntimeId = $matches[1]
    }
    if (-not $launchedRuntimeId) {
      throw "Could not parse launched runtimeId from output: '$launch'"
    }

    # Wait for the launched OpenCode runtime to be active and idle before sending the prompt.
    $turnIdle = $false
    for ($m = 0; $m -lt 30; $m++) {
      $showRaw = (& $newNexus --json agents show gamma-worker 2>&1 | Out-String).Trim()
      if ($LASTEXITCODE -eq 0 -and $showRaw) {
        try {
          $showObj = $showRaw | ConvertFrom-Json
          $tmpIdle = [System.IO.Path]::GetTempFileName()
          try {
            [System.IO.File]::WriteAllText($tmpIdle, (@{
              agentShowResponse = $showObj
              expectedAgentName = "gamma-worker"
              expectedRuntimeId = $launchedRuntimeId
              harness           = "opencode"
            } | ConvertTo-Json -Depth 10), (New-Object System.Text.UTF8Encoding($false)))
            & node $guards turn-idle $tmpIdle *> $null
            if ($LASTEXITCODE -eq 0) { $turnIdle = $true; break }
          } finally {
            Remove-Item -LiteralPath $tmpIdle -Force -ErrorAction SilentlyContinue
          }
        } catch { }
      }
      Start-Sleep -Milliseconds 500
    }
    if (-not $turnIdle) { throw "gamma-worker runtime '$launchedRuntimeId' never reported active+idle before send" }

    $a = Get-Random -Minimum 13 -Maximum 49
    $b = Get-Random -Minimum 17 -Maximum 53
    $expectedAnswer = "$($a * $b)"
    & $newNexus msg dm gamma-worker -m "Count silently from 1 to 20, wait 3 seconds, then compute $a * $b and reply with only the integer result." | Out-Host
    Assert-ExitOk $LASTEXITCODE "msg dm gamma-worker"

    # Confirm the exact launched runtime reports active AND turnActive === true (foreground turn)
    # BEFORE closing Lens, so background work, subagents, or queued requests cannot pass.
    $turnActive = $false
    for ($m = 0; $m -lt 40; $m++) {
      $showRaw = (& $newNexus --json agents show gamma-worker 2>&1 | Out-String).Trim()
      if ($LASTEXITCODE -eq 0 -and $showRaw) {
        try {
          $showObj = $showRaw | ConvertFrom-Json
          $tmpWork = [System.IO.Path]::GetTempFileName()
          try {
            [System.IO.File]::WriteAllText($tmpWork, (@{
              agentShowResponse = $showObj
              expectedAgentName = "gamma-worker"
              expectedRuntimeId = $launchedRuntimeId
              harness           = "opencode"
            } | ConvertTo-Json -Depth 10), (New-Object System.Text.UTF8Encoding($false)))
            & node $guards turn-active $tmpWork *> $null
            if ($LASTEXITCODE -eq 0) { $turnActive = $true; break }
          } finally {
            Remove-Item -LiteralPath $tmpWork -Force -ErrorAction SilentlyContinue
          }
        } catch { }
      }
      Start-Sleep -Milliseconds 250
    }
    if (-not $turnActive) { throw "gamma-worker runtime '$launchedRuntimeId' never reported active with turnActive === true before closing Lens" }

    # Re-confirm Lens is still alive right before closing it.
    $stillLiveLens = @(Get-OwnedSessionProcesses -Names @("egregore-lens") -AllowedPrefixes @($lensInstallRoot))
    if ($stillLiveLens.Count -eq 0) { throw "Lens exited before gamma-worker turn could be interrupted mid-turn" }
    $stillLiveLens | Stop-Process -ErrorAction SilentlyContinue
    Wait-ForLensExit 20
    $exitConfirmedTs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()

    $matched = $null
    for ($w = 0; $w -lt 30; $w++) {
      $histRaw = (& $newNexus --json msg history --with gamma-worker --limit 20 2>&1 | Out-String).Trim()
      if ($LASTEXITCODE -eq 0 -and $histRaw) {
        try {
          $histObj = $histRaw | ConvertFrom-Json
          $tmpReply = [System.IO.Path]::GetTempFileName()
          try {
            [System.IO.File]::WriteAllText($tmpReply, (@{
              history         = $histObj
              expectedSender  = "gamma-worker"
              expectedAnswer  = $expectedAnswer
              exitConfirmedTs = $exitConfirmedTs
            } | ConvertTo-Json -Depth 10), (New-Object System.Text.UTF8Encoding($false)))
            $hit = (& node $guards reply $tmpReply 2>&1 | Out-String).Trim()
            if ($LASTEXITCODE -eq 0 -and $hit) {
              $matched = $hit
              break
            }
          } finally {
            Remove-Item -LiteralPath $tmpReply -Force -ErrorAction SilentlyContinue
          }
        } catch { }
      }
      Start-Sleep 2
    }
    if (-not $matched) {
      throw "No exact reply '$expectedAnswer' from gamma-worker strictly after confirmed Lens exit ($exitConfirmedTs)"
    }
    Write-Host "MIDTURN_REPLY_VERIFIED=$matched"

    Write-Host "=== 7. Owned standalone prior-version daemon upgrades cleanly on new Lens launch ==="
    $ownedDoc = Get-TaskXmlObject "EgregoreNexusDaemon"
    Assert-ServiceTaskOwned -Doc $ownedDoc -ExpectedUser $realUser -ExpectedSid $currentSid -ExpectedLauncher $newLauncher -ExpectedNexusHome $nexusHome
    & schtasks.exe /End /TN EgregoreNexusDaemon | Out-Null
    & schtasks.exe /Delete /TN EgregoreNexusDaemon /F | Out-Null
    Assert-ExitOk $LASTEXITCODE "schtasks /Delete EgregoreNexusDaemon"
    for ($k = 0; $k -lt 10; $k++) {
      $leftN = @(Get-ExactSessionProcesses -Name "nexus" -ExactPath $newNexus)
      $leftT = @(Get-ExactSessionProcesses -Name "nexus-tray" -ExactPath $newLauncher)
      $left = @($leftN + $leftT)
      if ($left.Count -eq 0) { break }
      $left | Stop-Process -Force -ErrorAction SilentlyContinue
      Start-Sleep 1
    }
    if (@(Get-ExactSessionProcesses -Name "nexus" -ExactPath $newNexus).Count -gt 0 -or
        @(Get-ExactSessionProcesses -Name "nexus-tray" -ExactPath $newLauncher).Count -gt 0) {
      throw "Owned nexus/nexus-tray processes did not exit before standalone prior-version test"
    }

    $oldBin = Join-Path $oldRuntimeBackup "bin\nexus.exe"
    $startOldCmd = Join-Path $WorkDir "start-old.cmd"
    Set-Content -Encoding ASCII -LiteralPath $startOldCmd -Value "@echo off`r`nset NEXUS_HOME=$nexusHome`r`n`"$oldBin`" daemon start > `"$WorkDir\old-daemon.log`" 2>&1"
    Invoke-Session1Task "LensProof-$runId-StartOld" $startOldCmd ""
    $oldPid = $null
    for ($i = 0; $i -lt 45; $i++) {
      $p = Get-ExactSessionProcesses -Name "nexus" -ExactPath $oldBin | Select-Object -First 1
      if ($p) {
        & $oldBin --json agents list *> $null
        if ($LASTEXITCODE -eq 0) { $oldPid = $p.Id; break }
      }
      Start-Sleep 1
    }
    if (-not $oldPid) { throw "Failed starting standalone previous-version daemon" }

    $startedLens = Start-LensFromMenu
    Wait-ForActiveRuntime $startedLens
    $upgraded = $false
    for ($i = 0; $i -lt 45; $i++) {
      $p = Get-ExactSessionProcesses -Name "nexus" -ExactPath $newNexus | Select-Object -First 1
      $t = Get-ExactSessionProcesses -Name "nexus-tray" -ExactPath $newLauncher | Select-Object -First 1
      if ($p -and $t -and $p.Id -ne $oldPid) {
        & $newNexus --json agents list *> $null
        if ($LASTEXITCODE -eq 0) { $upgraded = $true; break }
      }
      Start-Sleep 2
    }
    if (-not $upgraded) { throw "New Lens failed to upgrade standalone prior-version daemon" }

    $bootUtc = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString("o")
    $stateObj = [ordered]@{
      runId                = $runId
      userName             = $realUser
      userSid              = $currentSid
      sessionId            = $sessionId
      bootTimeUtc          = $bootUtc
      expectedNewVersion   = $parsedNewVersion
      expectedBinaryPath   = $newNexus
      expectedLauncherPath = $newLauncher
      nexusHome            = $nexusHome
      beforeAgents         = $beforePairs
    }
    [System.IO.File]::WriteAllText($statePath, ($stateObj | ConvertTo-Json -Depth 5), (New-Object System.Text.UTF8Encoding($false)))
    Write-Host "PHASE1_PASS — reboot now, then run: .\scripts\windows\verify-upgrade-proof.ps1 -Phase 2 -WorkDir '$WorkDir'"
  } else {
    if (-not (Test-Path -LiteralPath $statePath)) {
      throw "Missing Phase 1 state file: $statePath (run -Phase 1 first and pass the same -WorkDir)"
    }
    $state = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
    if ($state.userName -ne $realUser -or $state.userSid -ne $currentSid) {
      throw "User mismatch between Phase 1 ('$($state.userName)') and Phase 2 ('$realUser')"
    }
    if (-not $state.expectedBinaryPath -or -not $state.expectedLauncherPath -or -not $state.nexusHome) {
      throw "Phase 1 state file missing required expected paths or nexusHome"
    }
    $env:NEXUS_HOME = $state.nexusHome
    $currentBootUtc = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString("o")
    if ($currentBootUtc -eq $state.bootTimeUtc) {
      throw "OS has not rebooted since Phase 1 (LastBootUpTime unchanged: $currentBootUtc)"
    }

    Write-Host "=== 8. Post-reboot zero-click auto-start ==="
    $newNexus = $state.expectedBinaryPath
    $newLauncher = $state.expectedLauncherPath
    $autoStarted = $false
    for ($i = 0; $i -lt 60; $i++) {
      $p = Get-ExactSessionProcesses -Name "nexus" -ExactPath $newNexus | Select-Object -First 1
      $t = Get-ExactSessionProcesses -Name "nexus-tray" -ExactPath $newLauncher | Select-Object -First 1
      if ($p -and $t) { $autoStarted = $true; break }
      Start-Sleep 1
    }
    if (-not $autoStarted) { throw "Expected nexus.exe ($newNexus) and nexus-tray.exe ($newLauncher) did not auto-start after reboot" }
    & $newNexus --json agents list *> $null
    Assert-ExitOk $LASTEXITCODE "post-reboot IPC readiness"

    Write-Host "=== 9. Force-kill owned nexus.exe & verify recovery (< 10s) ==="
    $victim = Get-ExactSessionProcesses -Name "nexus" -ExactPath $newNexus | Select-Object -First 1
    if (-not $victim) { throw "Could not find owned nexus.exe to force-kill" }
    $beforePid = $victim.Id
    $t0 = Get-Date
    Stop-Process -Id $beforePid -Force
    $recovered = $false
    for ($i = 0; $i -lt 20; $i++) {
      Start-Sleep -Milliseconds 500
      $p = Get-ExactSessionProcesses -Name "nexus" -ExactPath $newNexus | Select-Object -First 1
      if ($p -and $p.Id -ne $beforePid) {
        & $newNexus --json agents list *> $null
        if ($LASTEXITCODE -eq 0) {
          $st = (& $newNexus | Out-String)
          if ($st -match "Daemon: running") { $recovered = $true; break }
        }
      }
    }
    $dt = [math]::Round(((Get-Date) - $t0).TotalSeconds, 2)
    Write-Host "FORCE_KILL_RECOVERY recovered=$recovered elapsed_sec=$dt"
    if (-not $recovered -or $dt -ge 10) { throw "Force-kill recovery failed or took >= 10s ($dt s)" }

    Write-Host "=== 10. Clean uninstall (asserts ownership & preserves nexus.db) ==="
    $taskDoc = Get-TaskXmlObject "EgregoreNexusDaemon"
    Assert-ServiceTaskOwned -Doc $taskDoc -ExpectedUser $realUser -ExpectedSid $currentSid -ExpectedLauncher $newLauncher -ExpectedNexusHome $state.nexusHome
    $uninst = Join-Path $lensInstallRoot "Uninstall.exe"
    if (-not (Test-Path -LiteralPath $uninst)) { throw "Missing uninstaller: $uninst" }
    $proc = Start-Process -FilePath $uninst -ArgumentList "/S" -Wait -PassThru
    Assert-ExitOk $proc.ExitCode "Uninstall.exe /S"

    $cleanDone = $false
    for ($i = 0; $i -lt 45; $i++) {
      $exeGone = -not (Test-Path -LiteralPath (Join-Path $lensInstallRoot "egregore-lens.exe"))
      $rtGone = -not (Test-Path -LiteralPath $runtimeRoot)
      $left = @(Get-ExactSessionProcesses -Name "nexus" -ExactPath $newNexus) + @(Get-ExactSessionProcesses -Name "nexus-tray" -ExactPath $newLauncher)
      if ($exeGone -and $rtGone -and $left.Count -eq 0) { $cleanDone = $true; break }
      Start-Sleep 1
    }
    if (-not $cleanDone) { throw "Uninstall did not complete cleanly (files or owned processes remain)" }
    & schtasks.exe /Query /TN EgregoreNexusDaemon *> $null
    if ($LASTEXITCODE -eq 0) { throw "EgregoreNexusDaemon task still exists after uninstall" }
    $dbPath = Join-Path $state.nexusHome "nexus.db"
    if (-not (Test-Path -LiteralPath $dbPath)) { throw "User database was not preserved: $dbPath" }
    Write-Host "PHASE2_PASS (runId=$($state.runId), log=$proofLog)"
  }
} finally {
  Stop-Transcript | Out-Null
}
