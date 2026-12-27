param(
    [Parameter(Mandatory = $true)]
    [string]$StagingDir,
    [string]$LogPath = ""
)
$ErrorActionPreference = 'Stop'

function Write-Log([string]$msg) {
    if (-not $LogPath) { return }
    try {
        $parent = Split-Path -Parent $LogPath
        if ($parent -and -not (Test-Path -LiteralPath $parent)) {
            New-Item -ItemType Directory -Force -Path $parent | Out-Null
        }
        $ts = [DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
        [System.IO.File]::AppendAllText($LogPath, "[$ts] $msg`r`n", [System.Text.Encoding]::UTF8)
    } catch {
        # Logging must never fail verification.
    }
}

$sw = [System.Diagnostics.Stopwatch]::StartNew()
try {
    $root = [System.IO.Path]::GetFullPath($StagingDir).TrimEnd('\')
    $longRoot = if ($root.StartsWith('\\?\')) { $root } else { '\\?\' + $root }
    $manifest = $longRoot + '\install-manifest.txt'
    if (-not [System.IO.File]::Exists($manifest)) {
        Write-Log "verify_fail code=2 reason=manifest_missing path=$manifest"
        Write-Output "manifest_missing"
        exit 2
    }

    $lines = [System.IO.File]::ReadAllLines($manifest, [System.Text.Encoding]::UTF8)
    if (-not $lines -or $lines.Length -lt 10) {
        Write-Log "verify_fail code=3 reason=manifest_too_short count=$($lines.Length)"
        Write-Output "manifest_too_short"
        exit 3
    }

    # Single Win32 directory enumeration pass (FindFirstFileW/FindNextFileW) returns
    # every relative path and byte size in < 1s, with \\?\ long-path support.
    $actual = New-Object 'System.Collections.Generic.Dictionary[string,int64]' ([System.StringComparer]::OrdinalIgnoreCase)
    $prefixLen = $longRoot.Length + 1
    $dirInfo = New-Object System.IO.DirectoryInfo($longRoot)
    foreach ($fi in $dirInfo.EnumerateFiles('*', [System.IO.SearchOption]::AllDirectories)) {
        $rel = $fi.FullName.Substring($prefixLen)
        $actual[$rel] = $fi.Length
    }

    $checked = 0
    foreach ($line in $lines) {
        if (-not $line) { continue }
        $idx = $line.LastIndexOf('|')
        if ($idx -le 0) {
            Write-Log "verify_fail code=4 reason=malformed_manifest_line"
            Write-Output "malformed_manifest_line"
            exit 4
        }
        $rel = $line.Substring(0, $idx)
        $expectedSize = [int64]$line.Substring($idx + 1)
        $actualSize = [int64]0
        if (-not $actual.TryGetValue($rel, [ref]$actualSize)) {
            Write-Log "verify_fail code=5 reason=missing file=$rel elapsed_ms=$($sw.ElapsedMilliseconds)"
            Write-Output "missing:$rel"
            exit 5
        }
        if ($actualSize -ne $expectedSize) {
            Write-Log "verify_fail code=6 reason=size_mismatch file=$rel actual=$actualSize expected=$expectedSize elapsed_ms=$($sw.ElapsedMilliseconds)"
            Write-Output "size_mismatch:$rel"
            exit 6
        }
        $checked++
    }

    $uninstSize = [int64]0
    if (-not $actual.TryGetValue('Uninstall.exe', [ref]$uninstSize) -or $uninstSize -le 0) {
        Write-Log "verify_fail code=7 reason=uninstaller_missing elapsed_ms=$($sw.ElapsedMilliseconds)"
        Write-Output "uninstaller_missing"
        exit 7
    }

    $sw.Stop()
    Write-Log "verify_ok checked=$checked total_files=$($actual.Count) elapsed_ms=$($sw.ElapsedMilliseconds)"
    Write-Output "ok"
    exit 0
} catch {
    $sw.Stop()
    $errMsg = $_.Exception.Message
    Write-Log "verify_fail code=8 reason=exception error=$errMsg elapsed_ms=$($sw.ElapsedMilliseconds)"
    Write-Output "exception:$errMsg"
    exit 8
}
