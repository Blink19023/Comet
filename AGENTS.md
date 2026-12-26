# AGENTS.md — Comet 工程 Agent 指南

本文件面向参与 Comet 开发的 AI 编程 Agent（Codex、Claude Code、Cursor、Copilot 等），用于在最少上下文下快速理解项目结构、约束、测试方式和高风险区域。开始修改前请先读完本文件，并按需查阅 `docs/` 下的详细文档。

## 1. 项目速览

- **产品**：Comet 串口助手，Windows 10/11 x64 桌面应用，串口调试与数据收发工具。
- **架构**：Rust 内核（`comet-core`）+ Tauri 2 桌面壳（`comet-app`）+ 原生 HTML/CSS/JS 前端（无构建链、无 npm 依赖、资源编译期内嵌）+ 联调工具（`comet-tools`）。
- **平台**：当前仅 Windows x64（Windows 串口 API / `windows-sys` / WebView2）；不要假设 Linux/macOS 可运行。
- **配置**：TOML 严格匹配当前 `AppConfig` schema；**不保留旧配置兼容/迁移逻辑**，不要主动添加 `serde(default)`、版本迁移或兼容分支，除非用户明确要求。
- **版本**：当前版本号 `1.1.0`（`Cargo.toml` workspace、`crates/comet-app/tauri.conf.json` 等）。
- **当前文档入口**：
  - 用户/开源首页：`README.md`
  - 使用：`docs/USAGE.md`
  - 配置：`docs/CONFIGURATION.md`
  - 架构：`docs/ARCHITECTURE.md`
  - 开发/测试：`docs/DEVELOPMENT.md`
  - 贡献：`CONTRIBUTING.md` / `CHANGELOG.md`

## 2. 必须遵守的工程约束

1. **不要引入前端构建链或第三方运行时资源**
   - 不引入 npm 依赖、打包器、CDN、Google Fonts、远程图标或运行时外部请求。
   - 图标使用 `crates/comet-app/ui/index.html` 内联 SVG sprite（`<symbol id="i-...">`），不要使用 emoji。
   - 终端 xterm.js 已 vendored 至 `crates/comet-app/ui/vendor/`，保留 `xterm.LICENSE.txt`。

2. **前端模块约定**
   - 前端是全局 IIFE 模块，挂载到 `window.Comet`；不写 ES module/import。
   - 加载顺序由 `index.html` 的 `<script>` 顺序决定：`i18n` → `format` → `packet` → `logview` → `state` → `reconnect` → `terminal` → `ipc` → `ui` → `quicktoml` → `quickpanel` → `sendutil` → `sendpanel` → `diag` → `settings` → `portinfo` → `selectmenu` → `main`。新增脚本必须同步顺序并确认依赖可用。
   - 前端资源在编译时嵌入 exe：修改 `crates/comet-app/ui/` 后必须重新 `cargo build -p comet-app`（或 release）才能看到效果。

3. **样式与主题**
   - 颜色、圆角、阴影等视觉变量集中在 `ui/css/tokens.css`，组件样式使用 CSS 变量，避免硬编码颜色（现有 tokens 以深/浅主题覆盖为准）。
   - 布局骨架在 `ui/css/layout.css`；通用组件在 `components.css`；发送区 `send.css`；快捷面板 `quick.css`；设置 `settings.css`；诊断 `diag.css`。
   - 最小窗口 **800×520**（`tauri.conf.json` 与 `commands.rs::clamp_window_size`）；窗口几何保存/恢复统一使用**物理像素**，恢复前按当前显示器工作区校验，不可达时回退主屏居中。
   - 工具栏自适应紧凑由 `main.js` 实测空间决定（`ResizeObserver` + rAF + 4px 滞回）：
     - 1 级：隐藏“自动重连”文字；
     - 2 级：隐藏参数标签；
     - 3 级：隐藏独立端口信息/控制按钮，显示“端口更多”菜单；隐藏四个参数下拉，显示“参数更多”菜单；
     - “端口更多”在刷新按钮右侧，“参数更多”在波特率右侧。不要改回固定宽度媒体查询提前隐藏。

