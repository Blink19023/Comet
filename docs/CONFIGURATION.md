# 配置参考

Comet 使用单个 TOML 文件保存全部应用配置。配置 schema 为**严格当前版本**：没有版本号字段，也不提供旧配置迁移/兼容逻辑；缺失必需字段或格式错误会被视为损坏配置，自动备份为同目录下的 `.toml.bak` 并使用默认值启动。

## 1. 配置文件路径

按以下优先级选择（`COMET_CONFIG` 存在时只使用该路径）：

1. 环境变量 `COMET_CONFIG` 指定的路径；
2. 可执行文件同目录的 `config.toml`（便携模式；仅当该文件已存在时优先使用）；
3. `%APPDATA%\Comet\config.toml`；
4. `%LOCALAPPDATA%\Comet\config.toml`；
5. 可执行文件同目录的 `config.toml`（最终兜底；首次启动默认写到这里）。

说明：

- 保存采用 `config.toml.tmp` 写入后 rename 的原子替换方式。
- 配置文件解析失败时，原文件会复制为 `config.toml.bak`，并回退默认配置，界面会提示配置损坏信息。
- 不做单实例锁；多个实例共用同一路径时以后写覆盖，需要隔离时使用便携目录或不同的 `COMET_CONFIG`。
- 运行期几何信息（窗口位置/大小）按物理像素写入 `[window]`；启动恢复时按当前显示器工作区校验，不可达时回退主屏居中。

## 2. 默认配置示例

以下是完整字段示例（所有字段都是当前 schema 所必需的；首次启动的默认 `quick` 包含一组 AT 指令按钮）：

```toml
lang = "zh"                 # zh | en
theme = "system"            # system | dark | light
always_on_top = false
history = []                # 发送历史，最多保留 send.history_limit 条

[window]
# 物理像素；width/height 为 0 表示尚未保存几何（启动使用默认 1280×800）
width = 0.0
height = 0.0
x = 0.0
y = 0.0
maximized = false

[serial]
port = ""
baud = 115200
data_bits = 8
stop_bits = 1.0             # 1.0 | 1.5 | 2.0
parity = "none"             # none | odd | even | mark | space
flow = "none"               # none | software | hardware（界面显示 None / Soft / Hard）
dtr_on_open = true
rts_on_open = true
auto_open = false           # 启动时自动打开上次端口
reconnect = false
reconnect_interval_ms = 1000
reconnect_max_attempts = 10

[receive]
encoding = "utf-8"          # utf-8 | gbk | iso-8859-1
hex_mode = false
timestamp = true
timestamp_format = "hms.ms"
split = "line"              # line | window
window_ms = 20
auto_wrap = true
auto_scroll = true
buffer_max_bytes = 262144
echo = true                 # 本地发送回显到日志/终端
show_tx = true              # 日志是否显示 TX 发送回显行
auto_save = false           # 自动保存接收原始字节
auto_save_path = ""

[send]
mode = "text"               # text | file
newline = "crlf"            # none | lf | crlf | cr
append_checksum = "none"    # none | sum8 | crc16 | crc32
checksum_byte_order = "little"  # little | big
crc16_poly = 4129           # 默认 CCITT-FALSE 0x1021
crc16_init = 65535
crc16_xorout = 0
crc16_refin = false
crc16_refout = false
crc32_poly = 79764919       # 默认 IEEE 0x04C11DB7
crc32_init = 4294967295
crc32_xorout = 4294967295
crc32_refin = true
crc32_refout = true
history_limit = 50          # 1–50
loop_min_interval_ms = 1    # 1–60000
file_send_policy = "pause"  # pause | interleave
write_timeout_ms = 1000     # 100–60000

[ui]
font_family = "mono"        # mono | consolas | yahei | simsun
font_size = 14.0            # 接收日志字体大小，单位 px
quick_panel_visible = true
diagnostics_visible = false
receive_panel_width = 640.0
quick_panel_width = 176.0
send_panel_height = 172.0
log_level = "info"
diagnostics_width = 264.0
send_collapsed = false
term_font_size = 13.0       # 终端字号 10–24

[quick]
# 默认包含一组 AT 指令；groups 与 buttons 字段必须完整
[[quick.groups]]
name = "AT 指令集"

[[quick.groups.buttons]]
label = "AT"
mode = "text"
payload = "AT"
newline = "crlf"
shortcut = ""
```

> 提示：`[quick.groups.buttons]` 中 `shortcut` 支持 `Alt+1` ~ `Alt+9`（空字符串表示未绑定）；`label`/`payload` 为字符串。

## 3. 字段说明

### 3.1 顶层

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `lang` | string | `"zh"` | 界面语言：`zh` / `en` |
| `theme` | string | `"system"` | 主题：`system` / `dark` / `light` |
| `always_on_top` | bool | `false` | 窗口置顶 |
| `history` | string[] | `[]` | 发送历史文本（最近优先由界面维护，数量受 `send.history_limit` 限制） |

### 3.2 `[window]`

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `width` / `height` | float | `0` | 窗口客户端区域物理像素尺寸；`0` 表示未保存 |
| `x` / `y` | float | `0` | 窗口左上角物理像素坐标 |
| `maximized` | bool | `false` | 是否最大化 |

