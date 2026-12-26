# 架构说明

Comet 由 Rust 内核、Tauri 2 桌面外壳和原生前端三部分组成。本文档描述各层职责、线程模型、IPC 事件、配置流转和前端关键设计，便于开发者或 AI Agent 在不破坏既有契约的前提下修改代码。

## 1. 总体结构

```text
┌──────────────────────────────────────────────────────────────┐
│ Tauri WebView (crates/comet-app/ui)                          │
│  原生 HTML/CSS/JS；state.js 单一状态源；无构建链              │
│  日志/终端 | 发送区/循环/文件 | 快捷面板 | 设置 | 诊断         │
└───────────────────────┬──────────────────────────────────────┘
                        │ Comet.ipc (ipc.js) invoke / listen
┌───────────────────────▼──────────────────────────────────────┐
│ comet-app (Tauri 2)                                          │
│  commands.rs：IPC 命令 + 窗口几何/对话框/保存                 │
│  engine.rs：App 级 Engine、打开/关闭会话、统计快照            │
│  events.rs：Event Pump（RX 批处理、TX/统计/循环/文件事件）     │
│  autosave.rs：原始 RX 自动保存写线程                         │
│  hotplug.rs：端口监听事件与移除处理                           │
│  error.rs：ApiError { code, os_code, context }               │
│  devhooks.rs：debug-only 自动化钩子                          │
└───────────────────────┬──────────────────────────────────────┘
                        │ comet-core API
┌───────────────────────▼──────────────────────────────────────┐
│ comet-core (Rust 内核)                                       │
│  config/   严格 TOML 配置、路径解析、原子保存                 │
│  data/     Sum8 / CRC16 / CRC32（Rocksoft 参数）              │
│  platform/ Windows 重叠 I/O 串口、端口枚举、热插拔监听        │
│  serial/   Session（reader/writer/scheduler 线程）、Stats     │
└──────────────────────────────────────────────────────────────┘
```

`comet-tools` 是独立的联调工具集，直接调用 `comet-core`，不参与桌面应用构建。

## 2. Rust 内核（`crates/comet-core`）

### 2.1 配置（`config/`）

- `schema.rs`：定义严格 `AppConfig` 及 `WindowConfig`、`SerialConfig`、`ReceiveConfig`、`SendConfig`、`UiConfig`、`QuickConfig`、`QuickGroup`、`QuickButton`。
- 配置 schema 保持**严格当前版本，不维护旧配置兼容/迁移逻辑**；缺少必需字段的配置会被视为损坏，备份为 `.toml.bak` 后回退默认值。
- `store.rs` 的配置路径优先级：
  1. `COMET_CONFIG` 环境变量（存在即只使用该路径）；
  2. 可执行文件同目录 `config.toml`（便携模式，仅当文件已存在）；
  3. `%APPDATA%\Comet\config.toml`；
  4. `%LOCALAPPDATA%\Comet\config.toml`；
  5. 可执行文件同目录 `config.toml`（最终兜底）。
- 保存使用 `*.toml.tmp` 写入后 rename 原子替换，`serde` + `toml` 序列化。
- 详细字段见 [`CONFIGURATION.md`](CONFIGURATION.md)。

### 2.2 平台层（`platform/`）

- `win_serial.rs`：基于 `windows-sys` 的重叠 I/O 串口实现，是 `unsafe` 和 Win32 串口 API 的主要集中处；支持打开/关闭、读写、取消挂起 I/O、DTR/RTS/BREAK/Purge、自定义波特率、数据位/停止位（1、1.5、2）/校验/流控、通信错误统计（`CE_OVERRUN` / `CE_RXOVER` 等）。
- `ports.rs`：端口枚举与详情，包含 VID/PID、序列号、制造商/产品字符串及驱动路径（SetupAPI）。
- `hotplug.rs`：message-only 窗口 + `RegisterDeviceNotificationW(GUID_DEVINTERFACE_COM_PORT)` 监听端口增删，配合 200ms 去抖和 1s 兜底轮询。

### 2.3 会话与线程模型（`serial/`）

`Session` 打开端口后启动独立线程：

| 线程 | 职责 |
|---|---|
| reader | 读取串口数据，写入有界 RX chunk channel（容量 1024），写入前累计 `rx_bytes`，队列满时计入丢弃 |
| writer | 消费发送消息队列（容量 1024），执行串口写入、精确等待循环 deadline、文件分块发送、TX 回显事件 |
| scheduler | 循环发送调度：绝对时间锚点 `next += interval`、`CreateWaitableTimerExW` 高精度定时器 + 末段 QPC 自旋；迟到/队列满计入 `loop_skips`；文件发送期间按 `pause` / `interleave` 策略处理循环 |

