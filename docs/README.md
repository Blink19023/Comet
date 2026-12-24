# 文档索引

Comet 的工程文档按读者和用途拆分：

## 面向用户与贡献者

| 文档 | 内容 |
|---|---|
| [`../README.md`](../README.md) | 项目介绍、功能、构建入口、项目结构与许可证 |
| [`USAGE.md`](USAGE.md) | 界面与功能使用、快捷键、诊断指标、已知限制 |
| [`CONFIGURATION.md`](CONFIGURATION.md) | 配置文件路径、完整示例、字段类型与默认值 |
| [`../CONTRIBUTING.md`](../CONTRIBUTING.md) | 参与开发、测试要求、代码规范与提交说明 |
| [`../CHANGELOG.md`](../CHANGELOG.md) | 版本变更记录 |

## 面向开发者与 AI Agent

| 文档 | 内容 |
|---|---|
| [`../AGENTS.md`](../AGENTS.md) | **AI Agent 首读**：项目地图、不可破坏约束、常用命令、修改流程与验证清单 |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | 分层架构、线程模型、IPC 命令/事件、前端模块与关键数据流 |
| [`DEVELOPMENT.md`](DEVELOPMENT.md) | 环境准备、构建、测试、调试钩子、联调工具与发布流程 |

## 文档维护约定

- 用户可见行为变化：更新 `README.md` / `docs/USAGE.md` / `CHANGELOG.md`；
- 配置字段或默认值变化：更新 `docs/CONFIGURATION.md`；
- IPC 命令、事件、线程模型或前端架构变化：更新 `docs/ARCHITECTURE.md` 与必要的 `AGENTS.md`；
- 构建、测试、调试钩子、发布流程变化：更新 `docs/DEVELOPMENT.md`；
- 文档使用 UTF-8 编码、Markdown 格式，代码/路径/命令使用反引号包裹，命令示例默认面向 Windows PowerShell。
