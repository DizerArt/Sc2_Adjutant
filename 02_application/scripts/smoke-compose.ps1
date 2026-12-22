param([string]$Executable, [string]$PostmatchReplay, [switch]$RequireMapBackground, [switch]$MinimapOnly, [switch]$RefinePositions, [switch]$MissingPositionBuild, [switch]$CheckBuildImport, [switch]$CheckVoices)
$ErrorActionPreference = 'Stop'
if ($RefinePositions -and $MissingPositionBuild) { throw 'Choose just one position scenario.' }
if (($RefinePositions -or $MissingPositionBuild) -and -not $PostmatchReplay) { throw 'Position smoke requires an explicit -PostmatchReplay and local SC2.' }
if (($RequireMapBackground -or $MinimapOnly) -and -not $PostmatchReplay) { throw 'Map smoke requires an explicit -PostmatchReplay.' }
function Read-Sha256([string]$Path) {
    $algorithm = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead($Path)
    try { return [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-','') }
    finally { $stream.Dispose(); $algorithm.Dispose() }
}
$applicationRoot = Split-Path -Parent $PSScriptRoot
if (-not $Executable) { $Executable = Join-Path $applicationRoot 'release/compose-preview/SC2 Adjutant Compose.exe' }
$Executable = (Resolve-Path -LiteralPath $Executable).Path
if ($CheckBuildImport -and -not $PostmatchReplay) { throw 'Build import smoke requires an explicit replay.' }
$beforeReplay = $null
if ($PostmatchReplay) {
    if ($PostmatchReplay -notmatch '^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)') { throw 'Postmatch smoke requires an explicit absolute replay path.' }
    $PostmatchReplay = (Resolve-Path -LiteralPath $PostmatchReplay).ProviderPath
    $replayItem = Get-Item -LiteralPath $PostmatchReplay
    if ($replayItem.PSIsContainer -or $replayItem.Extension -ine '.SC2Replay' -or $replayItem.Length -le 0 -or $replayItem.Length -gt 64MB -or ($replayItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Postmatch smoke requires a regular .SC2Replay file within the 64 MiB limit.' }
    $beforeReplay = Read-Sha256 $PostmatchReplay
}
$testRoot = Join-Path $applicationRoot ('.compose-test-data/smoke-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $testRoot -Force | Out-Null
$fixture = Get-Content -LiteralPath (Join-Path $applicationRoot 'src-tauri/tests/fixtures/storage-parity.json') -Raw -Encoding UTF8 | ConvertFrom-Json
[IO.File]::WriteAllText((Join-Path $testRoot 'opponents.csv'), $fixture.csv.opponents, [Text.UTF8Encoding]::new($false))
$missing = Join-Path $testRoot 'Missing, test selection (01).SC2Replay'
$matches = $fixture.csv.matches.Replace($fixture.csv.expectedMatches[0].replayPath, '"' + $missing + '"')
if ($CheckBuildImport) {
    $matches = $matches.TrimEnd() + "`n" + 'm2,o1,2026-10-24T00:00:00.000Z,Build copy,Terran,Zerg,win,,,,"' + $PostmatchReplay.Replace('"','""') + '",false,[],2026-10-24T00:00:00.000Z,2026-10-24T00:00:00.000Z' + "`n"
}
[IO.File]::WriteAllText((Join-Path $testRoot 'matches.csv'), $matches, [Text.UTF8Encoding]::new($false))
$settings = @{ language = 'ru'; externalSourcesEnabled = $false; overlayEnabled = $false; voice = @{ enabled = $false }; replayDirectory = $testRoot }
[IO.File]::WriteAllText((Join-Path $testRoot 'settings.json'), ($settings | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
$beforeOpponent = Read-Sha256 (Join-Path $testRoot 'opponents.csv')
$beforeMatch = Read-Sha256 (Join-Path $testRoot 'matches.csv')
$previousData = $env:SC2_ASSISTANT_DATA_DIR
$previousWebViewData = $env:WEBVIEW2_USER_DATA_FOLDER
$previousReport = $env:SC2_COMPOSE_SMOKE_REPORT
$previousReplay = $env:SC2_COMPOSE_SMOKE_REPLAY
$previousMinimap = $env:SC2_COMPOSE_SMOKE_MINIMAP
$previousPositions = $env:SC2_COMPOSE_SMOKE_POSITIONS
$previousVoices = $env:SC2_COMPOSE_SMOKE_VOICES
$process = $null
try {
    $env:SC2_ASSISTANT_DATA_DIR = $testRoot
    # Both launches share a test browser profile, isolated from the interactive client's cache and window state.
    $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $testRoot 'WebView2'
    $env:SC2_COMPOSE_SMOKE_REPORT = Join-Path $testRoot 'report.json'
    # Inherited opt-in paths must never turn an ordinary smoke into a personal-file read.
    $env:SC2_COMPOSE_SMOKE_REPLAY = if ($PostmatchReplay) { $PostmatchReplay } else { $null }
    $env:SC2_COMPOSE_SMOKE_VOICES = if ($CheckVoices) { '1' } else { $null }
    $env:SC2_COMPOSE_SMOKE_MINIMAP = if ($MinimapOnly) { '1' } else { $null }
    $env:SC2_COMPOSE_SMOKE_POSITIONS = if ($RefinePositions -or $MissingPositionBuild) { '1' } else { $null }
    foreach ($round in @(1,2)) {
    [IO.File]::WriteAllText($env:SC2_COMPOSE_SMOKE_REPORT, '', [Text.UTF8Encoding]::new($false))
    $process = Start-Process -FilePath $Executable -PassThru -WindowStyle Hidden
    $ownedStart = $process.StartTime
    # Explicit replay mode performs both a host decode and a Runtime preparation (45 s each).
    $smokeTimeout = if ($RefinePositions) { 1050000 } elseif ($CheckVoices) { 180000 } elseif ($PostmatchReplay) { 120000 } else { 45000 }
    if (-not $process.WaitForExit($smokeTimeout)) {
        $currentProcess = Get-Process -Id $process.Id -ErrorAction SilentlyContinue
        if ($currentProcess -and $currentProcess.StartTime -eq $ownedStart) { Stop-Process -Id $process.Id }
        throw 'Compose smoke timed out before native report; only the owned test instance was stopped.'
    }
    if (-not (Test-Path -LiteralPath $env:SC2_COMPOSE_SMOKE_REPORT)) { throw "Compose exited with $($process.ExitCode) without a native report." }
    $report = Get-Content -LiteralPath $env:SC2_COMPOSE_SMOKE_REPORT -Raw -Encoding UTF8 | ConvertFrom-Json
    if (-not $report.ok) { throw "Compose report failed: $($report.error)" }
    if ($report.opponents.opponents.Count -ne 1 -or $report.matches.items.Count -ne (1 + [int]$CheckBuildImport.IsPresent)) { throw 'Imported fixture counts changed.' }
    if ($report.opponents.opponents[0].nickname -cne $fixture.csv.expectedOpponents[0].nickname) { throw 'Unicode opponent nickname changed during native import or report serialization.' }
    if ($report.settings.settings.language -ne 'ru' -or $report.monitoring.running) { throw 'Isolated smoke settings/runtime mismatch.' }
    if ($CheckVoices) {
        $expectedLanguage = if ($round -eq 1) { 'de' } else { 'ru' }
        if (-not $report.nativeWindow.before.checkVoices -or $report.savedLanguage -ne $expectedLanguage) { throw 'Trilingual voice smoke did not run.' }
    }
    if ($round -eq 2 -and -not $report.persistedNote) { throw 'Native data did not survive application restart.' }
    if (-not $report.settingsTabsChecked -or -not $report.analysisChecked) { throw 'Settings and Analysis navigation was not verified.' }
    if (-not $report.coachKeyChecked) { throw 'Credential controls were not verified.' }
    if ($PostmatchReplay -and -not $report.playback.checked) { throw 'Replay playback was not verified.' }
    if ($MissingPositionBuild -and -not $report.playback.tracking.missingBuild) { throw 'Missing version fallback was not verified.' }
    if ($RefinePositions -and (-not $report.playback.tracking.tracks -or $report.playback.tracking.cached -ne ($round -eq 2))) { throw 'Position calculation or persistent cache failed.' }
    if (-not $report.missingLinkChecked) { throw 'Missing replay feedback was not verified.' }
    if (-not $report.windowModesChecked -or $report.responsiveSizes.Count -lt 6 -or -not $report.nativeWindow.before.resizable) { throw 'Window resizing was not verified.' }
    if ($PostmatchReplay -and (-not $report.postmatch.requested -or $report.postmatch.status -ne 'ready' -or $report.postmatch.counts.players -lt 1 -or $report.postmatch.counts.teams -lt 1)) { throw 'Explicit native replay preparation was not verified.' }
    if ($PostmatchReplay -and $round -eq 2 -and $report.postmatch.initialStatus -ne 'ready') { throw 'Native replay facts did not survive application restart.' }
    if (($RequireMapBackground -or $MinimapOnly) -and $report.postmatch.mapBackground.status -ne 'ready') { throw 'Native map background was not verified.' }
    if ($MinimapOnly -and $report.postmatch.mapBackground.source_kind -ne 'minimap') { throw 'Native fallback did not use the minimap.' }
    }
    if ((Read-Sha256 (Join-Path $testRoot 'opponents.csv')) -ne $beforeOpponent -or (Read-Sha256 (Join-Path $testRoot 'matches.csv')) -ne $beforeMatch) { throw 'Legacy fixture files were modified.' }
    Write-Output "PASS native WebView2 -> Tauri IPC -> SQLite + responsive views + settings tabs + restart; originals preserved; report: $testRoot/report.json"
} finally {
    $env:SC2_ASSISTANT_DATA_DIR = $previousData
    $env:WEBVIEW2_USER_DATA_FOLDER = $previousWebViewData
    $env:SC2_COMPOSE_SMOKE_REPORT = $previousReport
    $env:SC2_COMPOSE_SMOKE_REPLAY = $previousReplay
    $env:SC2_COMPOSE_SMOKE_MINIMAP = $previousMinimap
    $env:SC2_COMPOSE_SMOKE_POSITIONS = $previousPositions
    $env:SC2_COMPOSE_SMOKE_VOICES = $previousVoices
    if ($PostmatchReplay -and (Read-Sha256 $PostmatchReplay) -ne $beforeReplay) { throw 'Explicit smoke replay source changed; preservation was not verified.' }
}
