param([switch]$OpenCodex)

$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$mutex = $null
$ownsWindow = $false
try {
    if ($OpenCodex) {
        $package = Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1
        if (!$package) { throw 'Codex is not installed.' }
        $app = (Get-AppxPackageManifest $package).Package.Applications.Application | Where-Object Id -eq 'App' | Select-Object -First 1
        if (!$app) { throw 'The Codex app entry is unavailable.' }
        Start-Process explorer.exe -ArgumentList ("shell:AppsFolder\" + $package.PackageFamilyName + '!' + $app.Id)
    }

    # Reuse only this installation's default window. Explicit profiles open independently.
    if (!$env:YOPO_HOME -and !$env:CODEX_HOME) {
        $digest = [Security.Cryptography.SHA256]::Create()
        try { $key = [BitConverter]::ToString($digest.ComputeHash([Text.Encoding]::UTF8.GetBytes($project.ToUpperInvariant()))) }
        finally { $digest.Dispose() }
        $mutex = [Threading.Mutex]::new($false, ('Local\YoPoContextReviewWindow-' + $key))
        try { $ownsWindow = $mutex.WaitOne(0) }
        catch [Threading.AbandonedMutexException] { $ownsWindow = $true }
    }
    if ($mutex -and !$ownsWindow) {
        $shell = New-Object -ComObject WScript.Shell
        $processes = @(Get-CimInstance Win32_Process)
        $other = @($processes | Where-Object {
            $_.ProcessId -ne $PID -and $_.Name -eq 'powershell.exe' -and
                $_.CommandLine -and $_.CommandLine.IndexOf($PSCommandPath, [StringComparison]::OrdinalIgnoreCase) -ge 0
        })
        $hosts = @($processes | Where-Object { $_.Name -eq 'node.exe' -and $_.ParentProcessId -in $other.ProcessId })
        $windows = @($processes | Where-Object { $_.Name -eq 'powershell.exe' -and $_.ParentProcessId -in $hosts.ProcessId })
        foreach ($window in $windows) {
            $candidate = Get-Process -Id $window.ProcessId -ErrorAction SilentlyContinue
            if ($candidate -and $candidate.MainWindowTitle -like '*Gemini*' -and $shell.AppActivate([int]$window.ProcessId)) { break }
        }
        return
    }
    Set-Location -LiteralPath $project
    if (!$env:CODEX_BIN) {
        $package = Get-AppxPackage -Name OpenAI.Codex -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($package) {
            $cli = Join-Path $package.InstallLocation 'app\resources\codex.exe'
            if (Test-Path -LiteralPath $cli -PathType Leaf) { $env:CODEX_BIN = $cli }
        }
    }
    $node = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    if (!$node) { throw 'Install Node.js 22 or newer to open the review chat.' }
    & $node 'bin/yo-po.js' 'review-chat' '--antigravity'
    if ($LASTEXITCODE -ne 0) { throw 'Could not open the Yo-po review chat.' }
} catch {
    Add-Type -AssemblyName System.Windows.Forms
    [void][Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Yo-po')
    exit 1
} finally {
    if ($ownsWindow) { $mutex.ReleaseMutex() }
    if ($mutex) { $mutex.Dispose() }
}
