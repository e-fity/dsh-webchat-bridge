/**
 * Windows-only window decoration: mark the dedicated browser window as a
 * tool window so it disappears from the taskbar (and its hover preview) while
 * keeping the browser itself a normal, visible Chrome window parked off-screen.
 *
 * A truly hidden window made the chat pages treat the tab as hidden and stall
 * their streaming answers, so we only change the taskbar presence.
 */
import { execFile } from 'node:child_process'

const SCRIPT = (pid) => `
$ProcessId = ${Number(pid)}
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class WinTaskbarBridge {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr h, int n);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] public static extern IntPtr SetWindowLongPtr(IntPtr h, int n, IntPtr v);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
}
"@
$script:result = @()
$callback = [WinTaskbarBridge+EnumProc]{
  param([IntPtr]$h, [IntPtr]$l)
  $p = [uint32]0
  [void][WinTaskbarBridge]::GetWindowThreadProcessId($h, [ref]$p)
  if ($p -ne [uint32]$ProcessId) { return $true }
  $sb = New-Object System.Text.StringBuilder 512
  [void][WinTaskbarBridge]::GetWindowText($h, $sb, 512)
  $title = $sb.ToString()
  if ($title.Length -gt 0 -and $title -notmatch 'IME') {
    $ex = [int64][WinTaskbarBridge]::GetWindowLongPtr($h, -20)
    if (($ex -band 0x80) -eq 0) {
      $ex = ($ex -bor 0x80) -band (-bnot 0x40000)
      [void][WinTaskbarBridge]::SetWindowLongPtr($h, -20, [IntPtr]$ex)
      [void][WinTaskbarBridge]::SetWindowPos($h, [IntPtr]::Zero, 0, 0, 0, 0, 0x37)
    }
    $script:result += 'ok'
  }
  return $true
}
[void][WinTaskbarBridge]::EnumWindows($callback, [IntPtr]::Zero)
if ($script:result.Count -gt 0) { 'ok' } else { 'no-window' }
`

/**
 * Hide the browser's taskbar button. Best effort: resolves true when a window
 * of that process was found and decorated.
 *
 * @param {number} pid browser process id (from CDP SystemInfo.getProcessInfo).
 * @returns {Promise<boolean>}
 */
export function hideFromTaskbar(pid) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32' || typeof pid !== 'number' || !Number.isFinite(pid)) {
      resolve(false)
      return
    }
    const encoded = Buffer.from(SCRIPT(pid), 'utf16le').toString('base64')
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { timeout: 20000, windowsHide: true },
      (error, stdout) => resolve(!error && /ok/.test(String(stdout))),
    )
  })
}
