#requires -Version 7.0
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
$appHome = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $env:USERPROFILE '.config/herdr-app' }
$name = 'files-icons-markdown'
$target = Join-Path $appHome "mods/$name"
$layoutName = 'Herdr-DIY'
$layoutPath = Join-Path $appHome "layouts/$layoutName.json"
if ((Test-Path -LiteralPath $target) -or (Test-Path -LiteralPath $layoutPath)) {
    throw "Target already exists; refusing to overwrite: $target or $layoutPath"
}
& herdr-app check (Join-Path $repo "mods/$name") 2>&1 | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'Mod check failed' }
$status = & herdr-app status | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$status.layout) { throw 'Cannot read active Herdr layout' }
Copy-Item -LiteralPath (Join-Path $repo "mods/$name") -Destination $target -Recurse
& herdr-app check $target 2>&1 | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'Installed mod check failed' }
& herdr-app do layout.clone (@{ name = $status.layout; as = $layoutName } | ConvertTo-Json -Compress) 2>&1 | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'Layout clone failed' }
$layout = Get-Content -LiteralPath $layoutPath -Raw | ConvertFrom-Json -AsHashtable
$layout.title = 'Herdr DIY'
$script:replaced = 0
function Set-FilesMod($value) {
    if ($value -is [System.Collections.IDictionary]) {
        if ($value.id -eq 'files' -and $value.content.mod -eq 'files') {
            $value.content.mod = $name
            $script:replaced++
        }
        foreach ($child in @($value.Values)) { Set-FilesMod $child }
    } elseif ($value -is [array]) {
        foreach ($child in $value) { Set-FilesMod $child }
    }
}
Set-FilesMod $layout
if ($script:replaced -ne 1) { throw "Expected one built-in Files block; found $script:replaced. Original layout remains available: $($status.layout)" }
$layout | ConvertTo-Json -Depth 100 | Set-Content -LiteralPath $layoutPath -Encoding utf8
Write-Host "Installed $name in layout $layoutName. Return with: herdr-app do layout.switch --name $($status.layout)"
