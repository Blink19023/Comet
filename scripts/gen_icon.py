"""从 `icon.svg` 生成 Comet 应用图标。

源文件：crates/comet-app/icons/icon.svg（深色圆角底板 + 三色流线彗尾 + 发光彗核）
输出：
  crates/comet-app/icons/icon.ico        多尺寸 ICO（16/24/32/48/64/128/256，PNG 帧）
  crates/comet-app/icons/icon.png        512x512 透明圆角 PNG

使用 Edge/Chrome 无头模式按目标尺寸从矢量直接栅格化（小尺寸更清晰）。
用法：python scripts/gen_icon.py
"""

from __future__ import annotations

import shutil
import struct
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ICONS = ROOT / "crates" / "comet-app" / "icons"
SVG = ICONS / "icon.svg"
ICO_SIZES = [16, 24, 32, 48, 64, 128, 256]
PNG_SIZE = 512

BROWSER_CANDIDATES = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
]


def find_browser() -> str:
    for path in BROWSER_CANDIDATES:
        if Path(path).is_file():
            return path
    which = shutil.which("msedge") or shutil.which("chrome") or shutil.which("google-chrome")
    if which:
        return which
    raise SystemExit("未找到 Edge/Chrome，无法栅格化 icon.svg")


def make_render_html(tmp: Path) -> Path:
    html = tmp / "render.html"
    html.write_text(
        "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><style>"
        "html,body{margin:0;padding:0;background:transparent;overflow:hidden}"
        "img{display:block;width:100vw;height:100vh}"
        f"</style></head><body><img src=\"{SVG.as_uri()}\" alt=\"\"></body></html>",
        encoding="utf-8",
    )
    return html


def render_png(browser: str, html: Path, size: int, out: Path) -> bytes:
    subprocess.run(
        [
            browser,
            "--headless=new",
            "--disable-gpu",
            "--hide-scrollbars",
            "--allow-file-access-from-files",
            "--force-device-scale-factor=1",
            "--default-background-color=00000000",
            f"--window-size={size},{size}",
            f"--screenshot={out}",
            html.as_uri(),
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    if not out.is_file():
        raise SystemExit(f"渲染失败：{out}")
    return out.read_bytes()


def write_ico(path: Path, sizes: list[int], frames: list[bytes]) -> None:
    header = struct.pack("<HHH", 0, 1, len(sizes))
    entries = b""
    offset = 6 + 16 * len(sizes)
    for size, data in zip(sizes, frames):
        w = 0 if size >= 256 else size
        entries += struct.pack("<BBBBHHII", w, w, 0, 0, 1, 32, len(data), offset)
        offset += len(data)
    path.write_bytes(header + entries + b"".join(frames))


def main() -> None:
    if not SVG.is_file():
        raise SystemExit(f"缺少图标源文件：{SVG}")
    browser = find_browser()
    with tempfile.TemporaryDirectory(prefix="comet-icon-") as td:
        tmp = Path(td)
        html = make_render_html(tmp)
        frames = []
        for size in ICO_SIZES:
            frames.append(render_png(browser, html, size, tmp / f"icon-{size}.png"))
        png512 = render_png(browser, html, PNG_SIZE, tmp / f"icon-{PNG_SIZE}.png")
        (ICONS / "icon.png").write_bytes(png512)
        write_ico(ICONS / "icon.ico", ICO_SIZES, frames)

    print(f"written: {ICONS / 'icon.ico'} ({(ICONS / 'icon.ico').stat().st_size} bytes)")
    print(f"written: {ICONS / 'icon.png'} ({(ICONS / 'icon.png').stat().st_size} bytes)")


if __name__ == "__main__":
    main()
