# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.0] - 2026-12-25

### Added

- Automatic English and Chinese CLI localization following `LC_ALL` -> `LC_MESSAGES` -> `LANG` -> system locale -> `en`
- Active Codex session protection via `thread/loaded/list` and non-mutating `thread-writer-locks` checks
- Read-only post-delete residual verification across Codex state DB, rollout files, `session_index.jsonl`, and thread history DBs
- `CODEX_HOME` support and VS Code `openai.chatgpt-*` extension binary discovery

### Changed

- Unified manual Codex deletions and project-level batch maintenance (`cleanArchived`, `cleanGuardians`, `cleanMissingFiles`, `cleanOrphans`) to use Codex App Server RPC first and fall back to local cleanup only when needed
- Added `source.subagent.thread_spawn.parent_thread_id` and JSON-encoded guardian source parsing for Codex sessions

## [1.0.1] - 2026-12-25

### Changed

- Rewrote `README.md` in plain English with Quick Start and npm installation instructions
- Added Chinese documentation in `README.zh-CN.md`

## [1.0.0] - 2026-12-24

### Added

- Interactive CLI (`agss` / `agent-session-shed`) for inspecting, deleting, and cleaning up local sessions across Claude Code, Codex, Antigravity, and Antigravity CLI
- Pre-delete preview showing affected sessions, cascaded subagents, estimated freed space, and warnings before confirmation
- Store-level orphan cleanup and per-project batch maintenance actions
- Support for Node.js `>=22.15.0` built-in SQLite/Zstd and Bun native SQLite with no native addons