关键约束：

- `Stats` 保存 `rx_bytes`、`tx_bytes`、`dropped_chunks`、`dropped_bytes`、`queue_len`、`loop_skips`、`timing`。
- 循环次数 `count = None` 表示无限发送；`0` 在 UI/命令层被规范化为 `None`。
- 循环/文件任务随 `Session` 生命周期存在；串口参数变化导致端口重开时，旧会话任务结束，由前端协调恢复逻辑（见 §4.5）。
- 校验算法在 `data/checksum.rs`，使用 `Rocksoft` 参数模型；发送载荷顺序为：编码 → 新行 → 校验。

## 3. 桌面外壳（`crates/comet-app`）

### 3.1 Engine 与 Event Pump

- `Engine` 持有配置、活动 `Session`、自动保存器、额外统计（`ExtraStats`：pump 丢弃、驱动 overrun）以及最近一次 `StatsSnapshot`。
- `open` 时先关闭旧会话，再创建新 `Session` 并启动 `Event Pump`。
- `Event Pump`：
  - 每 16ms 或累计 64KB RX 数据向后端批量刷新；
  - 单批上限 8MB，超出时累计到 `pump_dropped_chunks/bytes`；
  - 每 200ms 发送一次 `stats://tick`；
  - 把核心事件转换为前端事件（`tx://echo`、`loop://tick`、`file://progress`、`port://state` 等）。
- `autosave.rs` 独立写线程：64KB 缓冲，≤1 秒刷盘，2GB 分卷（`<stem>.001.<ext>`…），退出时 flush。
- `hotplug.rs` 将端口变化转换为 `port://ports-changed`；活动端口消失时调用 `Engine::device_removed`。设备移除错误事件由 Event Pump 与热插拔监听共享去重标记，同一会话只发送一次 `port://state(error, ERR_DEVICE_REMOVED)`。

### 3.2 IPC 命令（`commands.rs` / `main.rs`）

| 分组 | 主要命令 |
|---|---|
| 配置 | `get_config`、`default_config`、`set_config` |
| 端口/会话 | `list_ports`、`open_port`、`close_port`、`send_bytes`、`control` |
| 循环/文件 | `loop_start`、`loop_cancel`、`loop_cancel_all`、`cancel_all`、`send_file`、`send_file_cancel`、`send_file_pause`、`stat_file` |
| 对话框/文件 | `choose_open_file`、`choose_open_path`、`read_text_file`、`write_text_file`、`choose_save_path`、`save_buffer` |
| 剪贴板 | `read_clipboard_text`（Win32 CF_UNICODETEXT，终端右键粘贴使用） |
| 自动保存 | `autosave_start`、`autosave_stop`、`autosave_status` |
| 统计/诊断 | `get_stats`、`diagnostics` |
| 窗口 | `get_window_state`、`apply_window_state`、`show_main_window`、`set_always_on_top`、`window_minimize`、`window_toggle_maximize`、`window_is_maximized`、`window_close`、`window_start_drag` |
| 调试（debug） | `debug_log`、`dev_flags` |

- 命令统一接收 `{ params: ... }` 形式（由 `ui/js/ipc.js` 包装），返回 `ApiResult<T>`；错误码与 `os_code`/`context` 在 `error.rs` 映射。
- 窗口几何统一使用**物理像素**：`apply_saved_window` 启动前预定位；恢复时按当前显示器工作区校验，不可达则回退主屏居中；最小尺寸 800×520（按 DPI 缩放）。

### 3.3 IPC 事件

| 事件 | 载荷/用途 |
|---|---|
| `rx://batch` | `{ seq_start, items: [{ mono_us, wall_us, len, b64 }] }` 批量接收数据 |
| `tx://echo` | `{ mono_us, wall_us, len, b64 }` 发送回显 |
| `port://state` | `{ state: open|closed|error, port?, error? }` 端口状态 |
| `port://ports-changed` | `{ ports, added, removed }` 端口列表变化 |
| `stats://tick` | `StatsSnapshot`（约 5Hz） |
| `error://event` | `ApiError` 运行时错误 |
| `loop://tick` | `{ id, sent, skipped, interval_ms, count, active }` 循环进度/终止 |
| `file://progress` | `{ id, sent, total, rate_bps, paused, canceled, done, error? }` |
| `autosave://status` | 自动保存状态（文件名、字节数、分卷数、错误） |
| `window://geometry` | 窗口几何变化（物理像素） |

