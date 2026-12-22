# Windows only. Nothing here uploads a release or changes the git repository.
[CmdletBinding()]
param([ValidateSet("Initialize", "Check", "Release")][string]$Action = "Check")

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).ProviderPath
$configFile = Join-Path $root 'src-tauri\tauri.conf.json'
$configText = [IO.File]::ReadAllText($configFile)
$config = $configText | ConvertFrom-Json
$version = $config.version
$utf8 = [Text.UTF8Encoding]::new($false)
$directory = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'SC2 Adjutant Compose Signing'
$secretFile = Join-Path $directory 'updater-v1.dpapi'
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$cli = (Resolve-Path (Join-Path $root 'node_modules\@tauri-apps\cli\tauri.js')).ProviderPath
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser

# Keep key material out of command lines, log streams, the parent environment and build hooks.
function Invoke-ComposeSigner {
    param([string]$Operation, [string]$Key)
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $node
    $info.WorkingDirectory = $root
    $info.Arguments = '"' + $cli + '" signer ' + $Operation
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    foreach ($name in @('TAURI_SIGNING_PRIVATE_KEY','TAURI_SIGNING_PRIVATE_KEY_PATH','TAURI_SIGNING_PRIVATE_KEY_PASSWORD','NODE_OPTIONS','NODE_DEBUG')) {
        $info.EnvironmentVariables.Remove($name)
    }
    $info.EnvironmentVariables['NO_COLOR'] = '1'
    if ($Key) { $info.EnvironmentVariables['TAURI_SIGNING_PRIVATE_KEY'] = $Key }
    $child = [Diagnostics.Process]::Start($info)
    try {
        $stdout = $child.StandardOutput.ReadToEndAsync()
        $stderr = $child.StandardError.ReadToEndAsync()
        $child.WaitForExit()
        [void]$stderr.GetAwaiter().GetResult()
        if ($child.ExitCode -ne 0) { throw 'Tauri signer failed. Check the local CLI version and signing configuration.' }
        if (!$Key) { return $stdout.GetAwaiter().GetResult() }
    } finally {
        $info.EnvironmentVariables.Remove('TAURI_SIGNING_PRIVATE_KEY')
        $child.Dispose()
    }
}

