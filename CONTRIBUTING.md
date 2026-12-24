# 贡献指南

欢迎参与 Comet 的开发、测试与文档改进。提交变更前请先阅读 [`AGENTS.md`](AGENTS.md) 与 [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md)，了解项目约束和调试方式。

## 开发环境

- Windows 10/11 x64；
- Rust 1.95+（MSVC 工具链）与 Windows C++ 构建工具；
- Node.js 18+（只用于运行前端测试，无需 npm 依赖）；
- Windows WebView2 Runtime。

## 提交前检查

```powershell
node tests/frontend/run.mjs
cargo test --workspace
cargo check --all-targets
```

如果修改了前端资源（`crates/comet-app/ui/`），请重新构建确认内嵌资源可用：

```powershell
cargo build -p comet-app
```

涉及 UI 交互的改动建议在 Windows 桌面环境中运行 `target\debug\comet-app.exe` 或 `target\release\comet-app.exe` 验证；需要自动化时可参考 `scripts/` 下的 PowerShell 脚本，并使用独立的 `COMET_CONFIG` / `COMET_DEBUG_LOG`，避免覆盖用户配置或终止用户正在运行的实例。

## 代码约定

1. **前端不引入构建链**：保持原生 HTML/CSS/JS，无 npm、无打包器、无 CDN/远程字体或图标；图标使用 `index.html` 内联 SVG sprite。
2. **样式使用 tokens**：颜色、圆角、阴影等使用 `ui/css/tokens.css` 变量，支持深/浅主题。
3. **文案国际化**：所有用户可见文案在 `ui/js/i18n.js` 同步维护 `zh` / `en`，HTML 使用 `data-i18n*` 属性。
4. **配置 schema**：配置保持严格当前版本，不保留旧配置兼容/迁移逻辑；修改字段时同步更新默认值、配置参考文档和测试。
5. **窗口几何**：统一使用物理像素，保持最小窗口 800×520，并保留多显示器工作区校验逻辑。
6. **调试钩子**：仅限 debug 构建，不要在 release 暴露调试环境变量能力。
7. **前端模块**：保持 IIFE + `window.Comet` 模式与 `index.html` 加载顺序；新增脚本/模块时同步更新 `AGENTS.md` 的模块地图。
8. **不要破坏既有交互契约**：自适应紧凑工具栏、统一自定义下拉、日志选区固定、循环发送在端口重开后的恢复、清空无二次确认等行为已有测试覆盖，修改时请保持或补充测试。

## 新增功能/修复流程

1. 找到相关模块并先阅读对应代码与文档（`AGENTS.md` 提供仓库地图与常见任务指引）。
2. 实现最小、聚焦的改动；避免无关格式化或重命名。
3. 补充/更新测试：
   - 前端纯逻辑或静态契约：`tests/frontend/run.mjs`；
   - Rust 单元测试：对应模块 `#[cfg(test)]`；
   - 必要时补充 UI 自动化脚本或手工验证说明。
4. 更新文档：用户行为变化更新 `README.md`/`docs/USAGE.md`/`CHANGELOG.md`；配置变化更新 `docs/CONFIGURATION.md`；架构/IPC 变化更新 `docs/ARCHITECTURE.md`。
5. 使用清晰的 Conventional Commits 提交信息（例如 `fix(log): ...`、`feat(ui): ...`、`docs: ...`）。

## 报告问题

提交 Issue 时请尽量包含：

- Comet 版本与 Windows/WebView2 版本；
- 复现步骤、预期结果与实际结果；
- 相关配置（如可提供，注意隐藏个人信息与路径）；
- 错误码/日志片段或截图（终端视图问题请说明数据编码与设备类型）。

## 许可证

提交贡献即表示你同意按项目的 **MIT OR Apache-2.0** 双许可发布你的贡献。
