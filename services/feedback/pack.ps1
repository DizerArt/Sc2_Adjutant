# Build a Linux deployment archive from an explicit list. Never recurse into private/.
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).ProviderPath
$output = Join-Path $root '02_application/release'
New-Item -ItemType Directory -Force -Path $output | Out-Null
$archive = Join-Path $output 'adjutant-feedback.tar.gz'
$files = @(
    '.dockerignore', '.gitignore', 'Caddyfile', 'Dockerfile', 'README.md',
    'compose.yaml', 'compose.https.yaml', 'compose.proxy.yaml', 'nginx.conf.example',
    'compose.shared-caddy.yaml', 'Caddyfile.shared.example', 'Caddyfile.cloudflare.example',
    'package.json', 'package-lock.json', 'screenshot.mjs', 'feedback.test.mjs', 'http.mjs', 'queue.mjs', 'report.mjs', 'server.mjs', 'setup.sh'
)
foreach ($file in $files) {
    $source = Get-Item -Force -LiteralPath (Join-Path $PSScriptRoot $file)
    if ($source.PSIsContainer -or ($source.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Expected a regular file: $file"
    }
    $content = [IO.File]::ReadAllText($source.FullName)
    if ($content.Contains("`r") -or $content -match 'discord(?:app)?\.com/api/webhooks/\d+/[\w.-]{16,}') {
        throw "Unexpected CRLF or embedded secret in $file"
    }
}
tar.exe -czf $archive -C $PSScriptRoot @files
if ($LASTEXITCODE) { throw 'Archive creation failed.' }
$entries = @(tar.exe -tzf $archive)
if ($LASTEXITCODE -or (Compare-Object -ReferenceObject $files -DifferenceObject $entries)) {
    throw 'Unexpected archive contents.'
}
Get-FileHash -LiteralPath $archive -Algorithm SHA256
