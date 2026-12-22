param(
    [switch]$NoBuild,
    [switch]$PrepareOnly,
    [switch]$Dev,
    [string]$Profile,
    [string]$Executable
)
$ErrorActionPreference = 'Stop'
$applicationRoot = Split-Path -Parent $PSScriptRoot
$utf8 = [Text.UTF8Encoding]::new($false)
function Write-ReviewJson([string]$Path, $Value) {
    [IO.File]::WriteAllText($Path, ($Value | ConvertTo-Json -Depth 30), $utf8)
}
function Assert-ReviewProfile([string]$Path) {
    if ($Path -notmatch '^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)') { throw 'Review profile must be an explicit absolute path.' }
    $resolved = (Resolve-Path -LiteralPath $Path).ProviderPath
    $markerPath = Join-Path $resolved '.compose-visual-review.json'
    if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf)) { throw 'Existing review profile requires its own visual review marker.' }
    if ((Get-Item -LiteralPath $markerPath).Length -gt 4096) { throw 'Review marker exceeds its limit.' }
    $marker = Get-Content -LiteralPath $markerPath -Encoding UTF8 -Raw | ConvertFrom-Json
    $identity = [guid]::Empty
    if ($marker.schemaVersion -ne 1 -or $marker.kind -ne 'sc2-compose-visual-review' -or -not [guid]::TryParse([string]$marker.instanceId, [ref]$identity)) { throw 'Invalid review profile marker.' }
    $markedRoot = (Resolve-Path -LiteralPath ([string]$marker.profile)).ProviderPath
    if ($markedRoot.TrimEnd('\') -ine $resolved.TrimEnd('\')) { throw 'Review marker belongs to another profile.' }
    return $resolved
}
Push-Location $applicationRoot
try {
    if ($Dev -and ($NoBuild -or $Executable -or $Profile)) {
        throw 'Dev review starts from source with a new test profile.'
    }
    if (-not $Dev -and -not $NoBuild) {
        if ($Executable) { throw 'A custom executable requires -NoBuild; the default build stages current source.' }
        & node.exe (Join-Path $PSScriptRoot 'compose.cjs') build --no-bundle
        if ($LASTEXITCODE -ne 0) { throw 'Current-source Compose build failed.' }
        & npm.cmd run stage:compose
        if ($LASTEXITCODE -ne 0) { throw 'Compose staging failed.' }
    }
    if (-not $Dev) {
        if (-not $Executable) { $Executable = Join-Path $applicationRoot 'release/compose-preview/SC2 Adjutant Compose.exe' }
        $Executable = (Resolve-Path -LiteralPath $Executable).ProviderPath
    }
    $newProfile = -not $Profile
    if ($Profile) {
        $Profile = Assert-ReviewProfile $Profile
    } else {
        $instanceId = [guid]::NewGuid().ToString()
        $Profile = Join-Path $applicationRoot ('.compose-test-data/visual-review-' + $instanceId)
        New-Item -ItemType Directory -Path $Profile | Out-Null
        $Profile = (Resolve-Path -LiteralPath $Profile).ProviderPath
        Write-ReviewJson (Join-Path $Profile '.compose-visual-review.json') @{
            schemaVersion = 1; kind = 'sc2-compose-visual-review'; instanceId = $instanceId; profile = $Profile
        }
        $fixture = Get-Content -LiteralPath (Join-Path $applicationRoot 'src-tauri/tests/fixtures/storage-parity.json') -Encoding UTF8 -Raw | ConvertFrom-Json
        [IO.File]::WriteAllText((Join-Path $Profile 'opponents.csv'), $fixture.csv.opponents, $utf8)
        Write-ReviewJson (Join-Path $Profile 'settings.json') @{
            language = 'ru'; externalSourcesEnabled = $false; overlayEnabled = $false
            voice = @{ enabled = $false }; replayWatchEnabled = $false
        }
    }
    $Profile = Assert-ReviewProfile $Profile
    $replays = Join-Path $Profile 'fixtures/replays'
    foreach ($fixtureDirectory in @((Join-Path $Profile 'fixtures'), $replays)) {
        if ((Test-Path -LiteralPath $fixtureDirectory) -and ((Get-Item -LiteralPath $fixtureDirectory).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Review fixture directories cannot be filesystem links.'
        }
    }
    New-Item -ItemType Directory -Path $replays -Force | Out-Null
    $resolvedReplays = (Resolve-Path -LiteralPath $replays).ProviderPath
    if ($newProfile) {
        # The file exercises Explorer selection even though the replay parser rejects its synthetic content.
        $sample = Join-Path $resolvedReplays 'Compose, test selection (01).SC2Replay'
        [IO.File]::WriteAllText($sample, 'Synthetic file for testing Explorer selection only.', $utf8)
        $matches = $fixture.csv.matches.Replace($fixture.csv.expectedMatches[0].replayPath, '"' + $sample + '"')
        [IO.File]::WriteAllText((Join-Path $Profile 'matches.csv'), $matches, $utf8)
        Write-Output "Explorer selection fixture (not playable): $sample"
    }
    $settingsPath = Join-Path $Profile 'settings.json'
    $reviewSettings = Get-Content -LiteralPath $settingsPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $reviewSettings | Add-Member -MemberType NoteProperty -Name replayDirectory -Value $resolvedReplays -Force
    Write-ReviewJson $settingsPath $reviewSettings
    Write-Output "Visual review profile: $Profile"
    Write-Output 'Review resizing, window modes, replay links, settings tabs and the Analysis placeholder.'
    Write-Output 'Monitoring is offline. Close hides the main window; reopen from tray. Use tray Exit to finish this review instance.'
    Write-Output "Replay reads are restricted to the owned fixture folder: $resolvedReplays"
    if ($PrepareOnly) { Write-Output 'Prepared only; no native application was launched.'; return }
    $processRecord = Join-Path $Profile 'review-process.json'
    if (Test-Path -LiteralPath $processRecord -PathType Leaf) {
        $record = Get-Content -LiteralPath $processRecord -Encoding UTF8 -Raw | ConvertFrom-Json
        if ($record.kind -eq 'sc2-compose-visual-review-process') {
            $existingProcess = Get-Process -Id ([int]$record.pid) -ErrorAction SilentlyContinue
            if ($existingProcess -and $existingProcess.StartTime.ToUniversalTime().Ticks -eq ([DateTimeOffset]::Parse([string]$record.startedAtUtc)).UtcDateTime.Ticks) {
                throw 'This review profile is already open. Exit its owned instance from the tray before reopening.'
            }
        }
    }
    $names = @('SC2_ASSISTANT_DATA_DIR', 'SC2_COMPOSE_VISUAL_REVIEW', 'SC2_COMPOSE_SMOKE_REPORT', 'WEBVIEW2_USER_DATA_FOLDER')
    $previous = @{}
    foreach ($name in $names) { $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
    try {
        $env:SC2_ASSISTANT_DATA_DIR = $Profile
        $env:SC2_COMPOSE_VISUAL_REVIEW = '1'
        $env:SC2_COMPOSE_SMOKE_REPORT = $null
        if ($Dev) {
            $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $applicationRoot '.compose-test-data/dev-review-webview2'
            & npm.cmd run dev:compose
            if ($LASTEXITCODE -ne 0) { throw 'Compose dev review failed.' }
            return
        }
        # This launcher is explicitly interactive: the user needs the window for visual QA.
        $reviewProcess = Start-Process -FilePath $Executable -PassThru -WindowStyle Normal
        Write-ReviewJson $processRecord @{
            schemaVersion = 1; kind = 'sc2-compose-visual-review-process'; profile = $Profile
            executable = $Executable; pid = $reviewProcess.Id; startedAtUtc = $reviewProcess.StartTime.ToUniversalTime().ToString('o')
            executableSha256 = (Get-FileHash -LiteralPath $Executable -Algorithm SHA256).Hash
            executableModifiedAtUtc = (Get-Item -LiteralPath $Executable).LastWriteTimeUtc.ToString('o')
        }
        Write-Output "Launched owned review process $($reviewProcess.Id). Ownership record: $Profile\review-process.json"
    } finally {
        foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process') }
    }
} finally { Pop-Location }