4. **国际化（i18n）**
   - 所有面向用户文案走 `ui/js/i18n.js`，`zh` / `en` 同步维护；HTML 用 `data-i18n` / `data-i18n-title` / `data-i18n-aria` / `data-i18n-placeholder`。
   - 不要把中英文文案写死在 JS/HTML 中（动态错误上下文除外，错误码映射在 i18n/errors 中）。
   - 按钮、菜单、提示、tooltip 均应有 `aria-label` 或 `title`（按现有模式）。

5. **自定义下拉框（`ui/js/selectmenu.js`）**
   - 保留原生 `<select>` 作为值和 `change` 事件源；不要改成自定义 div 控件。
   - 点击 `<select>` 或关联 `<label for="...">` 文字都应打开统一的自定义 `.select-menu` 弹层，阻止原生下拉。
   - 滚动监听只关闭“滚动目标包含当前 select”或窗口/文档滚动的情况；**无关区域滚动（如日志区自动滚动）不得关闭下拉菜单**。
   - 菜单内选择控件（参数更多菜单）要允许与全局 `select-menu` 交互，不能因 document click 立即关闭父菜单。

6. **日志虚拟列表（`ui/js/logview.js`）**
   - 固定行高虚拟列表，行节点使用绝对定位 + `top`；`render()` 只更新可见行和必要的选中行节点。
   - 原生选区覆盖的行节点在滚动时必须保持 DOM 节点与文本不变（`_selectionPins()` / `_pinnedKey`），保证选区固定在原选中行，不随节点复用漂移。
   - 保持 DOM 顺序与行号一致（徽标 → 时间戳 → 正文），以维持原生复制顺序。
   - 空闲时不要保留常驻 rAF；渲染按需调度。
   - 显示行必须按需构建（`entries` 保存 `_startRow`/`rowCount`，通过 `_rowAt` 取行）；不要恢复常驻全量 `rows` 数组或每行文本；`DISPLAY_MAX_ROWS` 显示行限额与终端 `HIDDEN_TAIL_MAX_BYTES` 隐藏尾部保护不能移除，否则高速短行流会再次把 WebView 内存推到 GB 级。

7. **发送与循环生命周期（`ui/js/sendpanel.js` + `ui/js/main.js`）**
   - 循环发送状态以 `activeLoopId` / 循环 `loop://tick` 事件为准；按钮 `is-running` 状态与 `store.state.loops` 同步。
   - 串口参数变更触发 `doReopen` 自动重开端口时，旧会话的循环任务会结束；当前实现会捕获 `activeLoopSpec`，在重开成功后自动在新会话恢复循环（`onPortReopenStart` → `resumeLoopAfterReopen`），并处理有限次数剩余计数与取消。
   - 关闭/错误/重开失败时必须清理循环与文件状态（`resetTransferState` / `cancelLoopRestart`）。
   - 循环次数输入框 `0` 表示无限循环；悬停提示由 i18n `send.loopCountTitle` 提供。
   - 清空接收区按钮不再二次确认；`Ctrl+K` 同样直接清空（终端页清屏沿用 `terminal.clear()`）。

8. **自定义标题栏与窗口**
   - `decorations:false`，自绘标题栏在 `index.html`；主题/语言按钮在标题栏右侧，顺序为：语言 → 主题 → 置顶 → 最小化 → 最大化 → 关闭。
   - 标题栏拖动、双击最大化/还原、按钮点击不触发拖动依赖 `titlebar-drag` 与按钮分离；不要把操作按钮放进 `#titlebar-drag`。
   - 启动时窗口先 `visible:false` 隐藏创建，Rust 预定位后前端就绪调用 `show_main_window`；保留 4 秒兜底显示逻辑。

9. **Rust/Windows 边界**
   - 串口底层 Windows API 和 `unsafe` 主要集中在 `crates/comet-core/src/platform/win_serial.rs`；上层不要直接散落 `windows-sys` 调用。
   - 串口读写使用重叠 I/O 和独立 reader/writer/scheduler 线程；发送队列容量 1024；RX chunk 队列容量 1024；事件泵按 16ms / 64KB 批次聚合，批次上限 8MB，超出计入 `pump_dropped_*`。
   - 所有 Tauri 命令返回 `ApiResult<T>`，错误结构 `{ code, os_code?, context? }` 由 `crates/comet-app/src/error.rs` 统一映射；前端 `ipc.js` 统一包装。
   - 新增命令必须同步：`commands.rs` 实现、`main.rs` 的 `invoke_handler`、`ui/js/ipc.js` 包装和调用点；必要时补充契约测试与文档。
   - 配置加载/保存：路径优先级见 `docs/CONFIGURATION.md`；保存使用临时文件 + rename 原子替换；解析失败时复制 `.toml.bak` 并回退默认值。不要添加兼容迁移，除非任务明确要求。

