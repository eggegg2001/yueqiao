$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$extensionRoot = Join-Path $projectRoot 'extension'
$distributionRoot = Join-Path $projectRoot 'dist'
& node (Join-Path $PSScriptRoot 'check-release.mjs')
if ($LASTEXITCODE -ne 0) { throw 'Release input validation failed.' }
$manifest = Get-Content -LiteralPath (Join-Path $extensionRoot 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
New-Item -ItemType Directory -Path $distributionRoot -Force | Out-Null
$archive = Join-Path $distributionRoot ("yue-ai-extension-{0}.zip" -f $manifest.version)
Compress-Archive -Path (Join-Path $extensionRoot '*') -DestinationPath $archive -Force
Write-Output $archive
