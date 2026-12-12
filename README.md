# Agent Pigeon

English · [简体中文](README.zh-CN.md)

**Run coding agents in parallel from one conversation.**

Pigeon delegates tasks to Claude Code, Codex, Hermes, and Antigravity CLI on your machine. Check progress, send instructions while agents work, and pick up any conversation after the task finishes.

![A parallel code review with Pigeon splitting API, test, documentation, and edge case checks across four agents.](docs/assets/pigeon-flow.svg)

You choose the roles. If you only have Codex installed, you can run two instances side by side, one reviewing the implementation and the other checking the tests.

## Quick start

You'll need Node.js 22.13+ and at least one local agent tool installed and signed in. Pigeon primarily supports macOS and Linux.

Paste this into your current agent's chat:

> Read https://github.com/luokinging/agent-pigeon and help me install Pigeon.

Or [install from source](docs/install.md) and choose a [skill](docs/install.md#skill), the [Claude Code plugin](docs/install.md#claude-code), the [Hermes plugin](docs/install.md#hermes), or the [CLI](docs/install.md#cli).

## Try a parallel review

With the four tools in the diagram installed, ask your agent:

> Use Pigeon to review the login changes in parallel. Have Claude Code check API compatibility, Codex look for missing tests, Hermes verify the docs, and Antigravity investigate edge cases. Keep the review read-only. Summarize findings by severity with file names and line numbers.

**While the review is running**

> Ask Antigravity to focus on two requests refreshing a token at the same time. Have it share its findings with the Codex agent reviewing tests.

**After the review finishes**

> Ask the same Codex agent to propose a minimal test that reproduces the issue.

Each agent has its own session. When agents edit code in parallel, assign separate files or give them separate working directories.

## Use the CLI

This example uses Antigravity. Sign in with `agy` first. **Pigeon runs Agy with automatic tool approval. Use trusted tasks and workspaces only.**

```sh
pigeon run --runner agy --background --json -- "Review the login flow without editing files"
```

The command returns two IDs. Use `execution_id` to manage the current run and `session_id` to continue the conversation. Substitute those values below.

```sh
pigeon steer EXECUTION_ID -- "Focus on concurrent token refreshes"
pigeon wait EXECUTION_ID --json
pigeon resume SESSION_ID -- "Give me minimal reproduction steps"
```

Agy can receive instructions during a tool call. The current tool may finish first. An `accepted` response to `steer` means Pigeon wrote the message to Agy. ACP provides no reliable per-message read receipt. Check the final result for critical instructions or inspect `pigeon events EXECUTION_ID --json` for later rejections. To stop a run, use `pigeon cancel EXECUTION_ID`.

## Runners and models

Each tool uses its own login and default model. Select a supported model and reasoning effort with `--model` and `--effort`, or reuse a named configuration with `--preset`. Pigeon leaves the tool's global settings intact.

| Tool | `--runner` | Custom provider support |
|---|---|---|
| Claude Code | `claude` | Anthropic Messages |
| Codex | `codex` | OpenAI Responses |
| Hermes | `hermes` | OpenAI Chat Completions |
| [Antigravity CLI](docs/standalone.md#antigravity-runner) | `agy` | Official CLI only, via ACP |

Run `pigeon capabilities --json` to check executable availability and supported controls. The Claude Code plugin supports completion notifications. The Hermes plugin retrieves results on demand. Other tools can delegate through the local CLI.

## Documentation

[Installation](docs/install.md) · [Plugins and skills](docs/integrations.md) · [Configuration and commands](docs/standalone.md) · [Agent instructions](integrations/skills/pigeon/SKILL.md)

## License

[MIT](LICENSE)
