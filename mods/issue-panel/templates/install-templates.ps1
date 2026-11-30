# Generates hc templates for the Issue Panel AI team into ~/.config/herdr-core/templates
# Names: <template>-<agent>   e.g. lead-cursor, investigator-pi, implementer-agy
# Re-run any time to refresh (overwrites). Usage: powershell -File install-templates.ps1
param()

# herdr-core reads %APPDATA%\herdr-core\templates on Windows (~/.config/herdr-core/templates elsewhere)
$dest = if ($env:APPDATA) { Join-Path $env:APPDATA "herdr-core\templates" } else { Join-Path $env:USERPROFILE ".config/herdr-core/templates" }
New-Item -ItemType Directory -Force -Path $dest | Out-Null

$agents = @(
  @{ id = "agy";    command = "agy";   label = "AGY" },
  @{ id = "cursor"; command = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:/Users/honjayt/AppData/Local/cursor-agent/agent.ps1"; label = "Cursor" },
  @{ id = "pi";     command = "pi";    label = "PI" }
)

# Single source: roles/<tpl>.md (role prompt + common rules). This script only wraps them in
# herdr-core template frontmatter; edit the role files, not this script.
$rolesDir = Join-Path $PSScriptRoot "roles"
$roles = @(
  @{ tpl = "lead";        desc = "Team Lead：拆解任務、維護看板、把關各階段交接與審核點、最終 Code Review" },
  @{ tpl = "investigator"; desc = "Investigator（inv）：偵察與根因分析，唯讀，產出 01_analysis.md" },
  @{ tpl = "implementer"; desc = "Implementer（dev）：依已審核計畫實作，最小改動，自測後回報" },
  @{ tpl = "qa";          desc = "QA：依計畫驗證實作，產出 03_test_report.md，不修改程式碼" },
  @{ tpl = "reporter";    desc = "Reporter（rel）：彙整交付總結 04_final_report.md 與 commit/MR 說明草稿" }
)

$count = 0
foreach ($r in $roles) {
  $roleFile = Join-Path $rolesDir "$($r.tpl).md"
  if (-not (Test-Path -LiteralPath $roleFile)) { Write-Warning "missing $roleFile, skipped"; continue }
  $body = ([IO.File]::ReadAllText($roleFile, [Text.Encoding]::UTF8) -replace "`r`n", "`n").TrimEnd()
  foreach ($agent in $agents) {
    $name = "$($r.tpl)-$($agent.id)"
    $content = "---`nname: $name`ndescription: $($r.desc)（$($agent.label)）`ncommand: $($agent.command)`n---`n`n$body`n"
    [IO.File]::WriteAllText((Join-Path $dest "$name.md"), $content, (New-Object Text.UTF8Encoding $false))
    $count++
  }
}
Write-Host "Wrote $count templates to $dest"