## 4. 前端（`crates/comet-app/ui`）

### 4.1 技术约定

- 原生 HTML/CSS/JS，无 npm、无构建器、无 CDN；所有脚本在 `index.html` 按顺序加载。
- 每个 JS 文件是 IIFE 模块，挂载到 `window.Comet`。
- 主题色只在 `css/tokens.css` 声明，其它 CSS 使用变量；`data-theme` 切换深/浅/系统主题。
- 文案统一来自 `js/i18n.js`，`data-i18n*` 属性在 `i18n.apply(document)` 时刷新。
- 图标使用 `index.html` 内联 SVG sprite。

### 4.2 模块职责

| 文件 | 职责 |
|---|---|
| `main.js` | 启动、状态订阅、配置应用、工具栏/标题栏/窗口、布局拖拽、日志/终端协调、reopen/重连、自动保存 UI、快捷键 |
| `state.js` | 前端单一状态源（`config/ports/conn/stats/loops/fileSend/reconnect/autosave/events`）与订阅 |
| `ipc.js` | Tauri `invoke`/`listen` 封装与错误规范化 |
| `logview.js` | 虚拟日志列表：固定行高、绝对定位行节点、按需 rAF、选区内节点固定、文本/HEX 渲染与导出 |
| `packet.js` | 按行/固定时间窗分包 Assembler、流式字节解码边界 |
| `terminal.js` | xterm.js 初始化、主题/字号、键盘透传、流式解码、复制/清屏 |
| `selectmenu.js` | 统一自定义 `<select>` 弹层（含 `<label for>` 点击支持） |
| `sendpanel.js` | 发送区 UI、载荷构建、校验弹窗、循环/文件状态、历史、快捷键、循环重开恢复 |
| `sendutil.js` | 校验算法与发送载荷构建（与 Rust 侧一致） |
| `quickpanel.js` / `quicktoml.js` | 快捷发送面板、拖拽排序、右键菜单、TOML 导入导出 |
| `settings.js` | 设置弹窗 6 页与配置读写 |
| `portinfo.js` | 端口详情弹窗 |
| `diag.js` | 诊断面板指标、循环任务、事件、UI 帧 P99、复制诊断 |
| `reconnect.js` | 自动重连状态机 |
| `ui.js` | Toast、模态框、确认层、复制文本、错误展示等公共 UI |
| `format.js` | 字节/时间/编码等格式化工具 |

### 4.3 日志与终端数据流

```text
rx://batch ──▶ main.js
   ├─▶ LogView.pushChunk(...) ──▶ 按行/时间窗分包 ──▶ 虚拟列表行（文本/HEX）
   ├─▶ Terminal.write(rawBytes) ──▶ xterm.js（按接收编码流式解码）
   └─▶ (默认) Event Pump 已在后端旁路写入自动保存线程
tx://echo ──▶ LogView.pushTxEcho / Terminal.writeEcho
```

- 日志行固定高度，DOM 行节点池复用；选中的行节点在滚动时保持节点/文本不变并只更新 `top`，避免虚拟列表复用导致选区漂移。
- 终端使用本地 vendored xterm.js 5.3.0；键盘输入按 UTF-8 原始字节直发，不追加新行/校验；终端与日志共享原始字节流。
- 日志行按需构建：`entries` 只保存原始条目、起始行号与行数，渲染/导出时才生成显示行；`DISPLAY_MAX_ROWS = 20000` 对显示行数限额，避免短行高速流按原始字节上限放大出大量行对象与字符串。原始 RX 环形缓冲仍按 `buffer_max_bytes` 保留。
- 日志右键菜单与终端右键菜单由 `ui.openContextMenu` 统一渲染（`fixed` 定位、键盘导航、点击外部/Esc/blur/resize 关闭）；输入框、textarea 等编辑控件仍保留 WebView2 原生编辑菜单。快捷发送面板按钮卡片、分组标签与网格空白区域使用 `quickpanel.js` 内部右键菜单。
- 终端写入通过串行队列逐批交给 xterm；终端页签隐藏时只保留最近 `HIDDEN_TAIL_MAX_BYTES = 512 KiB` 原始字节尾部并在切回时补写，避免大量历史堆积在 xterm 内部写队列。
- 接收编码切换通过流式 `TextDecoder` 生效于后续接收数据；发送输入/终端输入仍按 UTF-8 编码。

### 4.4 工具栏自适应紧凑

