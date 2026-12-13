<#
.SYNOPSIS
  枚举「谁占着这个目录」，把结果写成一份 JSON 文件供 pi-bot 读取。

.DESCRIPTION
  规格见仓库 `scratch/win-bot-delete-lockers-spec.md` §3.1。三件事：

  1. **文件句柄**：内联 C# P/Invoke `rstrtmgr.dll`（Restart Manager）注册 Bot 目录里的文件，问出占用它们的
     pid。文件枚举按「顶层文件 → home/memory/skills/uploads 一层 → 其余目录递归」排，跳过 node_modules /
     .git / .venv / __pycache__，总数上限 `-MaxFiles`；注册分批（400 个一批），**某一批命中就停止后续批次**
     并把 `truncated` 标 true（还有没扫的文件）。
  2. **命令行**：`Win32_Process.CommandLine` 里出现这个目录的进程 —— 终端 `cd` 进去再跑东西就是这个形状。
     没有文件句柄，只能算「可能」。
  3. **祖先链**：从 `-SelfPid` 往上爬，脚本自己算好 `ancestors`（含自己），Node 侧据此保证「永不结束
     pi-bot 自己或它的祖先进程」。

  任何异常都写成 `{ "ok": false, "error": "..." }` 并 **exit 0**：调用方只看 JSON，不看退出码，也不看
  stdout/stderr（PowerShell 的异常行里有绝对路径，不该回给前端）。

.PARAMETER Dir
  Bot 目录的绝对路径。

.PARAMETER OutFile
  结果 JSON 的路径（UTF-8 无 BOM，`ConvertTo-Json -Compress`）。

.PARAMETER SelfPid
  pi-bot 服务自己的 pid（算祖先链的起点）。

.PARAMETER MaxFiles
  参与 Restart Manager 注册的文件数上限。

.PARAMETER TimeBudgetMs
  脚本内部的总时长护栏：到点就用已经扫到的结果收工，并把 `truncated` 标 true。调用方另有 15s 硬超时。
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
    # 连结果都写不出去时，调用方看到的是「脚本没有写出结果」，这里再抛也没人接。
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
    /// 返回 "pid|appName" 形式的命中项。Rm 调用失败时抛异常，由 PowerShell 决定是跳过这一批还是整份作废。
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

