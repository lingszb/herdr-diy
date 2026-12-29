param()

$ErrorActionPreference = 'Stop'
$appHome = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $HOME '.config/herdr-app' }
$source = Split-Path $PSScriptRoot
$layoutPath = Join-Path $appHome 'layouts/Herdr-DIY.json'
$layout = Get-Content -LiteralPath $layoutPath -Raw | ConvertFrom-Json -AsHashtable -Depth 100
if ($layout.toast -and $layout.toast -notin @('toast', 'better-sidebar')) {
    throw 'A custom notification renderer is already configured.'
}
$layout.toast = 'better-sidebar'
$work = $layout.children | Where-Object id -eq 'work'
$body = $work.children | Where-Object id -eq 'work-body'
$terminal = $body.children | Where-Object id -eq 'main'
$pane = $terminal.content.pane
if (!$pane.header -or ($pane.header.content.mod -notin @('pane', 'sheet-pane') -and !($pane.header.content.mod -eq 'better-sidebar' -and $pane.header.content.props.view -eq 'pane'))) {
    throw 'The Herdr-DIY terminal header has a different composition.'
}
if (!(Test-Path -LiteralPath (Join-Path $appHome 'mods/sheet-pane/main.js'))) {
    throw 'This update requires the built-in sheet-pane mod.'
}

$pane.header.content = [ordered]@{ mod = 'better-sidebar'; props = [ordered]@{ view = 'pane' } }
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
$tabs.content = [ordered]@{ mod = 'better-sidebar'; props = [ordered]@{ view = 'tabs' } }
$tabs.size.px = 46
if (!($body.children | Where-Object id -eq 'sheet-left-margin')) {
    $margin = [ordered]@{
        id = 'sheet-left-margin'; type = 'row'; size = [ordered]@{ px = 8 }
        hidden = $true; children = @()
    }
    $body.children = @($margin) + @($body.children)
}

$panel = $body.children | Where-Object id -eq 'panel'
$stack = $panel.children | Where-Object id -eq 'panel-body'
if ($stack.type -ne 'stack') { throw 'Missing right panel stack.' }
foreach ($id in 'needs', 'messages', 'usage') {
    $view = $stack.children | Where-Object id -eq $id
    if (!$view) {
        $stack.children += [ordered]@{
            id = $id; type = 'block'
            content = [ordered]@{ mod = 'better-sidebar'; props = [ordered]@{ view = $id } }
        }
    } elseif ($view.content.mod -ne 'better-sidebar' -or $view.content.props.view -ne $id) {
        throw "The $id panel ID is already in use."
    }
}

