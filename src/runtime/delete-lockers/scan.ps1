<#
.SYNOPSIS
  Enumerate who holds this directory and write the result to a JSON file for pi-bot to read.

.DESCRIPTION
  Spec: `scratch/win-bot-delete-lockers-spec.md` section 3.1. Three things:

  1. **File handles**: inline C# P/Invoke on `rstrtmgr.dll` (Restart Manager) registers the files under the Bot
     directory and asks which pid holds them. File enumeration goes "top-level files -> one level of
     home/memory/skills/uploads -> recursive over the rest", skipping node_modules / .git / .venv / __pycache__,
     capped at `-MaxFiles` in total. Registration goes in batches (400 per batch): **a batch that hits stops the
     later batches**, and `truncated` is set when the walk was cut short (time budget / MaxFiles / a non-empty
     queue), when a batch could not be registered, or when a hit leaves later batches unscanned. A batch that
     hits as the very last batch has scanned everything, so a small directory is not reported as incomplete.
  2. **Command line**: processes whose `Win32_Process.CommandLine` names this directory as a path - a terminal
     that did `cd` into it and then ran something has this shape. Prefix-only siblings (demo vs demo2 /
     demo-old) must not match: both sides of the hit have to be a separator, a quote, whitespace or the line
     boundary. There is no file handle, so this only counts as "maybe".
  3. **Ancestor chain**: walk up from `-SelfPid`; the script computes `ancestors` itself (including itself), and
     the Node side uses it to guarantee "never end pi-bot itself or any of its ancestors".

  Any exception is written as `{ "ok": false, "error": "..." }` and the script **exits 0**: the caller only reads
  the JSON, never the exit code, and never stdout/stderr (PowerShell exception lines carry absolute paths, which
  must not be handed to the front end).

  This file must stay **pure ASCII** and be saved as **UTF-8 with BOM**. Windows PowerShell 5.1 decodes a BOM-less
  script with the ANSI code page, which eats the LF bytes inside multi-byte characters and turns the whole script
  into a parse error; pure ASCII keeps it safe even if a tool later strips the BOM. `test/delete-lockers.test.ts`
  pins both.

.PARAMETER Dir
  Absolute path of the Bot directory.

.PARAMETER OutFile
  Path of the result JSON (UTF-8 without BOM, `ConvertTo-Json -Compress`).

.PARAMETER SelfPid
  pid of the pi-bot service itself (the start of the ancestor chain).

.PARAMETER MaxFiles
  Upper bound on the number of files registered with Restart Manager.

.PARAMETER TimeBudgetMs
  In-script total time guard: when it fires, wrap up with what has been scanned so far and set `truncated` to
  true. The caller has its own hard timeout of 15s.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Dir,
  [Parameter(Mandatory = $true)][string]$OutFile,
  [int]$SelfPid = $PID,
  [int]$MaxFiles = 2000,
  [int]$TimeBudgetMs = 11000
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
$utf8 = New-Object System.Text.UTF8Encoding($false)

$result = [ordered]@{
  ok        = $false
  error     = $null
  dir       = $Dir
  truncated = $false
  ancestors = @()
  processes = @()
}

function Write-Result {
  param($Payload)
  try {
    $json = $Payload | ConvertTo-Json -Depth 6 -Compress
    [System.IO.File]::WriteAllText($OutFile, $json, $utf8)
  } catch {
    # When even the result cannot be written, the caller just sees "the script wrote no result";
    # throwing here has no receiver.
  }
}

