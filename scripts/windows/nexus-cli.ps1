# Keep the original user PATH spelling, variables, order and registry type.
param([Parameter(Mandatory)][string]$InstallDir, [switch]$Remove)
$ErrorActionPreference = 'Stop'
$bin = Join-Path $InstallDir 'resources\nexus\bin'
if ($bin.Contains(';')) { throw 'Installation path contains a PATH separator.' }
$owner = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\EgregoreLens'
if ($Remove) {
    if ((Get-ItemPropertyValue -LiteralPath $owner -Name NexusPath -ErrorAction SilentlyContinue) -ne $bin) { return }
} else {
    if (!(Test-Path -LiteralPath (Join-Path $bin 'nexus.exe') -PathType Leaf)) { throw 'Missing bundled Nexus.' }
    $app = 'egregore-lens.exe'
    $hash = (Get-FileHash -LiteralPath (Join-Path $InstallDir $app) -Algorithm SHA256).Hash.ToLowerInvariant()
    $note = @{application=$app; sha256=$hash} | ConvertTo-Json -Compress
    [IO.File]::WriteAllText((Join-Path $bin 'nexus-update.json'), $note, [Text.Encoding]::ASCII)
}

$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
try {
    $path = $key.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $kind = if ($null -eq $path) { [Microsoft.Win32.RegistryValueKind]::ExpandString } else { $key.GetValueKind('Path') }
    if ($kind.ToString() -notin @('String','ExpandString')) { throw 'Unexpected user PATH type.' }
    $entries = @($path -split ';')
    if ($Remove) {
        $index = [Array]::LastIndexOf($entries, $bin)
        if ($index -lt 0) { return }
        $entries = [Collections.ArrayList]::new($entries)
        $entries.RemoveAt($index)
        $value = $entries -join ';'
    } else {
        if ($entries -contains $bin) { return }
        $value = if ($path) { "$path;$bin" } else { $bin }
        if ($value.Length -ge 32767) { throw 'User PATH is too long.' }
        New-ItemProperty -LiteralPath $owner -Name NexusPath -Value $bin -PropertyType String -Force | Out-Null
    }
    if ($Remove -and !$value) { $key.DeleteValue('Path', $false) }
    else { $key.SetValue('Path', $value, $kind) }
} finally {
    $key.Dispose()
}
