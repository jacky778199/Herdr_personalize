# Record and restore agent resume commands for herdr-core terminals.
#
#   agent-resume.ps1 set <terminal> <resume command...>
#       Store the resume command as the terminal's `agent.resume` label.
#   agent-resume.ps1 restore [-DryRun]
#       After a core loss, type each labelled resume command into terminals
#       whose program is now a plain shell (keep recovery). Never touches a
#       terminal that is still running an agent.

param(
    [Parameter(Position = 0, Mandatory = $true)][string]$Command,
    [Parameter(Position = 1)][string]$Terminal,
    [Parameter(Position = 2, ValueFromRemainingArguments = $true)][string[]]$Rest,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$shells = @('pwsh.exe', 'powershell.exe', 'cmd.exe', 'bash', 'sh', 'zsh', 'fish', 'nu.exe')

function Get-Terminal([string]$address) {
    return (hc get $address --json | ConvertFrom-Json)
}

switch ($Command) {
    'set' {
        if (-not $Terminal -or -not $Rest) {
            throw 'usage: agent-resume.ps1 set <terminal> <resume command...>'
        }
        $resume = ($Rest -join ' ')
        hc label $Terminal "agent.resume=$resume" | Out-Null
        Write-Output "set $Terminal agent.resume=$resume"
    }
    'restore' {
        $live = (hc ls --json | ConvertFrom-Json).terminals | Where-Object { $_.state -eq 'live' }
        foreach ($t in $live) {
            $info = Get-Terminal $t.address
            $resume = $info.labels.'agent.resume'
            if (-not $resume) { continue }

            $fg = $info.foreground.name
            if (-not $fg) { $fg = [System.IO.Path]::GetFileName($info.foreground.argv[0]) }
            if ($shells -notcontains $fg.ToLower()) {
                Write-Output "skip $($t.address): running '$fg' (not a shell)"
                continue
            }

            if ($DryRun) {
                Write-Output "would send to $($t.address): $resume"
            } else {
                hc send $t.address $resume | Out-Null
                Write-Output "sent to $($t.address): $resume"
            }
        }
    }
    default {
        throw "unknown command '$Command' (use set or restore)"
    }
}