$existing = @(
    'mods/better-sidebar/main.js'
    'mods/better-sidebar/views/ui.js'
    'mods/git-panel/menu.js'
    'mods/better-sidebar/git/checkouts.js'
    'mods/better-sidebar/views/footer.js'
    'mods/better-sidebar/views/lists.js'
    'mods/better-sidebar/mod.schema.json'
    'mods/better-changes/git/model.js'
    'mods/better-changes/main.js'
    'mods/better-changes/syntax.js'
    'mods/git-panel/config.js'
    'mods/git-panel/log.js'
    'mods/git-panel/main.js'
    'mods/git-panel/prs.js'
    'mods/git-panel/prwrites.js'
    'mods/git-panel/refs.js'
    'mods/git-panel/render.js'
    'mods/better-sidebar/views/spaces.js'
    'mods/better-sidebar/views/agents.js'
    'mods/files-icons-markdown/main.js'
    'mods/better-changes/git/repository.js'
    'mods/better-changes/git/reads.js'
    'mods/better-changes/views/sidebar.js'
)
$helpers = @(
    'mods/better-sidebar/views/toast.js'
    'mods/better-sidebar/views/agent-icons.js'
    'mods/better-sidebar/views/find-node.js'
    'mods/better-sidebar/views/messages.js'
    'mods/better-sidebar/transport.js'
    'mods/better-sidebar/agent_history.py'
    'mods/better-sidebar/views/prompts.js'
    'mods/better-sidebar/views/needs.js'
    'mods/better-sidebar/views/pane.js'
    'mods/better-sidebar/views/peek.js'
    'mods/better-sidebar/views/sidebar.js'
    'mods/better-sidebar/views/tabs.js'
    'mods/better-sidebar/views/a2a.js'
    'mods/better-sidebar/views/file-preview.js'
    'mods/better-sidebar/views/usage.js'
    'mods/better-sidebar/usage_stats.py'
    'mods/better-sidebar/usage_recap.py'
    'mods/better-sidebar/views/usage-charts.js'
    'mods/better-sidebar/defaults.js'
    'mods/better-sidebar/icons/arrow-down-a-z.svg'
    'mods/better-sidebar/icons/grip-vertical.svg'
    'mods/better-sidebar/icons/messages.svg'
    'mods/better-sidebar/icons/user.svg'
    'mods/better-sidebar/icons/usage.svg'
    'mods/better-sidebar/icons/agents/claude.svg'
    'mods/better-sidebar/icons/agents/codex.svg'
    'mods/better-sidebar/icons/agents/gemini.svg'
    'mods/better-sidebar/icons/agents/openclaw.svg'
    'mods/better-sidebar/icons/agents/kimi.svg'
    'mods/better-sidebar/icons/agents/mcode.svg'
    'mods/better-sidebar/icons/agents/copilot.svg'
    'mods/better-sidebar/icons/agents/dsh.svg'
    'mods/better-sidebar/icons/agents/qoder.svg'
    'mods/better-sidebar/icons/agents/agy.svg'
    'mods/better-sidebar/icons/agents/grokbuild.svg'
    'mods/better-sidebar/icons/agents/opencode.svg'
    'mods/better-sidebar/icons/agents/hermes.png'
    'mods/better-sidebar/icons/agents/pi.svg'
    'mods/better-sidebar/icons/agents/omp.svg'
    'mods/better-sidebar/icons/agents/workbuddy.svg'
    'mods/better-sidebar/icons/agents/codebuddy.svg'
    'mods/better-sidebar/icons/agents/zcode.png'
    'mods/files-icons-markdown/repo-status.js'
    'mods/better-changes/repo-status.js'
    'mods/git-panel/issues.js'
    'mods/git-panel/issuewrites.js'
    'mods/git-panel/issuecollab.js'
    'mods/git-panel/issue.svg'
    'mods/git-panel/icons/agents/agy.svg'
    'mods/git-panel/icons/agents/claude.svg'
    'mods/git-panel/icons/agents/codex.svg'
    'mods/git-panel/icons/agents/gemini.svg'
    'mods/git-panel/icons/agents/openclaw.svg'
)
# The Files mod imports its viewers locally. Back up and sync the whole runtime, including nested assets.
$previewRoot = Join-Path $source 'mods/files-icons-markdown/preview'
$helpers += @(Get-ChildItem -LiteralPath $previewRoot -Recurse -File -ErrorAction Stop |
    Where-Object { $_.Extension -in '.js', '.svg' -or $_.Name -in 'NOTICE', 'LICENSE', 'beautiful-mermaid.LICENSES.txt' } |
    ForEach-Object { [IO.Path]::GetRelativePath($source, $_.FullName) })
# Update only the upstream metadata fields. Keep installed settings and overlay sizes.
$metadata = @{}
foreach ($name in 'better-sidebar', 'better-changes', 'git-panel') {
    $file = "mods/$name/mod.json"
    $installed = Get-Content -LiteralPath (Join-Path $appHome $file) -Raw | ConvertFrom-Json -AsHashtable
    $current = Get-Content -LiteralPath (Join-Path $source $file) -Raw | ConvertFrom-Json -AsHashtable
    if ($current.version) { $installed.version = $current.version }
    if ($name -eq 'better-sidebar') {
        $installed.settings ??= @{}
        $installed.settings.agent_name ??= $current.settings.agent_name
    }
    if ($name -eq 'git-panel') { $installed.palette ??= $current.palette }
    $metadata[$file] = $installed
}
foreach ($file in $existing) {
    if (!(Test-Path -LiteralPath (Join-Path $appHome $file))) {
        throw "The existing Herdr-DIY installation is missing $file."
    }
}
$backup = Join-Path $appHome ('backups/herdr-019-' + (Get-Date -Format 'yyyyMMdd-HHmmss-fff'))
foreach ($file in @('layouts/Herdr-DIY.json') + $existing + $helpers + @($metadata.Keys)) {
    $target = Join-Path $appHome $file
    if (Test-Path -LiteralPath $target) {
        $saved = Join-Path $backup $file
        New-Item -ItemType Directory -Path (Split-Path $saved) -Force | Out-Null
        Copy-Item -LiteralPath $target -Destination $saved
    }
}
try {
    foreach ($file in $helpers + $existing) {
        $target = Join-Path $appHome $file
        $folder = Split-Path $target
        if (!(Test-Path -LiteralPath $folder)) {
            New-Item -ItemType Directory -Path $folder -Force | Out-Null
        }
        Copy-Item -LiteralPath (Join-Path $source $file) -Destination $target
    }
    foreach ($file in $metadata.Keys) {
        $metadata[$file] | ConvertTo-Json -Depth 100 | Set-Content -LiteralPath (Join-Path $appHome $file) -Encoding utf8
    }
    $layout | ConvertTo-Json -Depth 100 | Set-Content -LiteralPath $layoutPath -Encoding utf8
} catch {
    foreach ($file in @('layouts/Herdr-DIY.json') + $existing + $helpers + @($metadata.Keys)) {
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