function Initialize-ComposeKey {
    if ($config.plugins.updater.pubkey -or (Test-Path -LiteralPath $secretFile)) {
        throw 'A signing identity is already configured. Never overwrite an existing signing key.'
    }
    if (!$configText.Contains('"pubkey": ""')) { throw 'Expected an empty updater public key.' }
    $pair = Invoke-ComposeSigner 'generate --ci -p ""'
    $public = $null
    $private = $null
    foreach ($entry in $pair.Split([char]10)) {
        $candidate = $entry.Trim()
        if ($candidate.Length -lt 100 -or $candidate -notmatch '^[A-Za-z0-9+/]+=*$') { continue }
        $bytes = [Convert]::FromBase64String($candidate)
        try {
            $header = $utf8.GetString($bytes, 0, [Math]::Min(40, $bytes.Length))
            if ($header.StartsWith('untrusted comment: minisign public')) { $public = $candidate }
            if ($header.StartsWith('untrusted comment: rsign encrypted')) { $private = $candidate }
        } finally { [Array]::Clear($bytes, 0, $bytes.Length) }
    }
    if (!$private -or !$public) { throw 'Tauri returned an unsupported key format.' }
    $plain = $utf8.GetBytes($private)
    try {
        $blob = [Security.Cryptography.ProtectedData]::Protect($plain, $utf8.GetBytes($public), $scope)
        [void][IO.Directory]::CreateDirectory($directory)
        $stream = [IO.File]::Open($secretFile, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        try { $stream.Write($blob, 0, $blob.Length) } finally { $stream.Dispose() }
        [IO.File]::WriteAllText($configFile, $configText.Replace('"pubkey": ""', '"pubkey": "' + $public + '"'), $utf8)
        Write-Host "Created a Windows user-protected signing key at $secretFile"
    } finally { [Array]::Clear($plain, 0, $plain.Length) }
}

function Write-ComposeSignature {
    param([string]$Path, [string]$ReleaseVersion)
    $protected = [IO.File]::ReadAllBytes($secretFile)
    $plain = [Security.Cryptography.ProtectedData]::Unprotect($protected, $utf8.GetBytes($config.plugins.updater.pubkey), $scope)
    try {
        $command = 'sign -p "" --app-version ' + $ReleaseVersion + ' "' + $Path + '"'
        Invoke-ComposeSigner $command $utf8.GetString($plain)
    } finally { [Array]::Clear($plain, 0, $plain.Length) }
    if (!(Test-Path -LiteralPath ($Path + '.sig') -PathType Leaf)) { throw 'Signature file missing.' }
}

function Test-ComposeSignature {
    param([string]$ReleaseVersion)
    # Exercise the same Tauri verifier used by installed clients. The test only
    # verifies bytes. It neither launches the installer nor queries GitHub.
    $oldConfig = $env:TAURI_CONFIG
    $oldCheck = $env:SC2_VERIFY_LOCAL_RELEASE
    Push-Location $root
    try {
        $env:TAURI_CONFIG = '{"bundle":{"resources":[]}}'
        $env:SC2_VERIFY_LOCAL_RELEASE = $ReleaseVersion
        $result = & $node 'scripts\compose.cjs' test --quiet --features updater-test 'updater::tests::verifies_local_signature_and_rejects_modified_file_and_version' -- --ignored --exact --nocapture
        if ($LASTEXITCODE -ne 0 -or ($result -join " ") -notmatch 'COMPOSE_SIGNATURE_VERIFIED') {
            throw 'The client did not verify the signature. Do not publish these files.'
        }
    } finally {
        $env:TAURI_CONFIG = $oldConfig
        $env:SC2_VERIFY_LOCAL_RELEASE = $oldCheck
        Pop-Location
    }
}

if ($Action -eq 'Initialize') {
    Initialize-ComposeKey
    $config = [IO.File]::ReadAllText($configFile) | ConvertFrom-Json
}
if (!$config.plugins.updater.pubkey -or !$config.plugins.updater.requireSignedVersion -or !(Test-Path -LiteralPath $secretFile)) {
    throw 'Signing requires the original Windows account and the configured public key.'
}
if ($version -notmatch '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$' -or $config.productName -cne 'SC2 Adjutant Compose') {
    throw 'Expected a stable Compose version in tauri.conf.json.'
}
$cargo = [IO.File]::ReadAllText((Join-Path $root 'src-tauri\Cargo.toml'))
if ($cargo -notmatch ('(?m)^version\s*=\s*"' + [Regex]::Escape($version) + '"\s*$')) {
    throw 'Set the same Compose version in Cargo.toml and tauri.conf.json.'
}
$testDir = Join-Path $root '.compose-test-data\signing'
[void][IO.Directory]::CreateDirectory($testDir)
$sample = Join-Path $testDir 'proof.bin'
[IO.File]::WriteAllText($sample, 'SC2 Adjutant Compose signing self-test (inert data)', $utf8)
Write-ComposeSignature $sample '999.0.0'
Test-ComposeSignature
if ($Action -ne 'Release') {
    Write-Host 'Local signing and verification passed. Modified data and version rejected. No installer was built.'
    exit 0
}

# No private signing credentials are passed into npm or cargo.
if ($env:TAURI_CONFIG -or $env:TAURI_SIGNING_PRIVATE_KEY -or $env:TAURI_SIGNING_PRIVATE_KEY_PATH -or $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD) {
    throw 'Use a fresh shell without Tauri config or signing environment overrides.'
}
$release = Join-Path $root "release\sc2adjutant-v$version"
if (Test-Path -LiteralPath $release) { throw 'This local release already exists. Review it before building again.' }
Push-Location $root
try {
    $started = [DateTime]::UtcNow
    # Rust embeds dependency paths in diagnostics. Keep the workstation path out
    # of the published executable, including local Cargo caches inside the repo.
    $previousFlags = $env:CARGO_ENCODED_RUSTFLAGS
    $previousCl = $env:_CL_
    try {
        $repository = Split-Path -Parent $root
        $flags = if ($previousFlags) { $previousFlags } elseif ($env:RUSTFLAGS) { ($env:RUSTFLAGS -split '\s+') -join [char]31 } else { '' }
        # Native C dependencies also use __FILE__ in their diagnostics.
        $env:_CL_ = ($previousCl + ' /experimental:deterministic "/pathmap:' + $repository + '=."').Trim()
        $remap = "--remap-path-prefix=$repository=."
        $env:CARGO_ENCODED_RUSTFLAGS = if ($flags) { $flags + [char]31 + $remap } else { $remap }
        & $node 'scripts\compose.cjs' build --bundles nsis
        if ($LASTEXITCODE -ne 0) { throw 'Tauri build failed.' }
    } finally {
        $env:_CL_ = $previousCl
        $env:CARGO_ENCODED_RUSTFLAGS = $previousFlags
    }
    $built = Join-Path $root "src-tauri\target\release\bundle\nsis\SC2 Adjutant Compose_$($version)_x64-setup.exe"
    if (!(Test-Path -LiteralPath $built -PathType Leaf)) { throw 'Expected the Windows x64 NSIS installer.' }
    if ([IO.File]::GetLastWriteTimeUtc($built) -lt $started.AddSeconds(-2) -or [IO.File]::ReadAllText($configFile) -cne $configText) {
        throw 'Stale installer or changed configuration. No package was signed.'
    }
    [void][IO.Directory]::CreateDirectory($release)
    $name = "SC2-Adjutant-Compose-$version-x64-setup.exe"
    $installer = Join-Path $release $name
    [IO.File]::Copy($built, $installer, $false)
    Write-ComposeSignature $installer $version
    Test-ComposeSignature $version
    $hash = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText((Join-Path $release 'SHA256SUMS.txt'), "$hash  $name" + [Environment]::NewLine, $utf8)
    Write-Host "Local release assets for sc2adjutant-v$version are in $release. Nothing was published."
} finally { Pop-Location }
