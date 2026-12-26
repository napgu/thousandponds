# Only invoked after Playwright verifies the precise terminal request on
# the disposable NSIS test. Keep this file ASCII for Windows PowerShell.
param([int]$AppId, [string]$Product, [string]$Title)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'Disposable Windows runner required'
}
$proc = Get-Process -Id $AppId
if ($proc.Path -ne (Join-Path $env:LOCALAPPDATA "$Product\thousandponds.exe")) { throw 'Unexpected owner' }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ApiConfirmation {
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    public static extern IntPtr FindWindow(string className, string windowName);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
    public static bool Confirm(IntPtr h, int process) {
        uint pid;
        if (GetWindowThreadProcessId(h, out pid) == 0 || pid != process)
            throw new Exception("Unexpected dialog process");
        if (!IsWindowVisible(h) || !IsWindowEnabled(h)) return false;
        // TDM_CLICK_BUTTON. rfd 0.18 common-controls-v6 maps OkCancelCustom
        // to ID_CUSTOM_OK 1000 and ID_CUSTOM_CANCEL 1001.
        return PostMessage(h, 1126, new IntPtr(1000), IntPtr.Zero);
    }
}
'@
$until = [DateTime]::UtcNow.AddSeconds(15)
do {
  $dialog = [ApiConfirmation]::FindWindow('#32770', $Title)
  if ($dialog -ne [IntPtr]::Zero -and [ApiConfirmation]::Confirm($dialog, $proc.Id)) { exit 0 }
  Start-Sleep -Milliseconds 100
} while ([DateTime]::UtcNow -lt $until)
throw 'No active terminal confirmation on the installed process'
