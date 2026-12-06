param()

$ErrorActionPreference = 'Stop'
$appHome = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $HOME '.config/herdr-app' }
$source = Split-Path $PSScriptRoot
$layoutPath = Join-Path $appHome 'layouts/Herdr-DIY.json'
$layout = Get-Content -LiteralPath $layoutPath -Raw | ConvertFrom-Json -AsHashtable -Depth 100
$work = $layout.children | Where-Object id -eq 'work'
$body = $work.children | Where-Object id -eq 'work-body'
$terminal = $body.children | Where-Object id -eq 'main'
$pane = $terminal.content.pane
if (!$pane.header -or $pane.header.content.mod -notin @('pane', 'sheet-pane')) {
    throw 'The Herdr-DIY terminal header has a different composition.'
}
if (!(Test-Path -LiteralPath (Join-Path $appHome 'mods/sheet-pane/main.js'))) {
    throw 'This update requires the built-in sheet-pane mod.'
}

$pane.header.content.mod = 'sheet-pane'
$pane.header.program_background = $true
$pane.header.height = 32
$pane.gap = 1
$pane.radius = 6
$pane.focus_lone = $false
$pane.veil = 0.15

$work.children = @($work.children | Where-Object {
    $_.id -ne 'status' -or $_.content.mod -ne 'workspace-status'
})
$officialPath = Join-Path $appHome 'layouts/main.json'
$official = Get-Content -LiteralPath $officialPath -Raw | ConvertFrom-Json -AsHashtable -Depth 100
$officialOptions = $official.options
foreach ($key in @('pane_gaps', 'sidebar_button', 'space_marks', 'helpers')) {
    if (!$officialOptions[$key]) { throw "The built-in layout does not declare $key." }
}
if (!$layout.options) { $layout.options = [ordered]@{} }
foreach ($key in $officialOptions.Keys) {
    $layout.options[$key] = $officialOptions[$key]
}

# The official sheet's equivalent container in this layout is work-body.
foreach ($patch in $layout.options.pane_gaps.set.Values) {
    $patch['work-body'] = $patch['sheet']
    $patch.Remove('sheet')
}

# The official header and tab row share the hide/rail behavior and restore button.
$sidebar = $layout.children | Where-Object id -eq 'sidebar'
$brand = $sidebar.children | Where-Object id -eq 'brand'
$tabs = $work.children | Where-Object id -eq 'tabs'
if (!$brand -or !$tabs) { throw 'The Herdr-DIY sidebar header or tab row is missing.' }
foreach ($mod in @('sheet-side', 'sheet-tabs')) {
    if (!(Test-Path -LiteralPath (Join-Path $appHome "mods/$mod/main.js"))) {
        throw "This update requires the built-in $mod mod."
    }
}
$brand.content = [ordered]@{ mod = 'sheet-side'; props = [ordered]@{ part = 'top' } }
$tabs.content.mod = 'sheet-tabs'
$tabs.size.px = 46
if (!($body.children | Where-Object id -eq 'sheet-left-margin')) {
    $margin = [ordered]@{
        id = 'sheet-left-margin'; type = 'row'; size = [ordered]@{ px = 8 }
        hidden = $true; children = @()
    }
    $body.children = @($margin) + @($body.children)
}

$existing = @(
    'mods/better-sidebar/views/spaces.js'
    'mods/better-sidebar/views/agents.js'
    'mods/files-icons-markdown/main.js'
    'mods/better-changes/git/repository.js'
    'mods/better-changes/git/reads.js'
    'mods/better-changes/views/sidebar.js'
)
$helpers = @('mods/files-icons-markdown/repo-status.js', 'mods/better-changes/repo-status.js')
foreach ($file in $existing) {
    if (!(Test-Path -LiteralPath (Join-Path $appHome $file))) {
        throw "The existing Herdr-DIY installation is missing $file."
    }
}
$backup = Join-Path $appHome ('backups/herdr-019-' + (Get-Date -Format 'yyyyMMdd-HHmmss-fff'))
foreach ($file in @('layouts/Herdr-DIY.json') + $existing + $helpers) {
    $target = Join-Path $appHome $file
    if (Test-Path -LiteralPath $target) {
        $saved = Join-Path $backup $file
        New-Item -ItemType Directory -Path (Split-Path $saved) -Force | Out-Null
        Copy-Item -LiteralPath $target -Destination $saved
    }
}
try {
    foreach ($file in $helpers + $existing) {
        Copy-Item -LiteralPath (Join-Path $source $file) -Destination (Join-Path $appHome $file)
    }
    $layout | ConvertTo-Json -Depth 100 | Set-Content -LiteralPath $layoutPath -Encoding utf8
} catch {
    foreach ($file in @('layouts/Herdr-DIY.json') + $existing + $helpers) {
        $saved = Join-Path $backup $file
        $target = Join-Path $appHome $file
        if (Test-Path -LiteralPath $saved) {
            Copy-Item -LiteralPath $saved -Destination $target
        } elseif (Test-Path -LiteralPath $target) {
            Remove-Item -LiteralPath $target
        }
    }
    throw
}
Write-Output "Updated Herdr-DIY. Backup: $backup"
