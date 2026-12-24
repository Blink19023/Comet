# Comet 串口助手

> Windows 桌面串口调试工具：Rust 内核 + Tauri 2 + 原生 HTML/CSS/JS 前端，单 exe 便携运行。

Comet 是一个面向 Windows 10/11 的串口调试与数据收发工具，提供虚拟化日志视图、xterm 终端、校验发送、高精度循环发送、文件发送、快捷命令面板、自动重新连接和诊断面板。项目采用 Rust 内核与 Tauri 2 桌面外壳，前端资源直接内嵌进可执行文件，不需要 Node.js 构建链或运行时外部请求。

## 功能特性

- **串口管理**：端口枚举与详情（含驱动路径）、DTR/RTS/BREAK/Purge 控制、端口热插拔监听、断线自动重连、串口参数变更后自动重开端口。
- **日志接收**：虚拟列表（大流量下保持固定 DOM 行数）、按行/固定时间窗分包、时间戳、UTF-8 / GBK / ISO-8859-1 流式解码、文本/HEX 视图、自动换行、暂停/继续、清空、复制、TXT/BIN 导出、原始 RX 自动保存（≤1 秒刷盘、2 GB 分卷）。
- **终端视图**：本地 vendored xterm.js 5.3.0，支持键盘透传、ANSI 主题、2000 行回滚、复制全部/清屏、字号设置；日志与终端共享同一原始字节流。
- **发送能力**：
  - 文本/HEX 编辑、4 档行尾、Sum8 / CRC16 / CRC32 校验（支持自定义参数与实时预览）；
  - 循环发送（高精度定时、跳拍统计、次数 `0` 表示无限循环）；
  - 文件流式发送（进度、暂停、取消、4KB 分块）；
  - 发送历史、HEX 预览、本地回显、快捷发送面板（分组、拖拽/右键编辑、TOML 导入导出；按钮行尾独立配置为无 / LF / CRLF / CR，默认 CRLF）。
- **界面与交互**：
  - 自绘无边框标题栏：主题、语言、置顶、最小化/最大化/关闭；
  - 中英文双语（zh/en），深色/浅色/跟随系统主题；
  - 工具栏按实际可用宽度自适应紧凑，最小窗口 800×520；
  - 可拖拽布局：快捷面板、诊断面板、发送区高度，窗口位置/尺寸按物理像素记忆并校验多显示器工作区；
  - 发送区快捷键提示可点击切换 `Ctrl+Enter` / `Enter` 发送模式。
- **诊断与可观测性**：接收/发送字节、驱动溢出、程序丢弃、发送队列水位、UI 帧 P99、循环跳过计数、最近事件、循环任务列表与取消、复制诊断信息。
- **配置**：严格 TOML 配置，支持便携模式与 `%APPDATA%`，原子写入，配置损坏时自动备份为 `.bak` 并恢复默认值。

## 技术栈

| 层 | 技术 |
|---|---|
| 内核 | Rust 2024 edition，`windows-sys` 重叠 I/O，`crossbeam-channel`，`serde` + `toml` |
| 桌面壳 | Tauri 2（WebView2） |
| 前端 | 原生 HTML / CSS / JavaScript（无打包器、无 npm 依赖） |
| 终端 | xterm.js 5.3.0（本地 vendor，MIT） |
| 测试 | Node.js 前端单测 + Rust 单元测试 + PowerShell UI 自动化脚本（Windows） |

## 系统要求

- **运行**：Windows 10 1809+ / Windows 11 x64，系统 WebView2 Runtime（Windows 11 通常自带；Windows 10 缺失时需安装 Microsoft Edge WebView2 Evergreen Runtime）。
- **构建**：Rust 1.95+（MSVC 工具链），Windows C++ 构建工具；运行前端单测需要 Node.js；构建 NSIS 安装包可选安装 Tauri CLI。
- 当前仅支持 Windows x64，依赖 Windows 串口 API。

## 快速开始

### 直接运行

从源码构建便携版可执行文件：