try {
  $Dir = [System.IO.Path]::GetFullPath($Dir)
  if (-not [System.IO.Directory]::Exists($Dir)) { throw "Bot 目录不存在：$Dir" }

  if (-not ('PiBotRestartManager' -as [type])) {
    Add-Type -TypeDefinition $restartManagerSource -Language CSharp -ErrorAction Stop
  }

  $skipNames = @('node_modules', '.git', '.venv', '__pycache__')
  $priorityDirs = @('home', 'memory', 'skills', 'uploads')
  $files = New-Object System.Collections.Generic.List[string]
  $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  $script:overflowed = $false

  function Add-ScanFile([string]$file) {
    if (-not $seen.Add($file)) { return }
    if ($files.Count -ge $MaxFiles) {
      $script:overflowed = $true
      return
    }
    $files.Add($file)
  }

  # 1. 顶层文件：最可能是 bot.yaml / SOUL.md 这类「一打开就锁住整个目录」的东西。
  foreach ($item in @(Get-ChildItem -LiteralPath $Dir -File -Force -ErrorAction SilentlyContinue)) {
    Add-ScanFile $item.FullName
  }

  # 2. 工作目录里的第一层文件（home / memory / skills / uploads）。
  foreach ($name in $priorityDirs) {
    $sub = Join-Path $Dir $name
    if (-not [System.IO.Directory]::Exists($sub)) { continue }
    foreach ($item in @(Get-ChildItem -LiteralPath $sub -File -Force -ErrorAction SilentlyContinue)) {
      Add-ScanFile $item.FullName
    }
  }

  # 3. 其余的递归扫（BFS，跳过依赖/缓存目录），总时长护栏用一半预算。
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
  if ($script:overflowed) { $result.truncated = $true }

  # 目录本身也注册一次：有的程序占的是目录句柄。RmRegisterResources 对目录可能直接报错，忽略即可
  #（这里单独一个短命 session，失败不会污染后面按文件注册的那一批）。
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

  # 4. 分批注册（每批 400），某一批命中就停：后面的批次没扫，truncated 必须为 true。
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
      # 这一批注册失败（权限、路径消失）：跳过，继续扫下一批；不把异常原文交给调用方。
      continue
    }
    if ($hits.Count -eq 0) { continue }
    foreach ($hit in $hits) { Add-Hit $hit }
    $hitBatchFiles.AddRange($slice)
    $result.truncated = $true
    break
  }

  # 5. 命中之后逐个文件定位一次，让界面能说清「占用了 home/a.txt」。有预算和条数上限。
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

  # 6. 一次取全进程快照：祖先链、命令行匹配、以及最后组装都从这份表里读。
  # 每个 pid 单独查一次 CIM 会把这 15s 预算吃光（一次查询 ~100ms × 祖先/命中/匹配几十个 pid）。
  $processTable = @{}
  try {
    foreach ($process in @(Get-CimInstance -ClassName Win32_Process -ErrorAction SilentlyContinue)) {
      if ($null -eq $process) { continue }
      $processTable[[int]$process.ProcessId] = $process
    }
  } catch {
    $processTable = @{}
  }

  # 6a. 祖先链（含自己）：从 SelfPid 往上，最多 64 层。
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
  $result.ancestors = @($ancestors)

  # 7. 命令行里出现这个目录的进程（弱证据）。
  $matchPids = New-Object 'System.Collections.Generic.HashSet[int]'
  foreach ($hitPid in $hitPids.Keys) { [void]$matchPids.Add([int]$hitPid) }
  foreach ($process in @($processTable.Values)) {
    if ($null -eq $process -or $null -eq $process.CommandLine) { continue }
    if ($process.CommandLine.IndexOf($Dir, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
    $candidatePid = [int]$process.ProcessId
    if ($candidatePid -le 0 -or $candidatePid -eq $PID) { continue }
    [void]$matchPids.Add($candidatePid)
  }

  # 8. 组装：pid / 名字 / 命令行 / 时间 / 证据 / 命中的文件（相对 Bot 目录）。
  $processes = New-Object System.Collections.Generic.List[object]
  foreach ($pidValue in @($matchPids)) {
    if ($pidValue -eq $PID) { continue }
    $info = $processTable[$pidValue]

    $commandLine = $null
    if ($null -ne $info) { $commandLine = $info.CommandLine }
    $matchesCommandLine = $false
    if ($commandLine) {
      $matchesCommandLine = $commandLine.IndexOf($Dir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
    }

    $reasons = New-Object System.Collections.Generic.List[string]
    if ($hitPids.ContainsKey($pidValue)) { $reasons.Add('handle') }
    if ($matchesCommandLine) { $reasons.Add('command-line') }
    if ($reasons.Count -eq 0) { $reasons.Add('command-line') }

    $name = $null
    $exePath = $null
    $parentPid = 0
    $startedAt = $null
    if ($null -ne $info) {
      $name = $info.Name
      $exePath = $info.ExecutablePath
      [void][int]::TryParse([string]$info.ParentProcessId, [ref]$parentPid)
      try { $startedAt = ([datetime]$info.CreationDate).ToUniversalTime().ToString('o') } catch { $startedAt = $null }
    }
    if (-not $name -and $hitPids.ContainsKey($pidValue)) { $name = $hitPids[$pidValue] }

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
      exePath     = $exePath
      commandLine = $commandLine
      startedAt   = $startedAt
      reasons     = @($reasons)
      files       = @($fileList)
    })
  }

  $result.ok = $true
  $result.processes = @($processes)
  Write-Result $result
  exit 0
} catch {
  $result.ok = $false
  $result.error = $_.Exception.Message
  Write-Result $result
  exit 0
}