10. **测试与调试**
    - 前端改动至少运行 `node tests/frontend/run.mjs`（纯逻辑 + 正则静态契约）。修改结构/CSS/文案时，相关静态断言可能需要同步更新，但不要删除对行为的有效保护。
    - Rust 改动运行 `cargo test --workspace` / `cargo test -p comet-core` / `cargo test -p comet-app` 与 `cargo check --all-targets`。
    - 修改 UI 后如需实机验证，可在 Windows 桌面用 `scripts/` 脚本；不要 kill 用户正在运行的 Comet 实例；测试使用独立 `COMET_CONFIG` / `COMET_DEBUG_LOG` 与临时目录。
    - `devhooks.rs` 和环境变量钩子只在 debug 构建生效（`COMET_CONFIG` 配置路径覆盖例外，release 也可用）。不要把测试钩子暴露到 release。

11. **代码与提交风格**
    - 保持改动小而聚焦；遵循周边命名与注释风格（注释以中文为主，代码标识/协议字段为英文）。
    - 提交信息使用 Conventional Commits 风格，例如 `feat(ui): ...`、`fix(log): ...`、`docs: ...`，正文简洁说明动机/影响。
    - 不要格式化无关文件，不要提交 `target/`、临时日志或本机配置。
    - 文档更新：用户可见行为、配置字段、命令/事件、开发流程变化时同步更新 `README.md`、`docs/` 和 `AGENTS.md`（必要时 `CHANGELOG.md`）。

## 3. 仓库地图

| 路径 | 职责 |
|---|---|
| `crates/comet-core/src/config/` | 严格 TOML schema、配置路径解析、加载/原子保存、`.bak` 备份 |
| `crates/comet-core/src/data/checksum.rs` | Sum8 / CRC16 / CRC32（Rocksoft 参数模型） |
| `crates/comet-core/src/platform/win_serial.rs` | Windows 重叠 I/O 串口、DCB 参数、DTR/RTS/BREAK/Purge、错误统计 |
| `crates/comet-core/src/platform/ports.rs` | 端口枚举、驱动路径（SetupAPI） |
| `crates/comet-core/src/platform/hotplug.rs` | message-only 窗口 + `RegisterDeviceNotificationW` + 防抖/轮询兜底 |
| `crates/comet-core/src/serial/session.rs` | 会话生命周期、reader/writer 线程、队列、统计、循环/文件发送 API |
| `crates/comet-core/src/serial/scheduler.rs` | 循环发送高精度调度、文件/循环策略、时间精度统计 |
| `crates/comet-app/src/main.rs` | Tauri 启动、窗口预定位、命令注册、退出清理 |
| `crates/comet-app/src/engine.rs` | Engine 状态、打开/关闭会话、统计快照、配置快照 |
| `crates/comet-app/src/events.rs` | Event Pump：RX 批处理、TX 回显、统计/错误/循环/文件事件 |
| `crates/comet-app/src/commands.rs` | Tauri 命令、窗口几何/监控校验、文件对话框/保存、调试命令 |
| `crates/comet-app/src/autosave.rs` | 原始 RX 自动保存写线程（64KB 缓冲、≤1s flush、2GB 分卷） |
| `crates/comet-app/src/hotplug.rs` | 端口监听事件与移除处理 |
| `crates/comet-app/src/devhooks.rs` | debug-only 自动打开/自动注入/模拟端口等钩子 |
| `crates/comet-app/ui/index.html` | 单页 DOM、内联 SVG sprite、脚本/样式加载顺序 |
| `crates/comet-app/ui/js/main.js` | 启动/状态订阅、工具栏、标题栏、窗口、布局、配置应用、日志/终端/设置协调 |
| `crates/comet-app/ui/js/sendpanel.js` | 发送区、校验、循环、文件发送、历史、快捷键、循环重开恢复 |
| `crates/comet-app/ui/js/logview.js` | 虚拟日志列表、分包结果显示、选区固定、导出文本 |
| `crates/comet-app/ui/js/terminal.js` | xterm.js 初始化、主题/字号、键盘透传、流式解码 |
| `crates/comet-app/ui/js/selectmenu.js` | 原生 select 的统一自定义弹层（含 label 点击） |
| `crates/comet-app/ui/js/quickpanel.js` / `quicktoml.js` | 快捷发送分组/按钮编辑、拖拽排序、右键菜单、TOML 导入导出 |
| `crates/comet-app/ui/js/settings.js` / `portinfo.js` / `diag.js` / `reconnect.js` / `ui.js` | 设置/端口详情/诊断/自动重连/模态与 Toast |
| `crates/comet-app/ui/css/tokens.css` | 主题颜色/尺寸变量 |
| `tests/frontend/run.mjs` | 前端纯函数测试 + 静态契约测试（无浏览器） |
| `scripts/` | PowerShell UI 自动化/截图/冒烟脚本（Windows） |
| `crates/comet-tools/src/bin/` | 串口联调与基准工具 |