```powershell
git clone https://github.com/Blink19023/Comet.git
cd Comet
cargo build -p comet-app --release
# 产物：target\release\comet-app.exe
```

将 `comet-app.exe` 放到可写目录双击运行即可。首次启动会自动生成默认配置；无需安装器，也不依赖 VC++ Redistributable（使用静态 CRT）。

如果 GitHub Releases 提供了预编译便携包，请下载对应版本并核对页面公布的 SHA256。

### 运行测试

```powershell
# 前端纯逻辑与静态契约单测
node tests/frontend/run.mjs

# Rust 测试与全目标检查
cargo test --workspace
cargo check --all-targets
```

> 前端资源在编译时嵌入可执行文件；修改 `crates/comet-app/ui/` 后需要重新构建才能生效。

## 文档

- [使用指南](docs/USAGE.md)：功能说明、快捷键、诊断指标与已知限制
- [配置参考](docs/CONFIGURATION.md)：配置路径、TOML 字段与示例
- [架构说明](docs/ARCHITECTURE.md)：线程模型、IPC、模块职责与前端架构
- [开发指南](docs/DEVELOPMENT.md)：构建、测试、调试钩子、自动化与发布流程
- [贡献指南](CONTRIBUTING.md)
- [变更记录](CHANGELOG.md)
- [Agent 工程指南](AGENTS.md)：面向 AI 编程 Agent 的项目地图、约束与工作流
- [文档索引](docs/README.md)

## 项目结构

```text
Comet/
├─ crates/
│  ├─ comet-core/     Rust 内核：严格配置、校验算法、Windows 串口 I/O、会话/调度/文件发送
│  ├─ comet-app/      Tauri 2 应用：Engine、事件泵、IPC、自启动/热插拔/自动保存、ui/ 前端
│  └─ comet-tools/    联调与基准工具：serial_spike/send/recv/flood、timing_probe
├─ tests/frontend/    前端纯逻辑与静态契约测试（Node.js）
├─ scripts/           Windows UI 自动化辅助脚本（点击/拖拽/截图/冒烟）
├─ docs/              用户、开发、架构、配置文档
├─ AGENTS.md          AI Agent 快速上手与工程约束
├─ CONTRIBUTING.md    贡献指南
└─ CHANGELOG.md       版本变更记录
```

## 已知限制

- 仅支持 Windows 10/11 x64。
- 终端视图使用 xterm.js，不支持备用屏（alternate screen）和鼠标上报；复杂全屏 TUI 可能显示异常。终端接收数据按当前接收编码解码，键盘输入按 UTF-8 原始字节直发。
- 未做代码签名，Windows SmartScreen 可能提示未知发布者；自动更新尚未实现。
- 发送区界面字体下拉目前为展示占位，接收区/终端字体与字号可正常配置。
- 不做单实例锁；多个实例共用同一配置文件时按后写覆盖。

## 许可证与第三方

- 项目代码采用 **MIT OR Apache-2.0** 双许可，详见 [LICENSE-MIT](LICENSE-MIT) 与 [LICENSE-APACHE](LICENSE-APACHE)。
- 前端终端组件使用 [xterm.js 5.3.0](https://github.com/xtermjs/xterm.js)（MIT），许可证原文见 [`crates/comet-app/ui/vendor/xterm.LICENSE.txt`](crates/comet-app/ui/vendor/xterm.LICENSE.txt)。
- 其余 Rust 依赖及其许可证可通过 `cargo tree` / `Cargo.lock` 查看。

## 贡献与 AI Agent 开发

欢迎提交 Issue 和 Pull Request。开始之前建议阅读：

- [CONTRIBUTING.md](CONTRIBUTING.md)：提交规范、测试要求与代码约定；
- [AGENTS.md](AGENTS.md)：如果使用 AI Agent 工具（Codex、Claude Code、Cursor 等）参与开发，请先让 Agent 阅读该文件。

项目大量使用 AI Agent 辅助开发，架构约束、严格配置策略、无构建链前端和调试钩子等约定均记录在 `AGENTS.md` 与 `docs/` 中。
