# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.0] - 2026-12-24

### Added

- 支持检视、清理与维护 **Claude Code**、**Codex**、**Antigravity** 与 **Antigravity CLI** 的本地会话及 SQLite/孤儿存储产物
- 提供交互式 CLI（`agss` / `agent-session-shed`），支持批量选择、项目级/全局快捷维护与快速打开数据目录
- 采用声明式删除计划（Plan-then-Execute）与安全护栏（路径白名单、符号链接拦截、原子替换与异常硬阻断）
- 支持 Node.js `>=22.15.0` 内置 `node:sqlite`/`node:zlib` 与 Bun 原生 SQLite，零原生编译依赖