$restartManagerSource = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class PiBotRestartManager
{
    private const int CCH_RM_MAX_APP_NAME = 255;
    private const int CCH_RM_MAX_SVC_NAME = 63;
    private const int ERROR_MORE_DATA = 234;

    [StructLayout(LayoutKind.Sequential)]
    private struct RM_UNIQUE_PROCESS
    {
        public int dwProcessId;
        public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct RM_PROCESS_INFO
    {
        public RM_UNIQUE_PROCESS Process;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = CCH_RM_MAX_APP_NAME + 1)]
        public string strAppName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = CCH_RM_MAX_SVC_NAME + 1)]
        public string strServiceShortName;
        public int ApplicationType;
        public uint AppStatus;
        public uint TSSessionId;
        [MarshalAs(UnmanagedType.Bool)]
        public bool bRestartable;
    }

    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    private static extern int RmStartSession(out uint pSessionHandle, int dwSessionFlags, StringBuilder strSessionKey);

    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    private static extern int RmRegisterResources(
        uint pSessionHandle,
        uint nFiles,
        string[] rgsFilenames,
        uint nApplications,
        RM_UNIQUE_PROCESS[] rgApplications,
        uint nServices,
        string[] rgsServiceNames);

    [DllImport("rstrtmgr.dll")]
    private static extern int RmGetList(
        uint dwSessionHandle,
        out uint pnProcInfoNeeded,
        ref uint pnProcInfo,
        [In, Out] RM_PROCESS_INFO[] rgAffectedApps,
        ref uint lpdwRebootReasons);

    [DllImport("rstrtmgr.dll")]
    private static extern int RmEndSession(uint pSessionHandle);

    /// <summary>
    /// Returns the hits as "pid|appName". When an Rm call fails it throws, and PowerShell decides whether to
    /// skip this batch or drop the whole run.
    /// </summary>
    public static string[] FindLockers(string[] files)
    {
        List<string> hits = new List<string>();
        if (files == null || files.Length == 0) return hits.ToArray();

        StringBuilder key = new StringBuilder(33);
        uint handle;
        int rc = RmStartSession(out handle, 0, key);
        if (rc != 0) throw new InvalidOperationException("RmStartSession: " + rc);
        try
        {
            rc = RmRegisterResources(handle, (uint)files.Length, files, 0, null, 0, null);
            if (rc != 0) throw new InvalidOperationException("RmRegisterResources: " + rc);

            uint needed = 0;
            uint count = 0;
            uint reasons = 0;
            rc = RmGetList(handle, out needed, ref count, null, ref reasons);
            if (rc == ERROR_MORE_DATA)
            {
                count = needed;
                RM_PROCESS_INFO[] infos = new RM_PROCESS_INFO[count];
                rc = RmGetList(handle, out needed, ref count, infos, ref reasons);
                if (rc == 0)
                {
                    for (int i = 0; i < count; i++)
                    {
                        string name = infos[i].strAppName == null ? string.Empty : infos[i].strAppName;
                        hits.Add(infos[i].Process.dwProcessId.ToString() + "|" + name);
                    }
                }
                else if (rc != ERROR_MORE_DATA)
                {
                    throw new InvalidOperationException("RmGetList: " + rc);
                }
            }
            else if (rc != 0)
            {
                throw new InvalidOperationException("RmGetList: " + rc);
            }
        }
        finally
        {
            RmEndSession(handle);
        }
        return hits.ToArray();
    }
}
'@

