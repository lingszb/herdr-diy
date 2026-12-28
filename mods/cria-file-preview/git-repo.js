// Finding the git repository around a folder, for the relative path and git's marks.
// Pure, so node --test covers it.
import { powershell, win } from "./platform.js";

// rev-parse reads no index, so it runs none of the programs a repository's settings name
// (filters, fsmonitor, a promisor remote's fetch), which `git status` can.
export const REPO = ["rev-parse", "--absolute-git-dir", "--show-toplevel"];

/** REPO's output as { gitDir, top }, or null for anything but those two lines. */
export function parseRepo(stdout) {
  const lines = stdout.replace(/\r?\n$/, "").split(/\r?\n/);
  return lines.length === 2 && lines.every(Boolean) ? { gitDir: lines[0], top: lines[1] } : null;
}

// On Windows, git opens whatever path a folder's git data names, and Windows answers a
// \\host\share path by connecting and offering the person's credentials. So the nearest
// .git is read first, and git doesn't run when it points at a share: a .git file's
// gitdir, a worktree's commondir, a share as core.worktree, or any include (an included
// file can name a share in turn).
const GUARDED = String.raw`
$folder = $args[0]
function Remote($path) { $path -match '^\s*.?(\\\\|//)' }
function Check($gitDir) {
  $common = Join-Path $gitDir 'commondir'
  if ((Test-Path -LiteralPath $common -PathType Leaf) -and (Remote (Get-Content -LiteralPath $common -Raw))) { throw 'This folder''s git data is on another computer' }
  $config = Join-Path $gitDir 'config'
  if ((Test-Path -LiteralPath $config -PathType Leaf) -and ((Get-Content -LiteralPath $config -Raw) -match '(?im)^\s*\[include|^\s*worktree\s*=\s*.?(\\\\|//)')) { throw 'This folder''s git settings name another computer' }
}
$dir = $folder
while ($dir) {
  $git = Join-Path $dir '.git'
  if (Test-Path -LiteralPath $git -PathType Leaf) {
    $gitDir = ((Get-Content -LiteralPath $git -Raw) -replace '(?s)^gitdir:\s*', '').Trim()
    if (Remote $gitDir) { throw 'This folder''s git data is on another computer' }
    if (-not [IO.Path]::IsPathRooted($gitDir)) { $gitDir = Join-Path $dir $gitDir }
    Check $gitDir
    break
  }
  if (Test-Path -LiteralPath $git -PathType Container) { Check $git; break }
  $dir = [IO.Path]::GetDirectoryName($dir)
}
& git -C $folder ${REPO.join(" ")}
exit $LASTEXITCODE`;

/** The command, as [program, args], that prints REPO's output for `folder` on `system`. */
export function repoCommand(system, folder) {
  return system === "windows" ? powershell(GUARDED, win(folder)) : ["git", ["-C", folder, ...REPO]];
}
