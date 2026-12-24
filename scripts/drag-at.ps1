# 在指定进程主窗口内按**客户区 CSS 坐标**模拟鼠标拖选（无头环境验证原生文本选区；DPI 自动折算）。
# 用法：
#   pwsh -File scripts/drag-at.ps1 -ProcessId 12345 -FromX 16 -FromY 124 -ToX 320 -ToY 164 [-Copy]
#   pwsh -File scripts/drag-at.ps1 -ProcessName comet-app -FromX ... [-WaitSeconds 15] [-Steps 24] [-StepMs 18]
# 坐标来源：debug 构建布局固定（CSS 像素；.log-scroll padding-top 6 / 行高 20 / 行首 y=114+20*i，x 坐标按界面布局测量）。
# -Copy：拖选结束后向前台窗口发送 Ctrl+C（随后可用 Get-Clipboard -Raw 读取）。
# 注意：会把目标窗口置前（SetForegroundWindow + TOPMOST）——仅对自动化测试自己启动的实例使用。

param(
    [string]$ProcessName = 'comet-app',
    [int]$ProcessId = 0,
    [Parameter(Mandatory = $true)][double]$FromX,
    [Parameter(Mandatory = $true)][double]$FromY,
    [Parameter(Mandatory = $true)][double]$ToX,
    [Parameter(Mandatory = $true)][double]$ToY,
    [int]$Steps = 24,
    [int]$StepMs = 18,
    [int]$HoldMs = 90,
    [int]$WaitSeconds = 15,
    [string]$TitleMatch = 'Comet',
    [switch]$Copy
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class Win32Drag
{
    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X, Y; }

    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT p);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, uint dwData, UIntPtr dwExtraInfo);
    [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
    [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);
}
'@

# PER_MONITOR_DPI_AWARE(2)：否则 ClientToScreen/SetCursorPos 会被 DPI 虚拟化，坐标错位
try { [void][Win32Drag]::SetProcessDpiAwareness(2) } catch { }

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
[void][Win32Drag]::ShowWindow($hwnd, 5)
[void][Win32Drag]::SetForegroundWindow($hwnd)
[void][Win32Drag]::SetWindowPos($hwnd, [IntPtr](-1), 0, 0, 0, 0, 0x0003 -bor 0x0040)  # TOPMOST
Start-Sleep -Milliseconds 700

$origin = New-Object Win32Drag+POINT
[void][Win32Drag]::ClientToScreen($hwnd, [ref]$origin)
$dpi = [Win32Drag]::GetDpiForWindow($hwnd)
if ($dpi -le 0) { $dpi = 96 }
$scale = $dpi / 96.0

$fx = $origin.X + [int][Math]::Round($FromX * $scale)
$fy = $origin.Y + [int][Math]::Round($FromY * $scale)
$tx = $origin.X + [int][Math]::Round($ToX * $scale)
$ty = $origin.Y + [int][Math]::Round($ToY * $scale)

$MOUSEEVENTF_MOVE = [uint32]0x0001
$MOUSEEVENTF_LEFTDOWN = [uint32]0x0002
$MOUSEEVENTF_LEFTUP = [uint32]0x0004
$VK_CONTROL = [byte]0x11
$VK_C = [byte]0x43
$KEYEVENTF_KEYUP = [uint32]0x0002

# 先把指针放到起点，再按下
[void][Win32Drag]::SetCursorPos($fx, $fy)
Start-Sleep -Milliseconds 160
[Win32Drag]::mouse_event($MOUSEEVENTF_MOVE, 0, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 120
[Win32Drag]::mouse_event($MOUSEEVENTF_LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 110

for ($i = 1; $i -le $Steps; $i++) {
    $t = $i / [double]$Steps
    $x = [int][Math]::Round($fx + ($tx - $fx) * $t)
    $y = [int][Math]::Round($fy + ($ty - $fy) * $t)
    [void][Win32Drag]::SetCursorPos($x, $y)
    [Win32Drag]::mouse_event($MOUSEEVENTF_MOVE, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds $StepMs
}
Start-Sleep -Milliseconds $HoldMs
[Win32Drag]::mouse_event($MOUSEEVENTF_LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 180

$copied = $false
if ($Copy) {
    [Win32Drag]::keybd_event($VK_CONTROL, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 40
    [Win32Drag]::keybd_event($VK_C, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 50
    [Win32Drag]::keybd_event($VK_C, 0, $KEYEVENTF_KEYUP, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 30
    [Win32Drag]::keybd_event($VK_CONTROL, 0, $KEYEVENTF_KEYUP, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 280
    $copied = $true
}

"dragged pid=$($proc.Id) from=($FromX,$FromY) screen=($fx,$fy) to=($ToX,$ToY) screen=($tx,$ty) steps=$Steps copy=$copied"
exit 0
