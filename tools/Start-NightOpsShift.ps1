# Windows PowerShell 7.7.0. Run as a foreground script, not dot-sourced.
[CmdletBinding(DefaultParameterSetName = 'CheckOnly', PositionalBinding = $false)]
param(
    [Parameter(ParameterSetName = 'CheckOnly')][switch] $CheckOnly,
    [Parameter(ParameterSetName = 'Probe')][switch] $Probe,
    [Parameter(ParameterSetName = 'Launch')][string] $ShiftId,
    [Parameter(ParameterSetName = 'Launch')][string] $Profile
)

$ErrorActionPreference = 'Stop'
$launch = $PSCmdlet.ParameterSetName -eq 'Launch'
$failure = 'NightOps requires PowerShell on Windows.'
try {
    if (-not $IsWindows) { throw $failure }
    if ($launch) {
        $failure = 'Launch requires -ShiftId (1–58 ASCII characters, starting with a letter or digit; then letters, digits, _ or -) and -Profile rehearsal, overnight, or rolling-overnight (case-sensitive).'
        if ($ShiftId -cnotmatch '\A[A-Za-z0-9][A-Za-z0-9_-]{0,57}\z' -or
            $Profile -cnotmatch '\A(?:rehearsal|overnight|rolling-overnight)\z') { throw $failure }
    }

    $failure = 'Could not initialize the Windows power and process checks.'
    if (-not ('NightOps.WindowsShiftHost' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;

namespace NightOps {
    public static class WindowsShiftHost {
        private const uint Continuous = 0x80000000, SystemRequired = 0x00000001;

        [StructLayout(LayoutKind.Sequential)]
        private struct PowerStatus {
            public byte ACLineStatus, BatteryFlag, BatteryLifePercent, SystemStatusFlag;
            public uint BatteryLifeTime, BatteryFullLifeTime;
        }

        [DllImport("kernel32.dll", ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool GetSystemPowerStatus(out PowerStatus status);

        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern uint SetThreadExecutionState(uint flags);

        public static bool OnAC() => GetSystemPowerStatus(out var status) && status.ACLineStatus == 1;

        // Drain both pipes concurrently; never relay diagnostic output from preflight.
        public static string Check(ProcessStartInfo start) {
            var timer = Stopwatch.StartNew();
            using (var child = Process.Start(start)) {
                var output = child.StandardOutput.ReadToEndAsync();
                var drained = Task.WhenAll(output, child.StandardError.BaseStream.CopyToAsync(Stream.Null));
                if (!child.WaitForExit(Remaining(timer, 10000)) ||
                    !drained.Wait(Remaining(timer, 10000)) || child.ExitCode != 0)
                    throw new InvalidOperationException();
                return output.Result;
            }
        }

        private static int Remaining(Stopwatch timer, int limitMs) =>
            (int)Math.Max(0, limitMs - timer.ElapsedMilliseconds);

        // Both execution-state calls run synchronously on this same native thread.
        // A null start denotes the explicit probe: no child is created.
        public static int Awake(ProcessStartInfo start, int limitMs) {
            if (!OnAC()) {
                Console.Error.WriteLine("AC power is offline or unknown; no sleep request or shift was started.");
                return 125;
            }
            var timer = Stopwatch.StartNew();
            if (SetThreadExecutionState(Continuous | SystemRequired) == 0) {
                Console.Error.WriteLine("Windows rejected the sleep request; no shift was started.");
                return 125;
            }
            string warning;
            try {
                if (start == null) {
                    Thread.Sleep(100);
                    if (OnAC()) return 0;
                    warning = "AC power became offline or unknown during the probe.";
                } else {
                    // Disposing the process handle does not stop WSL or the shift.
                    using (var child = Process.Start(start)) {
                        for (;;) {
                            if (child.HasExited) return child.ExitCode;
                            bool ac = OnAC();
                            int left = Remaining(timer, limitMs);
                            if (!ac || left == 0) {
                                warning = ac ? "Awake deadline reached." : "AC power is offline or unknown.";
                                break;
                            }
                            child.WaitForExit(Math.Min(left, 1000));
                        }
                    }
                }
            } finally {
                if (SetThreadExecutionState(Continuous) == 0)
                    throw new InvalidOperationException();
            }
            Console.Error.WriteLine(warning);
            if (start != null)
                Console.Error.WriteLine("Sleep request cleared; shift completion was not confirmed. The shift was not stopped.");
            return 125;
        }
    }
}
'@
    }

    $failure = 'AC power is offline or unknown; connect AC power before continuing.'
    if (-not [NightOps.WindowsShiftHost]::OnAC()) { throw $failure }

    function New-WslStart([string[]] $Arguments, [switch] $Capture) {
        $start = [System.Diagnostics.ProcessStartInfo]::new()
        $start.FileName = [System.IO.Path]::Combine([Environment]::SystemDirectory, 'wsl.exe')
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $start.RedirectStandardOutput = $Capture.IsPresent
        $start.RedirectStandardError = $Capture.IsPresent
        if ($Capture) { $start.StandardOutputEncoding = [System.Text.Encoding]::UTF8 }
        # Do not import caller-selected Windows variables (e.g. NODE_OPTIONS) into WSL.
        [void] $start.Environment.Remove('WSLENV')
        foreach ($argument in (@('--distribution', 'Ubuntu-22.04') + $Arguments)) {
            $start.ArgumentList.Add($argument)
        }
        return $start
    }

    $failure = 'Ubuntu-22.04 is unavailable or its WSL HOME is not a safe /home name.'
    $rawHome = [NightOps.WindowsShiftHost]::Check((New-WslStart -Capture -Arguments @('--exec', '/usr/bin/printenv', 'HOME')))
    $homeMatch = [regex]::Match($rawHome, '\A(/home/[A-Za-z0-9_][A-Za-z0-9_-]*)\r?\n\z')
    if (-not $homeMatch.Success) { throw $failure }
    $linuxHome = $homeMatch.Groups[1].Value
    $project = "$linuxHome/nightops-ai"
    $node = "$linuxHome/.local/bin/node"
    $ollama = "$linuxHome/.local/bin/ollama"

    $failure = 'The WSL project or its shift CLI file is missing or unreadable.'
    $rolling = $launch -and $Profile -ceq 'rolling-overnight'
    $entryPoint = if ($rolling) { 'src/rolling.ts' } else { 'src/shift.ts' }
    $cli = "$project/$entryPoint"
    foreach ($testFlag in @('-f', '-r')) {
        [void] [NightOps.WindowsShiftHost]::Check((New-WslStart -Capture -Arguments @('--exec', '/usr/bin/test', $testFlag, $cli)))
    }

    $failure = 'The pinned WSL Node v24.24.0 is missing or did not match.'
    $version = [NightOps.WindowsShiftHost]::Check((New-WslStart -Capture -Arguments @('--exec', $node, '--version')))
    if ($version -cnotmatch '\Av24\.24\.0\r?\n\z') { throw $failure }

    $failure = 'The local Ollama executable or loopback model qwen2.5:1.5b is unavailable.'
    [void] [NightOps.WindowsShiftHost]::Check((New-WslStart -Capture -Arguments @('--exec', '/usr/bin/test', '-x', $ollama)))
    # GET metadata only: ignore curl config and proxies, do not follow redirects or infer.
    $tags = [NightOps.WindowsShiftHost]::Check((New-WslStart -Capture -Arguments @(
        '--exec', '/usr/bin/curl', '--disable', '--noproxy', '*', '--proto', '=http',
        '--max-time', '5', '--max-filesize', '1048576', '--fail', '--silent', 'http://127.0.0.1:11434/api/tags'
    ))) | ConvertFrom-Json -AsHashtable
    if ($tags.models -isnot [array] -or 'qwen2.5:1.5b' -cnotin @($tags.models.name)) { throw $failure }

    $failure = 'AC power became offline or unknown during preflight.'
    if (-not [NightOps.WindowsShiftHost]::OnAC()) { throw $failure }
    if (-not $launch -and -not $Probe) {
        Write-Output 'NightOps preflight passed; no sleep request or shift was started.'
        exit 0
    }
    if ($Probe) {
        $failure = 'Could not validate that Windows cleared the probe sleep request.'
        $result = [NightOps.WindowsShiftHost]::Awake($null, 0)
        if ($result -eq 0) { Write-Output 'NightOps probe passed; sleep request cleared, no shift started.' }
        exit $result
    }

    $failure = 'Could not launch or monitor the shift, or could not verify sleep-request cleanup. A launched shift was not stopped.'
    $nodeProfile = if ($rolling) { 'overnight' } else { $Profile }
    $start = New-WslStart -Arguments @('--cd', $project, '--exec', $node, $entryPoint, 'start', $ShiftId, $nodeProfile)
    $limitMs = if ($rolling) { 408 * 60000 } elseif ($Profile -ceq 'rehearsal') { 33 * 60000 } else { 393 * 60000 }
    exit ([NightOps.WindowsShiftHost]::Awake($start, $limitMs))
} catch {
    [Console]::Error.WriteLine($failure)
    exit 125
}
