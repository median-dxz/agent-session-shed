# agent-session-shed (`agss`)

Interactive CLI for inspecting, deleting, and cleaning up local session data across AI coding agents.

[![npm version](https://img.shields.io/npm/v/agent-session-shed?style=flat-square)](https://www.npmjs.com/package/agent-session-shed)
[![node](https://img.shields.io/badge/node-%3E%3D22.15-339933?style=flat-square)](https://nodejs.org/)
[![license](https://img.shields.io/badge/license-MIT-64748b?style=flat-square)](https://github.com/median-dxz/agent-session-shed/blob/main/LICENSE)

English | [简体中文](https://github.com/median-dxz/agent-session-shed/blob/main/README.zh-CN.md)

## Quick Start

Requires **Node.js `>= 22.15.0`** or **Bun**.

Install globally:

```bash
npm install -g agent-session-shed
agss
```

Or run directly without installing:

```bash
npx agent-session-shed
```

CLI options:

```bash
agss            # Launch interactive UI
agss --help     # Show help
agss --version  # Show version
```

`agent-session-shed` can also be used in place of `agss`.

## Supported Agents

| Agent | Default Data Directory | Scope |
| --- | --- | --- |
| **Claude Code** | `~/.claude/projects` (`CLAUDE_CONFIG_DIR`) | Session logs and associated session directories |
| **Codex** | `~/.codex` | `.jsonl` / `.jsonl.zst` sessions, SQLite indexes, and orphaned files |
| **Antigravity** | `~/.gemini/antigravity` | Conversations, nested subagent sessions, indexes, and orphaned data |
| **Antigravity CLI** | `~/.gemini/antigravity-cli` | Legacy and current conversation formats, indexes, and orphaned data |

## Features

- **Disk usage overview**: Lists local sessions by agent and project with sizes and timestamps.
- **Preview before delete**: Displays target counts, cascaded subagents, estimated freed space, and warnings before confirmation.
- **Consistent cleanup**: Removes session files together with related SQLite records, indexes, and child sessions.
- **Maintenance actions**: Cleans orphaned files and database entries at the store level, plus batch cleanup per project.

## Controls

| Input / Shortcut | Action |
| --- | --- |
| `1`, `1,3,5`, `2-6`, `all` | Select single, multiple, range, or all items |
| `c` / `m` | Open maintenance menu from an agent's project list |
| `Ctrl+O` | Open the current agent or project directory in the file manager |
| `Enter` / `Esc` | Go back |

## Development

```bash
pnpm install
pnpm run dev
pnpm run typecheck
pnpm test
```

For architecture details and adding new agents, see [docs/architecture.md](https://github.com/median-dxz/agent-session-shed/blob/main/docs/architecture.md).

## License

[MIT](https://github.com/median-dxz/agent-session-shed/blob/main/LICENSE)
