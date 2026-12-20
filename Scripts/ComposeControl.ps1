[CmdletBinding()]
param(
    [ValidateSet("Dev", "Demo", "Prod", "VpsGateway")]
    [string]$Stack = "Dev",
    [string]$Distribution = "",
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$ComposeArgs = @("ps")
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$composeFiles = @{
    Dev        = "Core/DockerComposeDev.yml"
    Demo       = "Core/DockerComposeDemo.yml"
    Prod       = "Core/DockerComposeProd.yml"
    VpsGateway = "VpsGateway/DockerComposeVpsGateway.yml"
}

$wslArgs = @()
if ($Distribution) {
    $wslArgs += @('--distribution', $Distribution)
}

& wsl.exe @wslArgs --cd $repoRoot --exec podman-compose -p ('cassy-' + $Stack.ToLowerInvariant()) -f $composeFiles[$Stack] @ComposeArgs
exit $LASTEXITCODE
