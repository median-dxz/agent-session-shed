<div align="center">

# `agent-session-shed` (`agss`)

**面向多 AI Coding Agent 的本地会话检视、安全清理与存储维护 CLI**

[![Version](https://img.shields.io/badge/version-1.0.0-0ea5e9?style=flat-square)](#)
[![Node](https://img.shields.io/badge/node-%3E%3D22.15-339933?style=flat-square&logo=node.js&logoColor=white)](#环境要求)
[![Bun](https://img.shields.io/badge/bun-supported-f9f1e1?style=flat-square&logo=bun&logoColor=14151a)](#环境要求)
[![Zero Native Addons](https://img.shields.io/badge/native%20addons-0-22c55e?style=flat-square)](#核心特性)
[![License: MIT](https://img.shields.io/badge/license-MIT-64748b?style=flat-square)](#license)

*像管理工具棚一样打理本地会话，也像褪去旧壳一样甩掉膨胀的 SQLite 投影与孤儿残留。*

</div>

---

## 为什么需要 `agss`？

高强度同时使用 **Claude Code**、**Codex**、**Antigravity** 与 **Antigravity CLI** 时，本地磁盘会悄悄堆满大量难以手动清理的隐性残留：

- Codex 压缩后的 `.jsonl.zst` 冷对话、动辄上百 MB 的 `thread_history_*.sqlite` / `logs_*.sqlite` 孤儿投影，以及已删会话遗留的 `visualizations/`；
- Antigravity 删除会话后缺少触发器同步的 `conversations_fts` 全文索引、多层嵌套子 Agent 残留、无主的 `brain/` 与 `annotations/`；
- 随手 `rm -rf` 极易破坏正在运行客户端的 SQLite 索引、误删仍在被引用的子分支父会话，或者漏删关联库记录。

`agss` 针对各家 Agent 的真实底层存储布局做了**外科手术级适配**，以声明式删除计划与多重安全护栏为前提，让你在终端里看清空间占用、放心一键瘦身。

---

## 支持矩阵

| Agent | 默认存储位置 | 核心能力与底层适配 |
|---|---|---|
| **Codex** | `~/.codex` | `.jsonl` 与冷压缩 `.jsonl.zst` 双格式流式读头；优先官方 `app-server` RPC，支持脱机/受保护回退；同步清理 7 个 SQLite 辅助库并 `VACUUM` 回收空间；识别 Guardian 审阅与分支保护；清理孤儿 `visualizations/` 与数据库投影 |
| **Antigravity** | `~/.gemini/antigravity` | `.db` / `.pb`、`annotations/`、`chapter_titles/`、`brain/`；BFS 递归级联清理多层子 Agent；同步清理 `conversation_summaries` / `conversations_fts` / `conversation_parents`；清理孤儿 `brain/` 与 `annotations/` |
| **Antigravity CLI** | `~/.gemini/antigravity-cli` | 兼容新版 `.db` + `conversation_summaries.db` 与旧版 `.pb` + `history.jsonl`；跨工作区历史去重；递归级联删除与孤儿 `brain/` / `annotations/` 清理 |
| **Claude Code** | `~/.claude/projects`<br>（支持 `CLAUDE_CONFIG_DIR`） | 按项目汇总会话体积；分块流式提取首条真实用户消息（大文件不 OOM）；联动删除 `.jsonl` 与 `<session-id>/`（含 `subagents/` 与 `tool-results/`） |

---

## 核心特性

- **声明式删除计划（Plan-then-Execute）**：真正执行删除前先生成 `DeletePlan`，清晰展示直接删除条数、级联子会话数量、预计释放空间及风险警告（如 Codex 子分支保护、脱机降级提示），不盲删。
- **整库与项目级维护分离**：快捷维护动作显式区分**存储库全局垃圾回收**（如清理孤儿 `brain/`、`annotations/`、`visualizations/`、辅助库孤儿投影）与**按项目批量清理**（归档会话、Guardian 审阅、丢失记录、断链子会话）；即使删光所有会话，仍可进入全局维护清理残留。
- **严格安全护栏**：
  - 白名单删除严格禁止删除根目录自身，并通过 `realpath` 拦截符号链接穿透；
  - 读库失败或数据库损坏时**硬阻断**孤儿清理，杜绝误删活跃数据；
  - 索引/历史文件采用同目录临时文件 + `rename` 原子替换，防止中断截断；
  - SQLite 读写默认开启 `PRAGMA busy_timeout = 5000`，`VACUUM` 前主动释放预编译语句。
- **极轻且零原生编译依赖**：直接使用 Node 22.15+ 内置 `node:sqlite` + `node:zlib`（Zstd）或 Bun 原生 `bun:sqlite`，无需编译 `better-sqlite3` 等 C++ 扩展，终端秒开。

---

## 环境要求

- **Node.js `>= 22.15.0`**（需内置 `node:sqlite` 与原生 Zstd 解压）或 **Bun**
- **pnpm**（本地开发与构建）

---

## 快速上手

### 1. 安装与本地运行

```bash
pnpm install
pnpm run dev
```

### 2. 构建并全局注册 `agss` 命令

```bash
pnpm run build
pnpm link --global
```

完成后即可在任意终端直接运行：

```bash
agss            # 启动交互式会话管理器
agss --help     # 查看帮助
agss --version  # 查看版本号
```

> 也可以使用全名 `agent-session-shed` 调用。

---

## 交互操作速查

| 输入 / 快捷键 | 作用 |
|---|---|
| `1` / `1,3,5` / `2-6` / `all` | 选择单个、多个、范围或全部条目 |
| `c` / `m` | 在 Agent 项目页进入**快捷维护菜单**（全局孤儿清理 / 批量清理） |
| `Ctrl+O` | 在文件管理器中打开当前 Agent 数据目录或项目目录 |
| `Enter` / `Esc` | 返回上一级菜单 |
| `Ctrl+C` | 安全中断退出（退出码 `130`） |

---

## 项目结构与开发

```text
agent-session-shed/
├── src/
│   ├── cli.ts                  # 可执行入口（--help / --version / 退出码处理）
│   ├── index.ts                # 交互主循环与流程编排
│   ├── types.ts                # 核心领域模型与 AgentManager 接口契约
│   ├── ui.ts                   # 终端表格、徽章映射、输入解析与确认交互
│   ├── visuals.ts              # 边框、进度条与日志样式
│   ├── fs.ts                   # 白名单路径校验、去重删除与原子写盘
│   ├── format.ts               # 宽字符排版、体积/安全日期格式化
│   ├── sqlite-compat.ts        # Node / Bun 双运行时原生 SQLite 兼容层
│   └── managers/
│       ├── claude.ts           # Claude Code Adapter
│       ├── antigravity-store.ts# Antigravity 共享深存储模块
│       ├── antigravity.ts      # Antigravity 桌面端 Adapter
│       ├── antigravity-cli.ts  # Antigravity CLI Adapter
│       └── codex/
│           ├── index.ts        # Codex Adapter
│           ├── store.ts        # Codex 7 库 + Rollout/Zstd 深存储模块
│           └── app-server.ts   # Codex App Server JSON-RPC 客户端
├── docs/
│   └── architecture.md         # 详细架构说明、领域模型与扩展指南
└── CHANGELOG.md
```

### 常用脚本

```bash
pnpm run typecheck   # 严格 TypeScript 类型检查（tsc --noEmit）
pnpm run build       # 使用 tsup 打包 dist/cli.js 与 dist/index.js
pnpm test            # Node 原生测试套件（全在临时目录隔离运行，不触碰真实数据）
pnpm run test:bun    # Bun 测试套件
```

深入了解模块划分、接口设计原则与新增 Agent 接入方式，请参阅 [架构设计说明](docs/architecture.md)。

---

## License

[MIT](package.json)
