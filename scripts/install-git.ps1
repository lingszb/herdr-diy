#requires -Version 7.0
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
$appRoot = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $env:USERPROFILE '.config/herdr-app' }
$layoutPath = Join-Path $appRoot 'layouts/Herdr-DIY.json'
$layout = Get-Content -LiteralPath $layoutPath -Raw | ConvertFrom-Json -AsHashtable
function Find-Node($node, $id) {
    if ($node.id -eq $id) { return $node }
    foreach ($child in $node.children) {
        $result = Find-Node $child $id
        if ($null -ne $result) { return $result }
    }
    return $null
}
$changes = Find-Node $layout 'changes'
if ($changes.content.mod -ne 'changes') { throw 'Expected the original Changes block; refusing to overwrite an existing customization' }
foreach ($name in @('better-changes', 'git-panel', 'git-tools')) {
    if (Test-Path -LiteralPath (Join-Path $appRoot "mods/$name")) { throw "Mod already exists: $name" }
    & herdr-app check (Join-Path $repo "mods/$name") 2>&1 | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Source check failed: $name" }
}
if (!(Test-Path -LiteralPath (Join-Path $appRoot 'mods/files-icons-markdown/icons'))) { throw 'Install the shared Files icon resources first' }
$backup = Join-Path $appRoot ('backups/enhanced-git-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory -Path $backup | Out-Null
Copy-Item -LiteralPath $layoutPath -Destination $backup
foreach ($name in @('better-changes', 'git-panel', 'git-tools')) {
    Copy-Item -LiteralPath (Join-Path $repo "mods/$name") -Destination (Join-Path $appRoot "mods/$name") -Recurse
    & herdr-app check (Join-Path $appRoot "mods/$name") 2>&1 | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Installed check failed: $name" }
}
Copy-Item -LiteralPath (Join-Path $repo 'mods/files-icons-markdown/icons.json') -Destination (Join-Path $appRoot 'mods/files-icons-markdown/icons.json')
$null = $changes.Remove('content')
$changes.type = 'column'
$changes.resizable = $false
$changes.children = @(
    @{ id = 'git-tools'; type = 'block'; size = @{ px = 34 }; content = @{ mod = 'git-tools' } },
    @{ id = 'git-changes'; type = 'block'; content = @{ mod = 'better-changes' } }
)
$layout | ConvertTo-Json -Depth 100 | Set-Content -LiteralPath $layoutPath -Encoding utf8
Write-Host "Installed enhanced Git in Herdr-DIY. Layout backup: $backup"
