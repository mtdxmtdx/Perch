# 只核对现有样本，不改变 Perch 的运行状态。
param([string]$Evidence)
$ErrorActionPreference = 'Stop'
if (!$Evidence) {
    $folder = "$env:LOCALAPPDATA\Perch\ACP-Check"
    $latest = Get-ChildItem -LiteralPath $folder -File -Filter 'run.json' -Depth 1 |
        Sort-Object LastWriteTimeUtc -Descending |
        Select-Object -First 1
    if (!$latest) { throw 'No isolation evidence found. Specify -Evidence with a run.json file.' }
    $Evidence = $latest.FullName
}
$run = Get-Content -LiteralPath $Evidence -Raw -Encoding UTF8 | ConvertFrom-Json
if (!$run.marker -or !$run.ids.Count -or !$run.checkedAtUnix) { throw 'Missing test session data.' }
$exe = (Get-Command agy.exe -CommandType Application -ErrorAction Stop).Source
if ((Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash -ne $run.sha256) {
    throw 'CLI changed. A new isolation test is required.'
}
$normalList = & $exe conversations list --limit 0 | Out-String
if ($LASTEXITCODE -ne 0) { throw 'Cannot verify normal CLI history.' }
$profiles = @('antigravity', 'antigravity-cli')
$recent = foreach ($surface in $profiles) {
    $cache = "$HOME\.gemini\$surface\cache\last_conversations.json"
    if (Test-Path -LiteralPath $cache) { Get-Content -LiteralPath $cache -Raw -Encoding UTF8 }
}
$dailyHistory = @($normalList) + @($recent)
foreach ($id in $run.ids) {
    if ($id -ne ([guid]$id).ToString()) { throw 'Invalid session ID.' }
    if (!(Test-Path -LiteralPath "$env:LOCALAPPDATA\Perch\Antigravity\data\conversations\$id.db" -PathType Leaf)) {
        throw 'Missing private session. Cannot verify isolation.'
    }
    foreach ($surface in $profiles) {
        if (Test-Path -LiteralPath "$HOME\.gemini\$surface\conversations\$id.db") {
            throw 'Session was found outside Perch.'
        }
    }
    if ($dailyHistory -match [regex]::Escape($id)) {
        throw 'Session found in the normal CLI list or recent sessions.'
    }
}
if ($dailyHistory -match [regex]::Escape($run.marker)) { throw 'Marker found in daily history.' }
Write-Output "PASS: $($run.ids.Count) private sessions, no normal database, list or recent-session matches."
$boot = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime()
if ($boot -le [DateTimeOffset]::FromUnixTimeSeconds($run.checkedAtUnix).UtcDateTime) {
    Write-Output 'PENDING: repeat the isolation check after the next Windows restart.'
    exit 3
}
Write-Output "New Windows boot detected. Verify desktop search, /resume and Agent View manually: $($run.marker)"
