# 截图工具：等待指定进程窗口出现，置前并截取窗口区域保存 PNG。
#
# 用法：
#   pwsh -File scripts/capture-window.ps1 -ProcessName comet-app -OutPath out/tauri-window.png [-WaitSeconds 120]
#   pwsh -File scripts/capture-window.ps1 -ProcessId 12345 -OutPath out/window.png   # 多实例时精确定位
#
# 说明：按「窗口矩形 + 屏幕拷贝」抓取，避免 PrintWindow 在 WebView2 硬件合成下出黑图。
# 前置：需要有可交互桌面会话（本机 GUI 环境）。

param(
    [string]$ProcessName = 'comet-app',
    [int]$ProcessId = 0,
    [Parameter(Mandatory = $true)][string]$OutPath,
    [int]$WaitSeconds = 90,
    [string]$TitleMatch = 'Comet'
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class Win32Shot
{
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attr, out RECT rect, int size);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
    [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);

    const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;

    /// 取 DWM 实际可见边框（排除 Win10/11 不可见的 resize 边框，避免截到底层桌面）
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

# PER_MONITOR_DPI_AWARE(2)：保证 GetWindowRect / CopyFromScreen 使用物理像素
try { [void][Win32Shot]::SetProcessDpiAwareness(2) } catch { }

Add-Type -AssemblyName System.Drawing

$deadline = (Get-Date).AddSeconds($WaitSeconds)
$proc = $null
while ((Get-Date) -lt $deadline) {
    if ($ProcessId -gt 0) {
        $proc = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue |
            Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } |
            Select-Object -First 1
    } else {
        $proc = Get-Process -Name $ProcessName -ErrorAction SilentlyContinue |
            Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } |
            Where-Object { -not $TitleMatch -or $_.MainWindowTitle -like "*$TitleMatch*" } |
            Select-Object -First 1
    }
    if ($proc) { break }
    Start-Sleep -Milliseconds 400
}
if (-not $proc) {
    Write-Error "窗口未出现：进程 [$ProcessName] 在 ${WaitSeconds}s 内没有可见主窗口"
    exit 2
}

$hwnd = $proc.MainWindowHandle
[void][Win32Shot]::ShowWindow($hwnd, 5)   # SW_SHOW
[void][Win32Shot]::SetForegroundWindow($hwnd)
Start-Sleep -Milliseconds 900

$rect = New-Object Win32Shot+RECT
$rect = [Win32Shot]::VisibleBounds($hwnd)

$width = $rect.Right - $rect.Left
$height = $rect.Bottom - $rect.Top
if ($width -le 0 -or $height -le 0) { Write-Error "窗口尺寸非法：${width}x${height}"; exit 4 }

$full = if ([System.IO.Path]::IsPathRooted($OutPath)) {
    [System.IO.Path]::GetFullPath($OutPath)
} else {
    [System.IO.Path]::GetFullPath((Join-Path (Get-Location) $OutPath))
}
$dir = Split-Path -Parent $full
if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }

$bmp = New-Object System.Drawing.Bitmap($width, $height)
# 1) 优先 PrintWindow（PW_RENDERFULLCONTENT=2）：被其他窗口遮挡也能取到自身内容
# 2) PrintWindow 返回纯色/空白（部分硬件合成后端如此）时，回落到屏幕拷贝
function Test-BlankBitmap {
    param([System.Drawing.Bitmap]$Bmp)
    $first = $Bmp.GetPixel(0, 0)
    $samples = @(
        @([int]($Bmp.Width / 2), [int]($Bmp.Height / 2)),
        @([int]($Bmp.Width / 4), [int]($Bmp.Height / 4)),
        @([int]($Bmp.Width * 3 / 4), [int]($Bmp.Height * 3 / 4)),
        @([int]($Bmp.Width / 2), [int]($Bmp.Height * 3 / 4))
    )
    foreach ($s in $samples) {
        $px = $Bmp.GetPixel($s[0], $s[1])
        if ($px.R -ne $first.R -or $px.G -ne $first.G -or $px.B -ne $first.B) { return $false }
    }
    return $true
}

$bmp = New-Object System.Drawing.Bitmap($width, $height)
$gfx = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $gfx.GetHdc()
$printed = $false
try {
    $printed = [Win32Shot]::PrintWindow($hwnd, $hdc, 2)
} finally {
    $gfx.ReleaseHdc($hdc)
}

$mode = 'printwindow'
if (-not $printed -or (Test-BlankBitmap -Bmp $bmp)) {
    $gfx.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $bmp.Size)
    $mode = 'screencopy'
}
$gfx.Dispose()
$bmp.Save($full, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()

"captured: $full (${width}x${height}) mode=$mode pid=$($proc.Id) title=[$($proc.MainWindowTitle)]"
exit 0