`main.js` 使用 `ResizeObserver` + `requestAnimationFrame` 测量工具栏实际宽度和弹性留白，按需逐级添加 `.toolbar.tb-compact-1/2/3`，空间恢复时按相反顺序还原，并带 4px 滞回避免边界抖动：

1. **1 级**：隐藏“自动重连”文字（保留复选框与提示）；
2. **2 级**：隐藏数据位/停止位/校验/流控文字标签；
3. **3 级**：显示两个“更多”菜单：
   - 端口更多（刷新按钮右侧）：端口详情 + 端口控制项；
   - 参数更多（波特率右侧）：数据位、停止位、校验、流控四个原生 `<select>` 直接移动进菜单，仍使用原有值与 `change` 绑定。

相对旧版的固定媒体查询（1179px / 1040px），当前实现只在真正溢出时隐藏/收起，并且最小窗口 800×520 下可触发第 3 级菜单。

### 4.5 发送区与端口重开

- 发送区顶栏固定宽度控件：文本/HEX 分段 84px（两个按钮等宽，避免切换时右侧位移），接收区 `#mode-seg` 使用同样策略。
- 循环发送由后端 `loop_start` 创建任务，前端通过 `loop://tick` 更新 `store.state.loops` 和按钮状态；次数 `0` 表示无限循环，输入非法回退上次合法值。
- 串口参数变化触发 `scheduleReopen` → `doReopen` 时：
  1. `sendpanel.onPortReopenStart()` 捕获活动循环参数（按已发送数量计算剩余次数），清理旧循环 UI；
  2. Rust `open_port` 关闭旧会话并打开新会话；
  3. `finishOpen` 成功后调用 `sendpanel.resumeLoopAfterReopen()` 在新会话恢复循环；
  4. 重开失败、端口关闭、错误事件通过 `resetTransferState()` / `cancelLoopRestart()` 清理状态。
- 清空接收区不再弹二次确认（`clearReceive` 直接 `lv.clear()`）。
- 循环次数输入框悬停提示为 `send.loopCountTitle`（`0` 表示无限次数）。

### 4.6 配置与窗口

- 前端 `main.js` 启动后调用 `ipc.getConfig()`，用 `applyConfig()` 同步到 DOM、各模块、主题/语言、布局和终端；配置修改通过 `updateConfig` 防抖保存。
- 窗口自绘标题栏：`decorations:false`，标题栏拖动区 `#titlebar-drag` 与右侧操作区分离；主题/语言在标题栏右侧，顺序为语言 → 主题 → 置顶 → 最小化 → 最大化 → 关闭。
- 启动时由 Rust 按保存的物理像素几何预定位窗口（`visible:false`），前端初始化完成后调用 `show_main_window` 显示；4 秒兜底显示避免脚本异常导致窗口永久隐藏。
- 主窗口配置 `browserAcceleratorKeys: false`，禁用 WebView2 自带浏览器快捷键（如 Ctrl+J 下载、Ctrl+R 刷新、Ctrl+P 打印），避免桌面应用触发浏览器行为。

## 5. 错误处理与诊断

- 后端错误结构统一为 `{ code, os_code?, context? }`；前端 `ui.js`/`i18n.js` 映射为 zh/en 文案并在状态栏/Toast/错误详情展示。
- 诊断面板指标来自 `StatsSnapshot`：
  - `rx_bytes` / `tx_bytes`：串口读写累计字节数；
  - `overrun`：Windows 驱动报告 `CE_OVERRUN` / `CE_RXOVER` 次数；
  - `dropped_bytes`：应用内部队列/事件泵丢弃字节数；
  - `queue_len`：发送队列当前长度 / 容量 1024；
  - `loop_skips`：循环任务被跳过的累计次数；
  - UI 帧 P99：前端 rAF 帧间隔 120 帧滑动窗口的 99 百分位（约每 500ms 更新，>1000ms 间隔忽略）。

## 6. 测试架构

- `tests/frontend/run.mjs` 在 Node.js 中执行前端纯逻辑测试（分包、校验、格式、重连状态机等）与静态契约正则测试（检查 HTML/CSS/JS 关键结构不回归）。
- Rust 侧测试位于各模块 `#[cfg(test)]`，覆盖配置 schema/存储、串口错误映射、窗口几何钳制、自动保存、热插拔等。
- 真实窗口交互通过 `scripts/` PowerShell 脚本在 Windows 桌面执行，建议使用独立 `COMET_CONFIG` / `COMET_DEBUG_LOG` 隔离用户数据。
- 详细命令见 [`DEVELOPMENT.md`](DEVELOPMENT.md)。
