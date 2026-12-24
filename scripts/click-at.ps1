# 在指定进程主窗口内按**客户区 CSS 坐标**点击（无头环境验证 UI 交互；DPI 自动折算）。
# 用法：pwsh -File scripts/click-at.ps1 -ProcessName comet-app -ClientX 258 -ClientY 93 [-WaitSeconds 15]
#      pwsh -File scripts/click-at.ps1 -ProcessId 12345 -ClientX 258 -ClientY 93   # 多实例时精确定位
# CSS 坐标来源：debug 构建启动后由 debug_log 输出 `RECTS {...}`（getBoundingClientRect 中心）。

param(
    [string]$ProcessName = 'comet-app',
    [int]$ProcessId = 0,
    [Parameter(Mandatory = $true)][double]$ClientX,
    [Parameter(Mandatory = $true)][double]$ClientY,
    [ValidateSet('left', 'right')][string]$Button = 'left',
    [int]$WaitSeconds = 15,
    [string]$TitleMatch = 'Comet'
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class Win32Click2
{
    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X, Y; }

    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT p);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
    [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);
}
'@

# PER_MONITOR_DPI_AWARE(2)：否则 ClientToScreen/SetCursorPos 会被 DPI 虚拟化，坐标错位
try { [void][Win32Click2]::SetProcessDpiAwareness(2) } catch { }

$deadline = (Get-Date).AddSeconds($WaitSeconds)
$proc = $null
while ((Get-Date) -lt $deadline) {
    if ($ProcessId -gt 0) {
        $proc = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue |
            Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } |
            Select-Object -First 1
    } else {
        $proc = Get-Process -Name $ProcessName -ErrorAction SilentlyContinue |
            Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero -and $_.MainWindowTitle -like "*$TitleMatch*" } |
            Select-Object -First 1
    }
    if ($proc) { break }
    Start-Sleep -Milliseconds 300
}
if (-not $proc) { Write-Error "窗口未出现：$ProcessName"; exit 2 }

$hwnd = $proc.MainWindowHandle
[void][Win32Click2]::ShowWindow($hwnd, 5)
[void][Win32Click2]::SetForegroundWindow($hwnd)
[void][Win32Click2]::SetWindowPos($hwnd, [IntPtr](-1), 0, 0, 0, 0, 0x0003 -bor 0x0040)  # TOPMOST
Start-Sleep -Milliseconds 700

$origin = New-Object Win32Click2+POINT
[void][Win32Click2]::ClientToScreen($hwnd, [ref]$origin)
$dpi = [Win32Click2]::GetDpiForWindow($hwnd)
if ($dpi -le 0) { $dpi = 96 }
$scale = $dpi / 96.0
$absX = $origin.X + [int][Math]::Round($ClientX * $scale)
$absY = $origin.Y + [int][Math]::Round($ClientY * $scale)

[void][Win32Click2]::SetCursorPos($absX, $absY)
Start-Sleep -Milliseconds 140
$downFlag = if ($Button -eq 'right') { 0x0008 } else { 0x0002 }
$upFlag = if ($Button -eq 'right') { 0x0010 } else { 0x0004 }
[Win32Click2]::mouse_event($downFlag, 0, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 60
[Win32Click2]::mouse_event($upFlag, 0, 0, 0, [UIntPtr]::Zero)

"clicked pid=$($proc.Id) css=($ClientX,$ClientY) button=$Button scale=$scale -> screen ($absX,$absY) hwnd=$hwnd"
exit 0
