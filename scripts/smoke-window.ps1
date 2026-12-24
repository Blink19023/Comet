# 冒烟测试：启动 exe → 等待主窗口 → 截取窗口 → 结束进程（单次调内完成，避免残留进程）。
#
# 用法：
#   pwsh -File scripts/smoke-window.ps1 -AppPath target\debug\comet-app.exe -OutPath out\smoke-window.png

param(
    [Parameter(Mandatory = $true)][string]$AppPath,
    [Parameter(Mandatory = $true)][string]$OutPath,
    [int]$WaitSeconds = 40,
    [int]$SettleMs = 1200
)

$ErrorActionPreference = 'Stop'

$exe = (Resolve-Path -LiteralPath $AppPath).Path

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class Win32Smoke
{
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attr, out RECT rect, int size);
    [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);

    const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;

    public static RECT VisibleBounds(IntPtr hWnd)
    {
        RECT r;
        if (DwmGetWindowAttribute(hWnd, DWMWA_EXTENDED_FRAME_BOUNDS, out r, System.Runtime.InteropServices.Marshal.SizeOf(typeof(RECT))) == 0)
            return r;
        RECT fallback;
        GetWindowRect(hWnd, out fallback);
        return fallback;
    }
}
'@

try { [void][Win32Smoke]::SetProcessDpiAwareness(2) } catch { }
Add-Type -AssemblyName System.Drawing

# 置顶后再截屏：避免本进程的控制台窗口压在应用窗口之上
$HWND_TOPMOST = [IntPtr](-1)
$HWND_NOTOPMOST = [IntPtr](-2)
$SWP_FLAGS = 0x0003 -bor 0x0040   # SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW

$proc = Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe) -PassThru
$hwnd = [IntPtr]::Zero
$title = ''

$deadline = (Get-Date).AddSeconds($WaitSeconds)
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 300
    $proc.Refresh()
    if ($proc.HasExited) {
        Write-Error "进程已退出（exit=$($proc.ExitCode)），未创建窗口"
        exit 2
    }
    if ($proc.MainWindowHandle -ne [IntPtr]::Zero) {
        $hwnd = $proc.MainWindowHandle
        $title = $proc.MainWindowTitle
        break
    }
}

if ($hwnd -eq [IntPtr]::Zero) {
    try { $proc.Kill() } catch { }
    Write-Error "在 ${WaitSeconds}s 内未检测到主窗口"
    exit 3
}

[void][Win32Smoke]::ShowWindow($hwnd, 5)
[void][Win32Smoke]::SetForegroundWindow($hwnd)
[void][Win32Smoke]::SetWindowPos($hwnd, $HWND_TOPMOST, 0, 0, 0, 0, $SWP_FLAGS)
Start-Sleep -Milliseconds $SettleMs
[void][Win32Smoke]::SetForegroundWindow($hwnd)
Start-Sleep -Milliseconds 400

$rect = New-Object Win32Smoke+RECT
$rect = [Win32Smoke]::VisibleBounds($hwnd)
$width = $rect.Right - $rect.Left
$height = $rect.Bottom - $rect.Top

$full = [System.IO.Path]::GetFullPath((Join-Path (Get-Location) $OutPath))
$dir = Split-Path -Parent $full
if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }

$bmp = New-Object System.Drawing.Bitmap($width, $height)
$gfx = [System.Drawing.Graphics]::FromImage($bmp)
$gfx.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $bmp.Size)
$gfx.Dispose()
$bmp.Save($full, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()

[void][Win32Smoke]::SetWindowPos($hwnd, $HWND_NOTOPMOST, 0, 0, 0, 0, $SWP_FLAGS)

$ws = [math]::Round($proc.WorkingSet64 / 1MB, 1)
try { $proc.CloseMainWindow() | Out-Null; if (-not $proc.WaitForExit(3000)) { $proc.Kill() } } catch { try { $proc.Kill() } catch { } }

"window: title=[$title] size=${width}x${height} pid=$($proc.Id) ws=${ws}MB"
"screenshot: $full"
exit 0
