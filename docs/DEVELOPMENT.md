# 开发指南

## 1. 环境准备

| 工具 | 要求 | 用途 |
|---|---|---|
| Windows | Windows 10 1809+ / Windows 11 x64 | 仅支持 Windows |
| Rust | 1.95+（edition 2024，MSVC 工具链） | 构建后端与测试 |
| Visual Studio Build Tools | 含 MSVC + Windows SDK | 编译 Rust 原生依赖 |
| Node.js | 18+ | 运行前端单测（项目无 npm 依赖） |
| WebView2 Runtime | Evergreen | 运行 Tauri 应用 |
| PowerShell 7 | 可选 | 运行 `scripts/` 下的 UI 自动化脚本 |
| Tauri CLI | 可选 | 仅在构建 NSIS 安装包时需要 |

项目使用 `.cargo/config.toml` 配置 Windows MSVC 目标静态 CRT（`+crt-static`），产物不依赖 VC++ Redistributable。默认依赖源为 crates.io；如果所在网络访问 crates.io 较慢，可显式使用仓库内的镜像配置：

```powershell
# 可选：使用阿里云或 rsproxy 镜像（仅本次命令生效）
cargo fetch --config .cargo/mirror-aliyun.toml
cargo build -p comet-app --release --config .cargo/mirror-aliyun.toml
# 或
cargo build -p comet-app --release --config .cargo/mirror-rsproxy.toml
```

## 2. 构建与运行

前端为原生 HTML/CSS/JS，没有 `npm install` 或打包步骤；`crates/comet-app/ui` 会在编译期嵌入可执行文件，因此修改 UI 后需要重新执行 Cargo 构建。

```powershell
# Debug 构建（保留调试钩子）
cargo build -p comet-app
# 运行：target\debug\comet-app.exe

# Release 便携构建
cargo build -p comet-app --release
# 产物：target\release\comet-app.exe
```

> 如需构建 NSIS 安装包，可安装 Tauri CLI 后使用 `cargo tauri build`（需要联网下载 NSIS/WiX/WebView2 bootstrapper；仓库默认 `tauri.conf.json` 已配置 `nsis` 与 `downloadBootstrapper`）。日常开发与便携版直接使用 `cargo build --release` 即可。

## 3. 测试

```powershell
# 前端语法检查（按需指定修改的文件）
node --check crates\comet-app\ui\js\main.js

# 前端纯逻辑 + 静态契约测试
node tests/frontend/run.mjs

# Rust 检查与测试
cargo check --all-targets
cargo test --workspace
cargo test -p comet-core
cargo test -p comet-app
```

- 前端测试不启动浏览器：纯函数测试直接加载 `ui/js` 模块，静态契约测试通过正则检查 HTML/CSS/JS/配置关键约束。修改结构、样式或关键函数名后，相关静态断言可能需要同步更新，但不要删除有效的回归保护。
- UI 自动化与截图脚本位于 `scripts/`（PowerShell，需要 Windows 桌面会话）：
  - `click-at.ps1`：客户端坐标点击；
  - `drag-at.ps1`：拖拽选择/操作（可选 `-Copy` 读取剪贴板）；
  - `capture-window.ps1`：窗口截图；
  - `smoke-window.ps1`：启动冒烟检查；
  - `gen_icon.py`：由 SVG 重新生成图标资源。
- 真实串口测试通常使用 com0com 虚拟串口对（如 `COM5 ↔ COM6`）；没有硬件时，核心逻辑由 Rust 单测和调试钩子覆盖。测试前确认目标 COM 口空闲，**不要终止用户正在运行的 Comet 进程**。

## 4. 调试钩子

调试钩子定义在 `crates/comet-app/src/devhooks.rs` 与 `commands.rs`/`hotplug.rs` 的 `#[cfg(debug_assertions)]` 分支中，**release 构建不生效**（`COMET_CONFIG` 除外，release 也可用于指定配置路径）。

| 环境变量 | 说明 |
|---|---|
| `COMET_CONFIG=<path>` | 强制使用指定配置文件，隔离用户 `%APPDATA%` 配置 |
| `COMET_DEBUG_LOG=<path>` | 写入前端/应用调试日志（`dev.log`/`dev.rects` 等） |
| `COMET_AUTOPEN=COM5` | 启动后自动打开端口 |
| `COMET_BAUD=2000000` | 配合 `COMET_AUTOPEN` 指定波特率，默认 115200 |
| `COMET_AUTOSEND="AT+GMR\r\n"` | 打开后自动发送一帧（支持 `\r` `\n` `\t` `\\` 转义） |
| `COMET_AUTOSEND_INTERVAL=1000` | 按间隔循环发送（用于联调） |
| `COMET_CYCLES=20` | open/close 循环压力测试 |
| `COMET_CYCLE_MS=500` | 上述循环间隔 |
| `COMET_AUTORX_FILE=<json>` | 通过 JSON 步骤脚本注入模拟 `rx://batch` 接收数据 |
| `COMET_TEST_OPEN_FILE=<path>` | 打开文件对话框直接返回路径 |
| `COMET_TEST_SAVE_PATH=<path>` | 保存路径对话框直接返回路径 |
| `COMET_TEST_PORTS_FILE=<path>` | 用文本文件模拟端口列表（每行 `port|vid|pid|serial|manufacturer|product|driver_path`） |
| `COMET_TEST_HOTPLUG_POLL_MS=250` | 加快热插拔轮询，用于自动化 |
| `COMET_STATS_LOG=<path>` | 每 5 秒追加统计 CSV |
| `COMET_PERF_ROWS` / `COMET_PERF_STEPS` | 启动 10 万行日志性能基准并显示结果浮层 |

