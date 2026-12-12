# Agent Pigeon

[English](README.md) · 简体中文

**在一个对话里，让多个编程助手并行工作。**

Pigeon 把任务分给本机的 Claude Code、Codex、Hermes 和 Antigravity CLI。你可以随时补充要求、查看进度，任务结束后还能回到原会话继续追问。

![Claude Code 通过 Pigeon 并行调度五个子 Agent，其中包括两个独立的 Codex 实例。](docs/assets/pigeon-flow.svg)

图中，Claude Code 把任务分给另一个 Claude Code 会话、两个 Codex 实例、Hermes 和 Antigravity。任何能调用 Pigeon CLI 的助手都可以负责调度。

## 快速开始

需要 Node.js 22.13+，以及至少一个已安装并登录的执行工具。主要支持 macOS 和 Linux。

把这句话发给你正在使用的助手：

> 查看 https://github.com/luokinging/agent-pigeon 并帮我安装 Pigeon。

也可以按[安装指南](docs/install.md)从源码安装，选择 [Skill](docs/install.md#skill)、[Claude Code 插件](docs/install.md#claude-code)、[Hermes 插件](docs/install.md#hermes)或 [CLI](docs/install.md#cli)。

## 试一次并行审查

如果已经装好图中的四个工具，可以直接说：

> 用 Pigeon 并行审查这次登录改动。让 Claude Code 检查接口兼容性，Codex 找出遗漏的测试，Hermes 核对文档，Antigravity 分析边界情况。只读代码，最后按严重程度汇总问题，附上文件和行号。

**执行中补充要求**

> 告诉 Antigravity 重点检查两个请求同时刷新令牌的情况，让它把发现同步给负责测试的 Codex。

**结束后继续追问**

> 让刚才检查测试的 Codex 根据审查结果，给出一个能复现问题的最小测试。

每个助手都有独立会话。如果需要同时修改代码，请划分文件范围或使用不同的工作目录。

## 在终端中使用

下面以 Antigravity 为例。先运行 `agy` 登录。**Pigeon 默认让 Agy 自动批准工具调用，请仅在可信目录运行可信任务。**

```sh
pigeon run --runner agy --background --json -- "审查登录流程，只分析，不修改文件"
```

返回值包含两个 ID。用 `execution_id` 管理本次执行，用 `session_id` 继续原来的对话。将下面的占位符替换为对应的 ID。

```sh
pigeon steer EXECUTION_ID -- "重点检查并发刷新令牌的情况"
pigeon wait EXECUTION_ID --json
pigeon resume SESSION_ID -- "给出最小复现步骤"
```

Agy 可以在工具运行时接收补充要求，当前工具可能先执行完。`steer` 返回 `accepted` 表示 Pigeon 已将消息写给 Agy。ACP 没有可靠的逐条已读回执。重要要求请核对最终结果，或用 `pigeon events EXECUTION_ID --json` 查看是否有后续拒绝记录。需要停止任务时，使用 `pigeon cancel EXECUTION_ID`。

## 执行工具与模型

默认沿用工具已有的登录和模型设置。可用 `--model` 和 `--effort` 选择工具支持的模型和推理强度，也可以用 `--preset` 复用常用配置。Pigeon 不改写工具的全局配置。

| 执行工具 | `--runner` | 自定义服务支持的协议 |
|---|---|---|
| Claude Code | `claude` | Anthropic Messages |
| Codex | `codex` | OpenAI Responses |
| Hermes | `hermes` | OpenAI Chat Completions |
| [Antigravity CLI](docs/standalone.md#antigravity-runner) | `agy` | 仅使用官方 CLI，通过 ACP 接入 |

运行 `pigeon capabilities --json` 查看本机可用的命令和支持的能力。Claude Code 插件支持任务完成通知，Hermes 插件按需查询结果。其他工具也可以通过本地 CLI 发起任务。

## 文档

[安装](docs/install.md) · [插件与 Skill](docs/integrations.md) · [配置与命令参考](docs/standalone.md) · [助手操作指南](integrations/skills/pigeon/SKILL.md)

## 许可

[MIT](LICENSE)
