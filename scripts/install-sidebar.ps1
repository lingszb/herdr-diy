#requires -Version 7.0
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
$appHome = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $env:USERPROFILE '.config/herdr-app' }
$name = 'better-sidebar'
$layoutName = 'Herdr-DIY'
$target = Join-Path $appHome "mods/$name"
$layoutPath = Join-Path $appHome "layouts/$layoutName.json"
$status = & herdr-app status | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$status.layout) { throw 'Cannot read current Herdr layout' }
if ((Test-Path -LiteralPath $target) -or ((Test-Path -LiteralPath $layoutPath) -and $status.layout -ne $layoutName)) {
    throw "Refusing to overwrite existing mod or unrelated layout: $target; $layoutPath"
}
$original = Get-Content -LiteralPath (Join-Path $appHome "layouts/$($status.layout).json") -Raw | ConvertFrom-Json -AsHashtable
function Find-Node($node, $id) {
    if ($node.id -eq $id) { return $node }
    foreach ($child in $node.children) {
        $found = Find-Node $child $id
        if ($null -ne $found) { return $found }
    }
    return $null
}
$spaces = Find-Node $original 'spaces'
$agents = Find-Node $original 'agents'
$footer = Find-Node $original 'sidebar-footer'
if ($spaces.content.mod -ne 'spaces' -or $agents.content.mod -ne 'agents' -or $footer.content.mod -ne 'workspace-chrome') {
    throw 'Expected the existing Spaces, Agents and workspace footer; layout requires manual review'
}
& herdr-app check (Join-Path $repo "mods/$name") 2>&1 | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'Source mod check failed' }
Copy-Item -LiteralPath (Join-Path $repo "mods/$name") -Destination $target -Recurse
& herdr-app check $target 2>&1 | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'Installed mod check failed' }
if ($status.layout -eq $layoutName) {
    $backup = Join-Path $appHome ('backups/layouts-before-sidebar-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    New-Item -ItemType Directory -Path $backup | Out-Null
    Copy-Item -LiteralPath $layoutPath -Destination $backup
} else {
    & herdr-app do layout.clone (@{ name = $status.layout; as = $layoutName } | ConvertTo-Json -Compress) 2>&1 | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'Layout clone failed' }
}
$layout = Get-Content -LiteralPath $layoutPath -Raw | ConvertFrom-Json -AsHashtable
$layout.title = 'Herdr DIY'
(Find-Node $layout 'spaces').content = @{ mod = $name }
(Find-Node $layout 'agents').content = @{ mod = $name; props = @{ view = 'agents' } }
(Find-Node $layout 'sidebar-footer').content = @{ mod = $name; props = @{ view = 'footer' } }
(Find-Node $layout 'sidebar-footer').size = @{ px = 37 }
$layout | ConvertTo-Json -Depth 100 | Set-Content -LiteralPath $layoutPath -Encoding utf8
Write-Host "Installed Better Sidebar in $layoutName. Return with: herdr-app do layout.switch --name $($status.layout)"