### 3.3 `[serial]`

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `port` | string | `""` | 最近选择的端口名（如 `COM5`） |
| `baud` | u32 | `115200` | 波特率；常见 1200–3,000,000，也支持自定义正整数（实际范围由串口驱动支持决定） |
| `data_bits` | u8 | `8` | 数据位：5 / 6 / 7 / 8 |
| `stop_bits` | f32 | `1.0` | 停止位：1 / 1.5 / 2 |
| `parity` | string | `"none"` | 校验：`none` / `odd` / `even` / `mark` / `space` |
| `flow` | string | `"none"` | 流控：`none` / `software` / `hardware`（界面标签 `None` / `Soft` / `Hard`） |
| `dtr_on_open` | bool | `true` | 打开时置高 DTR |
| `rts_on_open` | bool | `true` | 打开时置高 RTS |
| `auto_open` | bool | `false` | 启动时自动打开上次端口 |
| `reconnect` | bool | `false` | 断线后自动重连 |
| `reconnect_interval_ms` | u64 | `1000` | 重连间隔（毫秒） |
| `reconnect_max_attempts` | u32 | `10` | 最大重连次数 |

### 3.4 `[receive]`

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `encoding` | string | `"utf-8"` | 接收解码编码：`utf-8` / `gbk` / `iso-8859-1`（影响后续接收数据） |
| `hex_mode` | bool | `false` | 日志 HEX 显示模式 |
| `timestamp` | bool | `true` | 显示时间戳 |
| `timestamp_format` | string | `"hms.ms"` | 时间戳格式（界面可选多种） |
| `split` | string | `"line"` | 分包方式：`line`（按行）/ `window`（固定时间窗） |
| `window_ms` | u64 | `20` | 固定时间窗分包毫秒数（1–65535） |
| `auto_wrap` | bool | `true` | 日志自动换行 |
| `auto_scroll` | bool | `true` | 接收时自动跟随到底部 |
| `buffer_max_bytes` | usize | `262144` | 原始 RX 环形缓冲上限（默认 256 KiB；设置档位 256 KiB / 1 MiB / 4 MiB / 16 MiB，最大 16 MiB，内部最小 4096） |
| `echo` | bool | `true` | 本地发送回显开关（终端/日志） |
| `show_tx` | bool | `true` | 日志是否显示 TX 回显行 |
| `auto_save` | bool | `false` | 自动保存原始 RX 字节 |
| `auto_save_path` | string | `""` | 自动保存文件路径 |

### 3.5 `[send]`

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `mode` | string | `"text"` | 发送区输入类型：`text` / `file` |
| `newline` | string | `"crlf"` | 行尾追加：`none` / `lf` / `crlf` / `cr` |
| `append_checksum` | string | `"none"` | 校验算法：`none` / `sum8` / `crc16` / `crc32` |
| `checksum_byte_order` | string | `"little"` | 校验字节序：`little` / `big` |
| `crc16_poly/init/xorout` | u32 | CCITT-FALSE 默认值 | CRC16 Rocksoft 参数 |
| `crc16_refin/refout` | bool | `false` | CRC16 输入/输出反射 |
| `crc32_poly/init/xorout` | u32 | IEEE 默认值 | CRC32 Rocksoft 参数 |
| `crc32_refin/refout` | bool | `true` | CRC32 输入/输出反射 |
| `history_limit` | u32 | `50` | 发送历史条数上限（1–50） |
| `loop_min_interval_ms` | u64 | `1` | 循环发送最小间隔（1–60000 ms） |
| `file_send_policy` | string | `"pause"` | 文件发送期间循环任务策略：`pause`（暂停并跳过）/ `interleave`（交错） |
| `write_timeout_ms` | u64 | `1000` | 写超时基准（100–60000 ms，另加线路估计时间） |

### 3.6 `[ui]`

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `font_family` | string | `"mono"` | 日志字体族 |
| `font_size` | f32 | `14.0` | 日志字号（px） |
| `quick_panel_visible` | bool | `true` | 快捷面板显示状态 |
| `diagnostics_visible` | bool | `false` | 诊断面板显示状态 |
| `receive_panel_width` | f32 | `640.0` | 接收区宽度记忆值 |
| `quick_panel_width` | f32 | `176.0` | 快捷面板宽度 |
| `send_panel_height` | f32 | `172.0` | 发送区高度（运行时钳制在合理范围，支持折叠） |
| `log_level` | string | `"info"` | 日志级别（预留） |
| `diagnostics_width` | f32 | `264.0` | 诊断面板宽度（190–400） |
| `send_collapsed` | bool | `false` | 发送区折叠状态 |
| `term_font_size` | f32 | `13.0` | 终端字号（10–24） |

### 3.7 `[quick]` 与 `[[quick.groups]]`

| 字段 | 类型 | 说明 |
|---|---|---|
| `name` | string | 快捷分组名称 |
| `buttons[].label` | string | 按钮显示名称 |
| `buttons[].mode` | string | `text`（文本）或 `hex`（HEX 输入） |
| `buttons[].payload` | string | 发送内容（文本或 HEX 字符串） |
| `buttons[].newline` | string | 点击时追加的行尾：`none` / `lf` / `crlf` / `cr`（默认 `"crlf"`） |
| `buttons[].shortcut` | string | 快捷键（`Alt+1` ~ `Alt+9`，可为空） |

## 4. 常见修改建议

- 手工编辑配置前请确保所有字段完整；不确定时先备份或删除文件让应用重新生成默认配置。
- 修改串口参数时应用会自动重开端口（若已打开），活动循环发送会自动在新会话恢复。
- 需要完全独立的测试配置时使用 `COMET_CONFIG` 环境变量或把 `config.toml` 放到 exe 同目录（便携模式）。