## 4. 常用命令

```powershell
# 前端语法与单测
node --check crates\comet-app\ui\js\sendpanel.js
node tests/frontend/run.mjs

# Rust 检查/测试
cargo check --all-targets
cargo test --workspace
cargo test -p comet-core
cargo test -p comet-app

# Debug / Release 便携构建
cargo build -p comet-app
cargo build -p comet-app --release
# 产物：target\debug\comet-app.exe / target\release\comet-app.exe

# 联调工具
cargo run -p comet-tools --bin serial_recv -- COM8 --ms 1000
cargo run -p comet-tools --bin timing_probe -- loop --tx COM5 --rx COM6 --interval 100 --count 1000
```

- `.cargo/config.toml` 默认使用 crates.io 并启用 `+crt-static`；国内网络可显式使用 `.cargo/mirror-aliyun.toml` / `.cargo/mirror-rsproxy.toml`。
- 详细构建、调试钩子与发布流程见 `docs/DEVELOPMENT.md`。

## 5. 关键数据流

```text
前端 main.js / sendpanel.js / quickpanel.js
        │ Comet.ipc (ui/js/ipc.js)
        ▼
Tauri commands (crates/comet-app/src/commands.rs)
        │ Engine (engine.rs)
        ▼
comet-core Session (serial/session.rs)
  ├─ reader 线程  ──chunk channel(1024)──▶ Event Pump (events.rs) ──rx://batch──▶ WebView
  ├─ writer 线程  ◀──send queue(1024)───  commands send/loop/file
  └─ scheduler 线程（循环高精度定时、跳拍统计）
Event Pump ── tx://echo / port://state / stats://tick / error://event / loop://tick / file://progress ──▶ 前端 store
```

- 前端 `state.js` 是单一状态源（config/ports/conn/stats/loops/fileSend/reconnect/autosave/events），变更通过 `store.subscribe(kind)` 驱动各模块重绘。
- `main.js` 负责配置同步、窗口/布局、工具栏、事件订阅、reopen/重连协调；子模块通过 `window.Comet.*` 暴露 API，不直接互相调用内部函数（除非已有模式）。
- 所有原始 RX 字节同时保留给日志/终端/自动保存；日志文本按当前接收编码解码，终端也按当前接收编码流式解码。

## 6. 常见任务指引

### 修改工具栏控件
1. 先读 `index.html` 工具栏结构、`components.css`、`main.js` 中 `renderConn` / `bindToolbar` / `updateToolbarCompact` / `renderPortCtl`。
2. 保持响应式：默认桌面宽度完整展示；宽度不足时按现有 3 级规则收起，不要回到固定 `@media` 隐藏。
3. 端口相关控件放在 `#port-group`，参数控件放在 `#params-group`；隐藏状态由 `.toolbar.tb-compact-*` 控制。
4. 自定义下拉必须保留原生 `<select>` 与 `data-i18n-*`；修改后运行前端测试并检查 800×520 紧凑布局。

