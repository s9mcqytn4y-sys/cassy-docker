<#
.SYNOPSIS
    Runs deterministic Toxiproxy fault-injection resilience checks against a local Cassy test stack.
.DESCRIPTION
    Injects latency (2000ms) and connection reset toxics into the configured Toxiproxy proxy,
    verifies health/fail-closed behavior, and always removes injected toxics in a finally block.
#>
[CmdletBinding()]
param(
    [string]$ToxiproxyAdminUrl = "http://127.0.0.1:8474",
    [string]$ProxyName = "cassy_api",
    [string]$ProxiedApiUrl = "http://127.0.0.1:18080"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if (-not ([uri]$ToxiproxyAdminUrl).IsLoopback -or -not ([uri]$ProxiedApiUrl).IsLoopback) {
    throw "The chaos benchmark requires loopback endpoints for the disposable test stack."
}

function Invoke-Toxi {
    param([string]$Method, [string]$Path, [string]$Body = $null)
    $uri = "$ToxiproxyAdminUrl$Path"
    if ($Body) {
        return Invoke-RestMethod -Method $Method -Uri $uri -UserAgent "CassyQaChaosBenchmark" -Body $Body -ContentType "application/json" -TimeoutSec 10
    }
    return Invoke-RestMethod -Method $Method -Uri $uri -UserAgent "CassyQaChaosBenchmark" -TimeoutSec 10
}

Write-Host "[Chaos] Checking Toxiproxy admin at $ToxiproxyAdminUrl..."
$proxies = Invoke-Toxi -Method "GET" -Path "/proxies"
if (-not ($proxies.PSObject.Properties.Name -contains $ProxyName)) {
    throw "Proxy '$ProxyName' not found in Toxiproxy. Load Docker/Test/ToxiproxyConfig.json first."
}

try {
    Write-Host "[Chaos] 1/2 Injecting 2000ms latency toxic on $ProxyName..."
    $latencyBody = '{"name":"qa_latency_2s","type":"latency","stream":"downstream","toxicity":1.0,"attributes":{"latency":2000,"jitter":250}}'
    $null = Invoke-Toxi -Method "POST" -Path "/proxies/$ProxyName/toxics" -Body $latencyBody

    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $resp = Invoke-WebRequest -Uri "$ProxiedApiUrl/health/live" -UseBasicParsing -TimeoutSec 10
    $sw.Stop()
    if ($resp.StatusCode -ne 200 -or $sw.ElapsedMilliseconds -lt 1500) {
        throw "Latency toxic check failed: status=$($resp.StatusCode), elapsed=$($sw.ElapsedMilliseconds)ms"
    }
    Write-Host "[Chaos] PASS latency injection: HTTP 200 in $($sw.ElapsedMilliseconds)ms"
    $null = Invoke-Toxi -Method "DELETE" -Path "/proxies/$ProxyName/toxics/qa_latency_2s"

    Write-Host "[Chaos] 2/2 Injecting reset_peer toxic on $ProxyName..."
    $resetBody = '{"name":"qa_reset_peer","type":"reset_peer","stream":"downstream","toxicity":1.0,"attributes":{"timeout":50}}'
    $null = Invoke-Toxi -Method "POST" -Path "/proxies/$ProxyName/toxics" -Body $resetBody

    $failedCleanly = $false
    try {
        $null = Invoke-WebRequest -Uri "$ProxiedApiUrl/health/live" -UseBasicParsing -TimeoutSec 5
    } catch {
        $failedCleanly = $true
    }
    if (-not $failedCleanly) {
        throw "Expected connection reset under reset_peer toxic, but request succeeded."
    }
    Write-Host "[Chaos] PASS reset_peer injection: client failed closed cleanly"
} finally {
    foreach ($toxic in @("qa_latency_2s", "qa_reset_peer")) {
        try {
            $null = Invoke-Toxi -Method "DELETE" -Path "/proxies/$ProxyName/toxics/$toxic"
        } catch {
            # Ignore if already removed.
        }
    }
    Write-Host "[Chaos] Cleanup complete."
}
