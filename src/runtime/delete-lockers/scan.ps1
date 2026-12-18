<#
.SYNOPSIS
  Enumerate who holds this directory and write the result to a JSON file for pi-bot to read.

.DESCRIPTION
  Spec: `scratch/win-bot-delete-lockers-spec.md` section 3.1. Four things:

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
  3. **Working directory**: processes whose cwd is this directory or below it. A `nohup node web/serve.mjs`
     started from the Bot home has a relative command line and holds no file handle, yet rename fails with
     EPERM because the cwd is open. The cwd is read from the PEB (see `PiBotPebCwd`): the WOW64 branch is
     mandatory, because a 64-bit host reading the 64-bit PEB of a 32-bit process gets a plausible but wrong
     path. Both sides are expanded to long paths (8.3 short names), and the long cwd goes into the report so
     the Node side can re-check it with `isPathInside`. Processes that cannot be opened (other user, protected)
     are reported as `ERR:` and skipped - never treated as "not locking".
  4. **Ancestor chain**: walk up from `-SelfPid`; the script computes `ancestors` itself (including itself), and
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

# Reads a process's current directory out of its PEB. The offsets and the WOW64 branch were verified on a real
# Windows box (a 64-bit host reading the 64-bit PEB of a 32-bit process returns a system directory, 26 out of 26
# processes in the measurement). Failures come back as "ERR:<where>" strings, never as an empty cwd.
$pebCwdSource = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class PiBotPebCwd
{
    private const uint PROCESS_QUERY_INFORMATION = 0x0400;
    private const uint PROCESS_VM_READ = 0x0010;
    private const int ProcessBasicInformation = 0;
    private const int ProcessWow64Information = 26;
    // PEB -> ProcessParameters, and RTL_USER_PROCESS_PARAMETERS -> CurrentDirectory.DosPath (a UNICODE_STRING).
    // The native and the 32-bit (WOW64) layouts differ on both hops.
    private const int PEB_PROCESS_PARAMETERS_64 = 0x20;
    private const int PEB_PROCESS_PARAMETERS_32 = 0x10;
    private const int PARAMS_CURRENT_DIRECTORY_64 = 0x38;
    private const int PARAMS_CURRENT_DIRECTORY_32 = 0x24;

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_BASIC_INFORMATION
    {
        public IntPtr ExitStatus;
        public IntPtr PebBaseAddress;
        public IntPtr AffinityMask;
        public IntPtr BasePriority;
        public IntPtr UniqueProcessId;
        public IntPtr InheritedFromUniqueProcessId;
    }

    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(
        IntPtr processHandle,
        int processInformationClass,
        out PROCESS_BASIC_INFORMATION processInformation,
        int processInformationLength,
        out int returnLength);

    [DllImport("ntdll.dll", EntryPoint = "NtQueryInformationProcess")]
    private static extern int NtQueryWow64Peb(
        IntPtr processHandle,
        int processInformationClass,
        out IntPtr processInformation,
        int processInformationLength,
        out int returnLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint desiredAccess, bool inheritHandle, int processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ReadProcessMemory(
        IntPtr processHandle,
        IntPtr baseAddress,
        byte[] buffer,
        int size,
        out IntPtr bytesRead);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetLongPathName(string shortPath, StringBuilder longPath, uint bufferLength);

    /// <summary>
    /// Long form of a path (8.3 short names expanded); the input comes back unchanged when Windows cannot
    /// resolve it. Both sides of the directory comparison go through here, and the cwd written to the report
    /// is the long one so the Node side compares the same spelling.
    /// </summary>
    public static string ToLongPath(string path)
    {
        if (string.IsNullOrEmpty(path)) return path;
        StringBuilder buffer = new StringBuilder(1024);
        uint length = GetLongPathName(path, buffer, (uint)buffer.Capacity);
        if (length == 0) return path;
        if (length >= (uint)buffer.Capacity)
        {
            buffer = new StringBuilder((int)length + 1);
            length = GetLongPathName(path, buffer, (uint)buffer.Capacity);
            if (length == 0) return path;
        }
        string expanded = buffer.ToString();
        return expanded.Length == 0 ? path : expanded;
    }

    /// <summary>
    /// Current directory of the process, already expanded to its long form. Any failure is a string starting
    /// with "ERR:": callers must skip those (and must not read them as "nothing locks the directory").
    /// </summary>
    public static string GetCwd(int pid)
    {
        if (pid <= 0) return "ERR:pid";
        if (IntPtr.Size != 8) return "ERR:no-64bit-host";
        IntPtr handle = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, false, pid);
        if (handle == IntPtr.Zero) return "ERR:open";
        try
        {
            IntPtr wow64Peb;
            int returnLength;
            int status = NtQueryWow64Peb(handle, ProcessWow64Information, out wow64Peb, IntPtr.Size, out returnLength);
            if (status == 0 && wow64Peb != IntPtr.Zero)
            {
                // 32-bit process on 64-bit Windows: only the 32-bit PEB holds the real CurrentDirectory.
                return ReadCwd(handle, wow64Peb, PEB_PROCESS_PARAMETERS_32, PARAMS_CURRENT_DIRECTORY_32, 4);
            }
            PROCESS_BASIC_INFORMATION basic;
            returnLength = 0;
            status = NtQueryInformationProcess(
                handle,
                ProcessBasicInformation,
                out basic,
                Marshal.SizeOf(typeof(PROCESS_BASIC_INFORMATION)),
                out returnLength);
            if (status != 0 || basic.PebBaseAddress == IntPtr.Zero) return "ERR:query";
            return ReadCwd(handle, basic.PebBaseAddress, PEB_PROCESS_PARAMETERS_64, PARAMS_CURRENT_DIRECTORY_64, 8);
        }
        finally
        {
            CloseHandle(handle);
        }
    }

    private static string ReadCwd(IntPtr handle, IntPtr peb, int parametersOffset, int directoryOffset, int pointerSize)
    {
        long parameters;
        if (!ReadPointer(handle, Add(peb, parametersOffset), pointerSize, out parameters)) return "ERR:parameters";
        if (parameters == 0) return "ERR:parameters";
        IntPtr unicodeString = Add(new IntPtr(parameters), directoryOffset);

        byte[] header;
        if (!ReadBytes(handle, unicodeString, 2, out header)) return "ERR:length";
        int byteLength = BitConverter.ToUInt16(header, 0);
        if (byteLength <= 0 || byteLength > 0x8000) return "ERR:length";

        // UNICODE_STRING: Length (USHORT) then, after padding, the Buffer pointer.
        long bufferAddress;
        if (!ReadPointer(handle, Add(unicodeString, pointerSize == 8 ? 8 : 4), pointerSize, out bufferAddress)) return "ERR:buffer";
        if (bufferAddress == 0) return "ERR:buffer";

        byte[] text;
        if (!ReadBytes(handle, new IntPtr(bufferAddress), byteLength, out text)) return "ERR:read";
        string cwd = Encoding.Unicode.GetString(text);
        if (cwd.Length == 0) return "ERR:empty";
        return ToLongPath(cwd);
    }

    private static IntPtr Add(IntPtr address, int offset)
    {
        return new IntPtr(address.ToInt64() + (long)offset);
    }

    private static bool ReadBytes(IntPtr handle, IntPtr address, int size, out byte[] data)
    {
        data = new byte[size];
        IntPtr bytesRead;
        if (!ReadProcessMemory(handle, address, data, size, out bytesRead)) return false;
        return bytesRead.ToInt64() == (long)size;
    }

    private static bool ReadPointer(IntPtr handle, IntPtr address, int pointerSize, out long value)
    {
        value = 0;
        byte[] data;
        if (!ReadBytes(handle, address, pointerSize, out data)) return false;
        if (pointerSize == 8)
        {
            value = BitConverter.ToInt64(data, 0);
        }
        else
        {
            value = (long)(uint)BitConverter.ToInt32(data, 0);
        }
        return true;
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
  $result.dir = $Dir
  if (-not [System.IO.Directory]::Exists($Dir)) { throw "Bot directory does not exist: $Dir" }

  if (-not ('PiBotRestartManager' -as [type])) {
    Add-Type -TypeDefinition $restartManagerSource -Language CSharp -ErrorAction Stop
  }

  # Same-named classes cannot be added twice in one session, hence the guard. The PEB reader is optional: when
  # it does not compile, the scan still reports handles and command lines and step 7b is skipped.
  if (-not ('PiBotPebCwd' -as [type])) {
    try {
      Add-Type -TypeDefinition $pebCwdSource -Language CSharp -ErrorAction Stop
    } catch {
      # Type stays absent; step 7b checks for it before reading any cwd.
    }
  }

  # Report the expanded target directory as well: the Node side re-checks the expanded cwd against
  # it, so an 8.3 short target (PROGRA~1) is not compared with a long cwd. ToLongPath returns the
  # input unchanged when it cannot resolve it.
  if ('PiBotPebCwd' -as [type]) {
    $dirLong = [PiBotPebCwd]::ToLongPath($Dir)
    if ($dirLong) { $result.dir = $dirLong }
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

  # 7b. Processes whose working directory is this directory or below it. A `nohup node web/serve.mjs` started
  #     from the Bot home has a relative command line and no file handle, yet its cwd is what keeps rename
  #     failing with EPERM. The cwd lives in the PEB and is read from user mode (PiBotPebCwd); ~40% of the
  #     processes on a machine belong to other users or are protected, so OpenProcess is denied for them:
  #     those come back as "ERR:..." and are skipped, never counted as "not locking". The pass is cheap (about
  #     20ms for the whole machine), so it runs even when the time budget is already spent.
  $cwdHits = New-Object 'System.Collections.Generic.Dictionary[int,string]'
  $processNames = New-Object 'System.Collections.Generic.Dictionary[int,string]'
  if (('PiBotPebCwd' -as [type]) -and [IntPtr]::Size -eq 8) {
    $candidatePids = New-Object 'System.Collections.Generic.HashSet[int]'
    # Process.GetProcesses() can fail (no process snapshot available). Keep the CIM table source below as
    # the fallback instead of letting the whole scan turn into ok:false and drop handle / command-line hits.
    try {
      foreach ($live in [System.Diagnostics.Process]::GetProcesses()) {
        if ($null -eq $live) { continue }
        $livePid = 0
        try { $livePid = [int]$live.Id } catch { $livePid = 0 }
        if ($livePid -le 0 -or $livePid -eq $PID) { continue }
        [void]$candidatePids.Add($livePid)
        $liveName = $null
        try { $liveName = [string]$live.ProcessName } catch { $liveName = $null }
        if ($liveName) { $processNames[$livePid] = $liveName }
      }
    } catch {
      # Fall back to the CIM table below.
    }
    # Second source: when Get-CimInstance Win32_Process answered, its table covers pids that left the
    # Process.GetProcesses() snapshot (and the other way round).
    foreach ($tableKey in $processTable.Keys) {
      $tablePid = [int]$tableKey
      if ($tablePid -le 0 -or $tablePid -eq $PID) { continue }
      [void]$candidatePids.Add($tablePid)
    }

    $needle = $Dir.Replace('/', '\').TrimEnd('\')
    $needleLong = [PiBotPebCwd]::ToLongPath($needle)
    if ($needleLong) { $needle = $needleLong.TrimEnd('\') }
    $needlePrefix = $needle + '\'
    foreach ($candidatePid in $candidatePids) {
      if ($candidatePid -eq $PID) { continue }
      $cwd = $null
      try { $cwd = [PiBotPebCwd]::GetCwd($candidatePid) } catch { $cwd = $null }
      if ([string]::IsNullOrEmpty($cwd)) { continue }
      if ($cwd.StartsWith('ERR:', [System.StringComparison]::Ordinal)) { continue }
      $cwdTrim = $cwd
      if ($cwdTrim.Length -gt 3) { $cwdTrim = $cwdTrim.TrimEnd('\') }
      $inside = $cwdTrim.Equals($needle, [System.StringComparison]::OrdinalIgnoreCase)
      if (-not $inside) { $inside = $cwdTrim.StartsWith($needlePrefix, [System.StringComparison]::OrdinalIgnoreCase) }
      if (-not $inside) { continue }
      $cwdHits[$candidatePid] = $cwdTrim
      [void]$matchPids.Add($candidatePid)
    }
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
    if ($cwdHits.ContainsKey($pidValue)) { $reasons.Add('cwd') }
    if ($matchesCommandLine) { $reasons.Add('command-line') }
    # Last resort only: a cwd hit already gave this process a reason, so the fallback must not paper over it.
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
    if (-not $name -and $processNames.ContainsKey($pidValue)) { $name = $processNames[$pidValue] }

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

    $entry = [ordered]@{
      pid         = [int]$pidValue
      parentPid   = $parentPid
      name        = $name
      commandLine = $commandLine
      startedAt   = $startedAt
      reasons     = $reasons.ToArray()
      files       = $fileList
    }
    # The cwd is carried for cwd hits only: the server re-checks it with isPathInside, and it never reaches the
    # front end (the response only carries the relative hit files).
    if ($cwdHits.ContainsKey($pidValue)) { $entry['cwd'] = $cwdHits[$pidValue] }
    $processes.Add($entry)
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