# A command line names this directory only when the hit is bounded like a path: the characters around it must be
# a separator, a quote, whitespace, or the start/end of the line. A sibling whose name merely starts with it
# (demo vs demo2 / demo-old / demo.old) must not match - "possible" lockers are selectable in the UI and end up in
# taskkill /T /F. Both slash styles are legal in a Windows command line, and Win32 path matching is case-insensitive.
function Test-CommandLineMentionsDir([string]$CommandLine, [string]$Dir) {
  if ([string]::IsNullOrEmpty($CommandLine)) { return $false }
  $line = $CommandLine.Replace('/', '\')
  $needle = $Dir.Replace('/', '\').TrimEnd('\', '/')
  if ($needle.Length -eq 0) { return $false }
  $boundaries = @('\', '/', '"', "'")
  $index = $line.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase)
  while ($index -ge 0) {
    $beforeOk = $index -eq 0
    if (-not $beforeOk) {
      $before = [string]$line[$index - 1]
      $beforeOk = ($boundaries -contains $before) -or [char]::IsWhiteSpace($line[$index - 1])
    }
    if ($beforeOk) {
      $afterIndex = $index + $needle.Length
      if ($afterIndex -ge $line.Length) { return $true }
      $after = [string]$line[$afterIndex]
      if (($boundaries -contains $after) -or [char]::IsWhiteSpace($line[$afterIndex])) { return $true }
    }
    $index = $line.IndexOf($needle, $index + 1, [System.StringComparison]::OrdinalIgnoreCase)
  }
  return $false
}

try {
  $Dir = [System.IO.Path]::GetFullPath($Dir)
  if (-not [System.IO.Directory]::Exists($Dir)) { throw "Bot directory does not exist: $Dir" }

  if (-not ('PiBotRestartManager' -as [type])) {
    Add-Type -TypeDefinition $restartManagerSource -Language CSharp -ErrorAction Stop
  }

  $skipNames = @('node_modules', '.git', '.venv', '__pycache__')
  $priorityDirs = @('home', 'memory', 'skills', 'uploads')
  $files = New-Object System.Collections.Generic.List[string]
  $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)

  function Add-ScanFile([string]$file) {
    if (-not $seen.Add($file)) { return }
    if ($files.Count -ge $MaxFiles) { return }
    $files.Add($file)
  }

  # 1. Top-level files: most likely things like bot.yaml / SOUL.md that lock the whole directory just by
  #    being open.
  foreach ($item in @(Get-ChildItem -LiteralPath $Dir -File -Force -ErrorAction SilentlyContinue)) {
    Add-ScanFile $item.FullName
  }

  # 2. The first level of files inside the working dirs (home / memory / skills / uploads).
  foreach ($name in $priorityDirs) {
    $sub = Join-Path $Dir $name
    if (-not [System.IO.Directory]::Exists($sub)) { continue }
    foreach ($item in @(Get-ChildItem -LiteralPath $sub -File -Force -ErrorAction SilentlyContinue)) {
      Add-ScanFile $item.FullName
    }
  }

  # 3. Recursively walk the rest (BFS, skipping dependency/cache dirs); the walk gets half of the time budget.
  $queue = New-Object System.Collections.Generic.Queue[string]
  foreach ($item in @(Get-ChildItem -LiteralPath $Dir -Directory -Force -ErrorAction SilentlyContinue)) {
    if ($skipNames -contains $item.Name) { continue }
    $queue.Enqueue($item.FullName)
  }
  $walkBudgetMs = [Math]::Max(1000, [int]($TimeBudgetMs * 0.5))
  while ($queue.Count -gt 0 -and $files.Count -lt $MaxFiles -and $stopwatch.ElapsedMilliseconds -lt $walkBudgetMs) {
    $current = $queue.Dequeue()
    $children = @()
    try { $children = @(Get-ChildItem -LiteralPath $current -Force -ErrorAction SilentlyContinue) } catch { continue }
    foreach ($child in $children) {
      if ($child -is [System.IO.DirectoryInfo]) {
        if ($skipNames -contains $child.Name) { continue }
        $queue.Enqueue($child.FullName)
      } else {
        Add-ScanFile $child.FullName
        if ($files.Count -ge $MaxFiles) { break }
      }
    }
  }
  # The walk stopped early (time budget, MaxFiles cap, or a queue that still had directories in it): there may be
  # files that were never registered, so the locker list can be incomplete.
  if ($queue.Count -gt 0 -or $files.Count -ge $MaxFiles) { $result.truncated = $true }

  # The directory itself is registered too: some programs hold a handle on the directory instead of a file.
  # RmRegisterResources may fail on a directory outright, which is fine: this is a short-lived session of its
  # own, so a failure here cannot pollute the per-file batch that follows.
  try {
    $dirHits = @([PiBotRestartManager]::FindLockers(@($Dir)))
  } catch {
    $dirHits = @()
  }

  $hitPids = New-Object 'System.Collections.Generic.Dictionary[int,string]'
  $hitBatchFiles = New-Object System.Collections.Generic.List[string]

  function Add-Hit([string]$hit) {
    $parts = $hit.Split('|', 2)
    $pidValue = 0
    if (-not [int]::TryParse($parts[0], [ref]$pidValue)) { return }
    if ($pidValue -le 0 -or $pidValue -eq $PID) { return }
    if ($hitPids.ContainsKey($pidValue)) { return }
    $appName = ''
    if ($parts.Count -gt 1) { $appName = $parts[1] }
    $hitPids[$pidValue] = $appName
  }

  foreach ($hit in $dirHits) { Add-Hit $hit }

  # 4. Register in batches (400 each), stop at the first batch that hits. truncated is only true when "files
  #    are really left unscanned": when the last batch hits, the whole directory was scanned, so a small
  #    directory (file count <= one batch) must not be reported as "the list may be incomplete".
  $batchSize = 400
  for ($offset = 0; $offset -lt $files.Count; $offset += $batchSize) {
    if ($stopwatch.ElapsedMilliseconds -gt $TimeBudgetMs) { $result.truncated = $true; break }
    $count = [Math]::Min($batchSize, $files.Count - $offset)
    if ($count -le 0) { break }
    $slice = $files.GetRange($offset, $count).ToArray()
    $hits = @()
    try {
      $hits = @([PiBotRestartManager]::FindLockers($slice))
    } catch {
      # This batch failed to register (permissions, path vanished): every file in it went unscanned, so the list
      # is incomplete no matter where the batch sits in the sequence. Keep scanning the later batches. The raw
      # exception never reaches the caller.
      $result.truncated = $true
      continue
    }
    if ($hits.Count -eq 0) { continue }
    foreach ($hit in $hits) { Add-Hit $hit }
    $hitBatchFiles.AddRange($slice)
    if (($offset + $count) -lt $files.Count) { $result.truncated = $true }
    break
  }

  # 5. After a hit, locate each file once so the UI can say "holding home/a.txt". Bounded by time and count.
  $attributed = @{}
  if ($hitPids.Count -gt 0 -and $hitBatchFiles.Count -gt 0) {
    $refineLimit = [Math]::Min($hitBatchFiles.Count, 80)
    $unresolved = $hitPids.Count
    for ($index = 0; $index -lt $refineLimit -and $unresolved -gt 0; $index++) {
      if ($stopwatch.ElapsedMilliseconds -gt $TimeBudgetMs) { break }
      $file = $hitBatchFiles[$index]
      $hits = @()
      try { $hits = @([PiBotRestartManager]::FindLockers(@($file))) } catch { continue }
      foreach ($hit in $hits) {
        $parts = $hit.Split('|', 2)
        $pidValue = 0
        if (-not [int]::TryParse($parts[0], [ref]$pidValue)) { continue }
        if (-not $hitPids.ContainsKey($pidValue)) { continue }
        if (-not $attributed.ContainsKey($pidValue)) {
          $attributed[$pidValue] = New-Object System.Collections.Generic.List[string]
          $unresolved--
        }
        if (-not $attributed[$pidValue].Contains($file)) { $attributed[$pidValue].Add($file) }
      }
    }
  }

  # 6. One full process snapshot: the ancestor chain, the command-line match and the final assembly all read
  # from this single table. Querying CIM once per pid would eat the whole 15s budget (~100ms per query times
  # dozens of ancestor/hit/matched pids).
  $processTable = @{}
  try {
    foreach ($process in @(Get-CimInstance -ClassName Win32_Process -ErrorAction SilentlyContinue)) {
      if ($null -eq $process) { continue }
      $processTable[[int]$process.ProcessId] = $process
    }
  } catch {
    $processTable = @{}
  }

  # 6a. Ancestor chain (including itself): walk up from SelfPid, at most 64 levels.
  $ancestors = New-Object System.Collections.Generic.List[int]
  $cursor = $SelfPid
  $guard = 0
  while ($cursor -gt 0 -and $guard -lt 64) {
    if (-not $ancestors.Contains($cursor)) { $ancestors.Add($cursor) }
    $ancestorInfo = $processTable[$cursor]
    if ($null -eq $ancestorInfo) { break }
    $parent = 0
    [void][int]::TryParse([string]$ancestorInfo.ParentProcessId, [ref]$parent)
    if ($parent -le 0 -or $parent -eq $cursor) { break }
    $cursor = $parent
    $guard++
  }
  # List[int].ToArray(): `@($ancestors)` is the shape that throws ArgumentException on a real Windows box for
  # List[object] and is not worth trusting here either.
  $result.ancestors = $ancestors.ToArray()

  # 7. Processes whose command line mentions this directory (weak evidence).
  # No `@()` around `$processTable.Values`: a Dictionary.ValueCollection wrapped in `@()` hits the same
  # ArgumentException shape as List[object] on a real Windows box, and `foreach` enumerates it as-is.
  $matchPids = New-Object 'System.Collections.Generic.HashSet[int]'
  foreach ($hitPid in $hitPids.Keys) { [void]$matchPids.Add([int]$hitPid) }
  foreach ($process in $processTable.Values) {
    if ($null -eq $process -or $null -eq $process.CommandLine) { continue }
    if (-not (Test-CommandLineMentionsDir $process.CommandLine $Dir)) { continue }
    $candidatePid = [int]$process.ProcessId
    if ($candidatePid -le 0 -or $candidatePid -eq $PID) { continue }
    [void]$matchPids.Add($candidatePid)
  }

  # 8. Assemble: pid / name / command line / time / reasons / hit files (relative to the Bot directory).
  $processes = New-Object System.Collections.Generic.List[object]
  # Same here: a HashSet[int] enumerates directly in `foreach`; adding `@()` back is the crashing shape.
  foreach ($pidValue in $matchPids) {
    if ($pidValue -eq $PID) { continue }
    $info = $processTable[$pidValue]

    $commandLine = $null
    if ($null -ne $info) { $commandLine = $info.CommandLine }
    $matchesCommandLine = $false
    if ($commandLine) {
      $matchesCommandLine = Test-CommandLineMentionsDir $commandLine $Dir
    }

    $reasons = New-Object System.Collections.Generic.List[string]
    if ($hitPids.ContainsKey($pidValue)) { $reasons.Add('handle') }
    if ($matchesCommandLine) { $reasons.Add('command-line') }
    if ($reasons.Count -eq 0) { $reasons.Add('command-line') }

    $name = $null
    $parentPid = 0
    $startedAt = $null
    if ($null -ne $info) {
      $name = $info.Name
      [void][int]::TryParse([string]$info.ParentProcessId, [ref]$parentPid)
      try { $startedAt = ([datetime]$info.CreationDate).ToUniversalTime().ToString('o') } catch { $startedAt = $null }
    }
    if (-not $name -and $hitPids.ContainsKey($pidValue)) { $name = $hitPids[$pidValue] }

    # $fileList is a plain object[] (built with @() + +=), so it is already an array; no @() wrapper needed.
    $fileList = @()
    if ($attributed.ContainsKey($pidValue)) {
      foreach ($file in $attributed[$pidValue]) {
        if ($file.Length -gt $Dir.Length) {
          $fileList += $file.Substring($Dir.Length).TrimStart('\', '/')
        } else {
          $fileList += $file
        }
        if ($fileList.Count -ge 5) { break }
      }
    }

    $processes.Add([ordered]@{
      pid         = [int]$pidValue
      parentPid   = $parentPid
      name        = $name
      commandLine = $commandLine
      startedAt   = $startedAt
      reasons     = $reasons.ToArray()
      files       = $fileList
    })
  }

  $result.ok = $true
  $result.processes = $processes.ToArray()
  Write-Result $result
  exit 0
} catch {
  $result.ok = $false
  $result.error = $_.Exception.Message
  Write-Result $result
  exit 0
}