示例（PowerShell）：

```powershell
$tmp = Join-Path $env:TEMP 'comet-dev'
New-Item -ItemType Directory -Force $tmp | Out-Null
$env:COMET_CONFIG = Join-Path $tmp 'config.toml'
$env:COMET_DEBUG_LOG = Join-Path $tmp 'debug.log'
Start-Process .\target\debug\comet-app.exe
```

## 5. 架构与代码导航

- 后端入口：`crates/comet-app/src/main.rs` → `engine.rs` / `commands.rs` / `events.rs` / `autosave.rs` / `hotplug.rs`。
- 内核：`crates/comet-core/src/{config,data,platform,serial}`；Windows API 主要在 `platform/win_serial.rs`。
- 前端入口：`crates/comet-app/ui/index.html` + `ui/js/main.js`；模块加载顺序见 `AGENTS.md`。
- 详细数据流、IPC 命令/事件与前端模块职责见 [`ARCHITECTURE.md`](ARCHITECTURE.md)。
- 配置字段与示例见 [`CONFIGURATION.md`](CONFIGURATION.md)。
- 联调工具（`comet-tools`）：
  - `serial_spike [PORT_A] [PORT_B]`：Windows 串口 I/O 冒烟；
  - `serial_send PORT <text|--hex HEX|--file PATH> [--count N] [--interval MS] [--chunk N]`；
  - `serial_recv PORT [--ms N] [--hex] [--until TEXT] [--max N]`；
  - `serial_flood PORT --baud ... --rate ... --seconds ...`：高吞吐灌流；
  - `timing_probe makefile|loop|file|cancel|cancel-all ...`：循环/文件发送精度与取消验收。

## 6. 修改代码时的注意事项

1. **前端无构建链**：不要新增 npm 依赖、打包步骤、CDN 或远程字体；图标用 `index.html` 的 SVG sprite。
2. **文案与样式**：新增用户可见文案同步更新 `i18n.js` 的 `zh`/`en`；颜色使用 `tokens.css` 变量。
3. **配置 schema**：保持严格当前版本，不保留旧配置兼容/迁移逻辑；修改字段时同步更新 `schema.rs`、默认值、文档、示例和测试。
4. **窗口几何**：统一物理像素，最小窗口 800×520；修改时同步 `tauri.conf.json`、`commands.rs` 的钳制/校验和测试。
5. **日志/终端**：日志虚拟列表的选区节点固定逻辑、DOM 行序和按需 rAF 不能破坏；终端保持本地 vendor xterm 文件与许可证。
6. **循环/重开**：串口参数变更重开端口后，循环发送通过 `sendpanel.onPortReopenStart` / `resumeLoopAfterReopen` 自动恢复；关闭/错误时清理状态。
7. **调试钩子**：仅 debug 构建启用；不要把调试环境变量逻辑带入 release。
8. **测试**：改动前端结构/CSS/文案后运行 `node tests/frontend/run.mjs`；改 Rust 后运行 `cargo test --workspace` 与 `cargo check --all-targets`。

## 7. 发布流程

1. 同步版本号：
   - `Cargo.toml` 的 `[workspace.package] version`
   - `crates/comet-app/tauri.conf.json` 的 `version` 与窗口 `title`
   - 如界面中存在 fallback 版本号（`main.js`、`diag.js`、`settings.js`、`i18n.js` 的 `app.title` 等）一并更新
2. 更新 `CHANGELOG.md` 与必要文档。
3. 运行测试：`node tests/frontend/run.mjs`、`cargo test --workspace`、`cargo check --all-targets`。
4. 构建便携版：`cargo build -p comet-app --release`，产物 `target\release\comet-app.exe`。
5. 若需要安装包，联网执行 `cargo tauri build`（NSIS），并验证安装/卸载与 WebView2 bootstrapper。
6. 记录发布包 SHA256 与已知限制；发布前确认未签名 exe 的 SmartScreen 提示说明已写清。
7. 提交并推送代码与 tag（如 `v1.0.0`），在 GitHub Releases 上传便携包/安装包并附 SHA256 与已知限制。