### 修改发送区 / 循环 / 文件发送
1. 读 `sendpanel.js` 的状态机（`activeLoopId`、`activeLoopSpec`、`pendingLoopRestart`、`loopRestartInFlight`）和 `main.js` 的 `doReopen/finishOpen/resetTransferState`。
2. 不要在端口重开时直接无条件清空循环 UI 导致按钮状态不一致；保持 `onPortReopenStart` → `resumeLoopAfterReopen` 语义。
3. 循环次数 `0` 表示无限；无效输入失焦/回车恢复上次合法值；计数/间隔提示与禁用状态保持同步。
4. 新增/修改校验算法时同时检查 `comet-core/src/data/checksum.rs`、`sendutil.js`、设置弹窗和前端测试。

### 修改日志 / 终端
1. 日志虚拟列表不要破坏绝对定位 + `top` 布局、选区节点固定、按需 rAF。
2. 终端保留 xterm vendor 文件与许可证，不发外部请求；键盘输入按 UTF-8 原始字节直发，不追加新行/校验；日志与终端共享原始字节流。
3. 接收编码变更只影响新接收数据的流式解码；发送/键盘输入保持 UTF-8。

### 修改配置/窗口
1. 配置 schema 字段变更同步更新 `schema.rs`、默认值、`docs/CONFIGURATION.md`、必要时测试；不添加旧配置兼容逻辑。
2. 窗口几何单位是物理像素；最小尺寸同时更新 `tauri.conf.json`、`commands.rs` 钳制、文档与旧默认说明。
3. 保存配置走原子写；加载失败保留 `.toml.bak` 并上报 warning。

### 添加 IPC 命令/事件
1. `comet-app/src/commands.rs` 实现命令并映射 `ApiError`；
2. `comet-app/src/main.rs` 的 `invoke_handler` 注册；
3. `ui/js/ipc.js` 添加封装；
4. 后端 emit 事件时同步前端 `ipc.on(...)` 与 store 更新；
5. 更新 `docs/ARCHITECTURE.md` / 测试契约。

## 7. 调试钩子（debug 构建生效，release 不生效）

| 环境变量 | 用途 |
|---|---|
| `COMET_CONFIG=<path>` | 覆盖配置路径（release 也可用） |
| `COMET_DEBUG_LOG=<path>` | 前端/应用调试日志追加写入 |
| `COMET_AUTOPEN=COM5` / `COMET_BAUD=...` | 启动自动打开端口及波特率 |
| `COMET_AUTOSEND="..."` / `COMET_AUTOSEND_INTERVAL` | 自动发送/循环发送 |
| `COMET_CYCLES=N` / `COMET_CYCLE_MS=...` | open/close 压力循环 |
| `COMET_AUTORX_FILE=<json>` | 注入模拟 `rx://batch` 数据（JSON 步骤） |
| `COMET_TEST_OPEN_FILE=<path>` | 文件对话框返回测试路径 |
| `COMET_TEST_SAVE_PATH=<path>` | 保存对话框返回测试路径 |
| `COMET_TEST_PORTS_FILE=<path>` | 模拟端口列表（`port|vid|pid|serial|manufacturer|product|driver_path`） |
| `COMET_TEST_HOTPLUG_POLL_MS=250` | 加快热插拔轮询 |
| `COMET_STATS_LOG=<path>` | 每 5s 追加统计 CSV |
| `COMET_PERF_ROWS` / `COMET_PERF_STEPS` | 触发 10 万行性能基准 |

## 8. 验证清单（提交前）

- [ ] 前端 `node tests/frontend/run.mjs` 通过（当前基线 375 项，新增测试后数量可增加）。
- [ ] Rust `cargo test --workspace` / `cargo check --all-targets` 通过（当前 app 15 / core 17 左右）。
- [ ] 修改 UI 后重新构建 debug/release（`cargo build -p comet-app [--release]`）。
- [ ] 新增/修改文案已同步 zh/en。
- [ ] 配置/协议/行为变化已更新对应文档（`docs/`、`CHANGELOG.md`、必要时本文件）。
- [ ] 未引入前端构建链、外部资源、无关格式化或测试钩子泄漏到 release。
- [ ] 未破坏窗口最小 800×520、自适应紧凑工具栏、日志选区固定、循环重开恢复等既有契约。
