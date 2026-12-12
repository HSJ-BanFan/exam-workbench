$ErrorActionPreference = 'Stop'
$request = [Console]::In.ReadToEnd()
$spec = $request | ConvertFrom-Json
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class GitJob {
  [StructLayout(LayoutKind.Sequential)] public struct Basic {
    public long ProcessTime, JobTime; public uint Flags;
    public UIntPtr MinWorking, MaxWorking; public uint Active;
    public UIntPtr Affinity; public uint Priority, Scheduling;
  }
  [StructLayout(LayoutKind.Sequential)] public struct Counters {
    public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
  }
  [StructLayout(LayoutKind.Sequential)] public struct Limits {
    public Basic Basic; public Counters IO;
    public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits info, uint size);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool CloseHandle(IntPtr handle);
  public static bool EnableKillOnClose(IntPtr job) {
    var info = new Limits();
    info.Basic.Flags = 0x2000;
    return SetInformationJobObject(job, 9, ref info, (uint)Marshal.SizeOf(info));
  }
}
'@
$job = [GitJob]::CreateJobObject([IntPtr]::Zero, $null)
if ($job -eq [IntPtr]::Zero) { throw 'Cannot create owned Git job' }
$process = New-Object System.Diagnostics.Process
try {
  if (-not [GitJob]::EnableKillOnClose($job)) {
    throw 'Cannot configure owned Git job'
  }
  $process.StartInfo.FileName = $spec.nodePath
  # Windows filenames cannot contain quotes; this module path ends in .mjs, not a slash.
  $process.StartInfo.Arguments = '"' + $spec.modulePath + '" --git-child'
  $process.StartInfo.UseShellExecute = $false
  $process.StartInfo.CreateNoWindow = $true
  $process.StartInfo.RedirectStandardInput = $true
  $process.StartInfo.RedirectStandardOutput = $true
  $process.StartInfo.RedirectStandardError = $true
  $process.StartInfo.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
  [void]$process.Start()
  # The Node runner waits for stdin EOF. Assign it before supplying a request, so
  # every Git/transport descendant is contained even when Git exits immediately.
  if (-not [GitJob]::AssignProcessToJobObject($job, $process.Handle)) {
    $process.Kill()
    throw 'Cannot contain owned Git process tree'
  }
  $stdout = $process.StandardOutput.ReadToEndAsync()
  $stderr = $process.StandardError.ReadToEndAsync()
  $process.StandardInput.Write($request)
  $process.StandardInput.Close()
  $completed = $process.WaitForExit([int]$spec.timeoutMs)
  [void][GitJob]::CloseHandle($job)
  $job = [IntPtr]::Zero
  # Closing the job kills surviving descendants, including orphaned transports.
  # Pipe drainage has a separate bounded grace period.
  $drainDeadline = [DateTime]::UtcNow.AddSeconds(5)
  function RemainingDrain { [Math]::Max(1, [int]($drainDeadline - [DateTime]::UtcNow).TotalMilliseconds) }
  if (-not $process.WaitForExit((RemainingDrain)) -or -not $stdout.Wait((RemainingDrain)) -or -not $stderr.Wait((RemainingDrain))) {
    throw 'Owned Git job terminated but pipe drainage exceeded its grace period'
  }
  if ($completed -and $process.ExitCode -eq 0) {
    [Console]::Out.Write($stdout.Result)
  } else {
    $result = @{ status = -1; timedOut = (-not $completed); limitExceeded = $false; stdout = ''; stderr = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($stderr.Result)) }
    [Console]::Out.Write(($result | ConvertTo-Json -Compress))
  }
} finally {
  if ($job -ne [IntPtr]::Zero) { [void][GitJob]::CloseHandle($job) }
  $process.Dispose()
}
