# Start a Cursor agent in a brand-new chat and record how to resume it.
#
#   agent-start.ps1 [agent args...]
#
# The chat ID is created up front (`agent create-chat`), written to this
# terminal's `agent.resume` label, then the agent starts on that chat. The
# label is what agent-resume.ps1 restore uses after a core loss.
# Outside herdr-core (no HC_TERMINAL_ID) it just starts the agent.

param([Parameter(ValueFromRemainingArguments = $true)][string[]]$AgentArgs)

$ErrorActionPreference = 'Stop'

# --api-key is needed by create-chat too, so pass it through when present.
$authArgs = @()
for ($i = 0; $i -lt $AgentArgs.Count; $i++) {
    if ($AgentArgs[$i] -eq '--api-key' -and ($i + 1) -lt $AgentArgs.Count) {
        $authArgs = @('--api-key', $AgentArgs[$i + 1])
        break
    }
}

if (-not $env:HC_TERMINAL_ID) {
    Write-Warning 'HC_TERMINAL_ID is not set; starting without recording the chat.'
    & agent @AgentArgs
    exit $LASTEXITCODE
}

$chatId = (& agent @authArgs create-chat | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or -not $chatId) {
    throw "agent create-chat failed (exit $LASTEXITCODE): '$chatId'"
}

hc label $env:HC_TERMINAL_ID "agent.resume=agent --resume $chatId" | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "could not write agent.resume label on $($env:HC_TERMINAL_ID)"
}

& agent --resume $chatId @AgentArgs
exit $LASTEXITCODE
