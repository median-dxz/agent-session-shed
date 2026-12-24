# agent-session-shed (`agss`)

用于查看、删除和清理多款 AI Coding Agent 本地会话数据的交互式 CLI 工具。

[![npm version](https://img.shields.io/npm/v/agent-session-shed?style=flat-square)](https://www.npmjs.com/package/agent-session-shed)
[![node](https://img.shields.io/badge/node-%3E%3D22.15-339933?style=flat-square)](https://nodejs.org/)
[![license](https://img.shields.io/badge/license-MIT-64748b?style=flat-square)](./LICENSE)

[English](./README.md) | 简体中文

## 快速开始

环境要求：**Node.js `>= 22.15.0`** 或 **Bun**。

全局安装并运行：

```bash
npm install -g agent-session-shed
agss
```

或直接运行：

```bash
npx agent-session-shed
```

常用命令：

```bash
agss            # 启动交互式界面
agss --help     # 查看帮助
agss --version  # 查看版本
```

也可以使用完整命令名 `agent-session-shed`。

## 支持的 Agent

| Agent | 默认数据目录 | 管理范围 |
| --- | --- | --- |
| **Claude Code** | `~/.claude/projects`（支持 `CLAUDE_CONFIG_DIR`） | 会话日志及对应的会话子目录 |
| **Codex** | `~/.codex` | `.jsonl` / `.jsonl.zst` 会话、SQLite 索引与孤儿残留 |
| **Antigravity** | `~/.gemini/antigravity` | 会话记录、嵌套子 Agent 会话、索引与孤儿残留 |
| **Antigravity CLI** | `~/.gemini/antigravity-cli` | 新旧格式会话记录、索引与孤儿残留 |

## 主要功能

- **查看占用**：按 Agent 和项目列出本地会话、体积与时间。
- **删除前预览**：确认前展示待删条目、级联子会话、预计释放空间及相关提示。
- **联动清理**：同步删除会话文件、关联 SQLite 索引及子会话，避免残留。
- **维护清理**：支持在存储库级别清理孤儿文件与记录，以及按项目批量清理。

## 交互快捷键

| 输入 / 快捷键 | 说明 |
| --- | --- |
| `1`、`1,3,5`、`2-6`、`all` | 选择单个、多个、范围或全部条目 |
| `c` / `m` | 在 Agent 项目页打开维护菜单 |
| `Ctrl+O` | 在文件管理器中打开当前数据目录或项目目录 |
| `Enter` / `Esc` | 返回上一级 |

## 本地开发

```bash
pnpm install
pnpm run dev
pnpm run typecheck
pnpm test
```

架构说明与扩展方式见 [docs/architecture.md](./docs/architecture.md)。

## License

[MIT](./LICENSE)
