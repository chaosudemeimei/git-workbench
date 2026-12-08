# Optional Windows driver for a developer workstation. A single bounded child runs at a time.
# Example: & ./scripts/verify-step.ps1 manifest,check,lint,compile
param([Parameter(Mandatory=$true,Position=0)][string[]]$Steps)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$node = (Get-Command node.exe -ErrorAction Stop).Source
$me = [Diagnostics.Process]::GetCurrentProcess()
$savedPriority = $me.PriorityClass; $savedAffinity = $me.ProcessorAffinity
# Keep the first two CPUs from the process's existing mask. Children inherit this mask.
$available = $savedAffinity.ToInt64(); $mask = [long]0; $n = 0
for ($i=0; $i -lt 63 -and $n -lt 2; $i++) { $bit = [long]1 -shl $i; if ($available -band $bit) { $mask = $mask -bor $bit; $n++ } }
try {
  $me.PriorityClass = 'BelowNormal'; if ($mask) { $me.ProcessorAffinity = [IntPtr]$mask }
  foreach ($step in $Steps) {
    if ($step -notmatch '^(manifest|check|compile|lint|package|inspect:vsix|smoke:launcher|unit:[a-z]+)$') { throw 'Use a build step or unit:<module>.' }
    # Take a fresh measurement before every module. Do not force work onto a busy host.
    $until = [DateTime]::UtcNow.AddSeconds(80)
    do {
      $cpu = (Get-CimInstance Win32_Processor -Property LoadPercentage | Measure-Object LoadPercentage -Average).Average
      $free = (Get-CimInstance Win32_OperatingSystem -Property FreePhysicalMemory).FreePhysicalMemory
      if ($null -ne $cpu -and $cpu -lt 70 -and $free -gt 3MB) { break }
      if ([DateTime]::UtcNow -ge $until) { throw "Deferred $step (CPU=$cpu%, free memory below target or host busy). No build started." }
      Start-Sleep -Seconds 8
    } while ($true)
    $unit = $step.StartsWith('unit:'); $limit = if ($unit) { 540000 } else { 240000 }
    $cmd = if ($unit) { 'node scripts/test.cjs ' + $step.Substring(5) } else { 'npm.cmd run ' + $step }
    $log = [IO.Path]::GetTempFileName(); $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName=$env:ComSpec; $info.Arguments='/d /s /c "' + $cmd + ' > "' + $log + '" 2>&1"'
    $info.WorkingDirectory=$root; $info.UseShellExecute=$false; $info.CreateNoWindow=$true
    $info.EnvironmentVariables['GOMAXPROCS']='1'; $info.EnvironmentVariables['npm_config_audit']='false'; $info.EnvironmentVariables['npm_config_update_notifier']='false'
    # Resolve node through the same installation across child shells, without modifying user PATH.
    $info.EnvironmentVariables['PATH'] = (Split-Path $node -Parent) + ';' + $env:PATH
    $child = $null
    try {
      $child = [Diagnostics.Process]::Start($info)
      if (!$child.WaitForExit($limit)) {
        # Only the child and descendants of THIS step (test data and output are disposable).
        & "$env:SystemRoot\System32\taskkill.exe" /t /f /pid $child.Id | Out-Null
        throw "$step timed out. No further steps started."
      }
      $text=[IO.File]::ReadAllText($log,[Text.Encoding]::UTF8)
      if ($child.ExitCode -ne 0) { throw ($step + " failed:`n" + $text.Substring([Math]::Max(0,$text.Length-10000))) }
      Write-Output ("{0}: PASS (CPU before start: {1}%)" -f $step,$cpu)
      if ($unit -or $step -eq 'smoke:launcher' -or $step -eq 'package' -or $step -eq 'inspect:vsix') { $text -split '\r?\n' | Where-Object { $_ -match '(?:tests|pass|fail|skipped) \d+$|DONE\s+Packaged|VSIX contents OK|entries,' } }
    } finally { if ($child) { $child.Dispose() }; [IO.File]::Delete($log) }
  }
} finally { $me.ProcessorAffinity=$savedAffinity; $me.PriorityClass=$savedPriority; $me.Dispose() }
