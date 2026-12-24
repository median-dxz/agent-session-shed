# 架构说明（Architecture）

本文档说明 `agent-session-shed` (`agss`) 的模块边界（Seam）、核心接口设计、领域模型、安全护栏以及扩展新 Agent Adapter 的约定。

---

## 1. 设计原则

本仓库围绕 **Deep Modules（深模块）** 原则组织代码：

- **小接口、厚实现**：上层编排与 UI 只面向极窄的 `AgentManager` 接口，不感知任何具体 Agent 的文件布局、SQLite 表名、RPC 协议或私有维护动作 ID。
- **禁止通过 DTO 往返透传私有状态**：`AgentProject` 与 `ConversationItem` 不携带 `meta: Record<string, unknown>` 或底层物理 `paths: string[]`。一切物理路径映射、缓存快照与内部索引全部收口在各自 Adapter 内部强类型维护。
- **依赖方向单向**：底层 Adapter 绝不反向依赖 `ui.ts` 或 `visuals.ts` 的终端交互，也不在模块顶层硬编码不可替换的用户家目录，所有存储根目录与外部客户端均支持构造期注入，确保每个模块都能在 `os.tmpdir()` 中做完整端到端测试。
- **快速失败与数据安全优先**：读库异常绝不静默伪装为空集；破坏性操作前必须先生成只读计划并在边界做白名单校验。

---

## 2. 总体分层架构

```mermaid
flowchart TD
    CLI["src/cli.ts<br/>Bin Entry (--help / --version / Exit Code)"] --> Shell["src/index.ts<br/>Interaction Orchestrator"]
    Shell --> UI["src/ui.ts & src/visuals.ts & src/format.ts<br/>Table Rendering, Input Parsing, Badges"]
    Shell --> Seam["src/types.ts<br/>AgentManager Seam & Domain Types"]

    Seam --> Claude["managers/claude.ts<br/>Claude Code Adapter"]
    Seam --> Codex["managers/codex/index.ts<br/>Codex Adapter"]
    Seam --> AG["managers/antigravity.ts<br/>Antigravity Adapter"]
    Seam --> AGCLI["managers/antigravity-cli.ts<br/>Antigravity CLI Adapter"]

    Codex --> CodexStore["managers/codex/store.ts<br/>7 SQLite DBs + .jsonl/.zst + Visualizations"]
    Codex --> CodexRPC["managers/codex/app-server.ts<br/>App Server JSON-RPC Client"]

    AG --> AGStore["managers/antigravity-store.ts<br/>Shared SQLite + BFS Cascade + Residuals"]
    AGCLI --> AGStore

    Claude --> Infra["src/fs.ts & src/sqlite-compat.ts<br/>Safe Delete, Atomic JSONL, Native SQLite"]
    CodexStore --> Infra
    AGStore --> Infra
```

---

## 3. 核心 Seam：`AgentManager` 接口契约

定义位于 [`src/types.ts`](../src/types.ts)，上层 `index.ts` 与所有 Adapter 仅通过以下 6 个异步方法协作：

```ts
export interface AgentManager {
  kind: AgentKind;
  label: string;
  rootPath: string;
  isAvailable(): Promise<AvailabilityResult>;
  listProjects(options?: ListProjectsOptions): Promise<AgentProject[]>;
  listConversations(projectId: string): Promise<ConversationItem[]>;
  planDelete(projectId: string, conversationIds: string[]): Promise<DeletePlan>;
  deleteConversations(plan: DeletePlan): Promise<CleanupResult>;
  listMaintenancePlans(): Promise<MaintenancePlan[]>;
  runMaintenancePlan(actionId: string, projectIds?: string[]): Promise<CleanupResult>;
}
```

### 3.1 声明式删除流（Plan-then-Execute）

删除会话拆为两步纯数据流转，彻底消除“Adapter 内部弹交互提示 + 闭包保存临时删除计划”的隐式时序耦合：

```mermaid
sequenceDiagram
    participant U as User / ui.ts
    participant O as index.ts
    participant M as AgentManager Adapter

    U->>O: 选中会话序号
    O->>M: planDelete(projectId, selectedIds)
    M-->>O: DeletePlan { selectedIds, cascadeCount, estimatedFreedBytes, warnings }
    O->>U: 渲染预览 + 级联影响 + 逐项确认 requiresExplicitConfirm 警告
    U-->>O: 确认执行
    O->>M: deleteConversations(plan)
    M-->>O: CleanupResult { itemCount, totalFreedBytes, details }
```

- **Codex**：在 `planDelete` 中检测是否命中 `hasLiveChildren`（子分支保护）以及在存在需 RPC 会话时是否缺少 `codex` 二进制，生成对应 `DeleteWarning`；执行时对普通会话优先走 `app-server`，对受保护项/缺失项/RPC 失败项无缝回退本地清理并同步全套 SQLite 辅助库。
- **Antigravity / Antigravity CLI**：在 `planDelete` 中预先 BFS 递归展开所有子/孙会话，将真实 `cascadeCount` 与总释放体积提前透明呈现给用户。

### 3.2 整库维度维护计划（`MaintenancePlan`）

维护动作不再挂载在单个 `AgentProject` 上，而是上提到整库维度，由联合类型明确区分作用域与度量单位：

- `scope: "global"`（`GlobalMaintenancePlan`）：存储库级垃圾回收（如无主 `brain/`、`annotations/`、`visualizations/`、Codex 孤儿辅助库投影）。即使当前项目列表为空仍可执行，且单次快照扫描为 $O(1)$，上层无需维护任何私有 `actionId` 去重表。
- `scope: "project"`（`ProjectMaintenancePlan`）：按项目聚合的批量维护（如 Codex 归档、Guardian 审阅、丢失记录、断链子会话），由 Adapter 自带单/多项目描述文本与 `targets: ProjectMaintenanceEntry[]`。
- `impact: MaintenanceImpact`：显式区分 `{ kind: "bytes"; totalBytes }` 与 `{ kind: "count"; totalCount }`，UI 无需按字符串猜展示格式。

### 3.3 正交会话模型（`ConversationItem`）

`ConversationItem` 将原本互斥覆盖的单一枚举拆解为 4 个正交领域属性，展示徽章与配色全部收口在 `src/ui.ts` 的 `getConversationBadge`：

| 属性 | 取值 | 领域语义 |
|---|---|---|
| `lifecycle` | `"active" \| "archived"` | 会话生命周期阶段 |
| `origin` | `"user" \| "guardian" \| "cli-exec" \| "subagent"` | 会话发起来源 |
| `integrity` | `"ok" \| "missing-file"` | 元数据记录与主体存储是否完整 |
| `lineage` | `{ parent?: ConversationParentRef; hasLiveChildren?: boolean }` | 父子派生谱系与分支依赖保护 |

---

## 4. 关键内部深模块

### 4.1 Codex 子系统（`src/managers/codex/`）

收敛为 3 个职责单一的模块：

1. **`store.ts`（`CodexStore`）**
   - 以构造参数 `codexRoot` 驱动所有路径，支持测试隔离。
   - **单一事实源 `CODEX_DB_SPECS`**：集中声明 `state_*.sqlite`、`thread_history_*.sqlite`、`logs_*.sqlite`、`queue_*.sqlite`、`memories_*.sqlite`、`memories_v2_*.sqlite`、`goals_*.sqlite` 的表与列映射，同时驱动“删除单会话同步清理”与“全局孤儿记录清理”，避免两处漂移。
   - **双形态 Rollout 扫描**：同时识别 `.jsonl` 与冷压缩 `.jsonl.zst`（忽略 `.tmp`）；头部元数据对 `.jsonl` 分块读取、对 `.jsonl.zst` 采用 `zlib.createZstdDecompress()` 流式读满头部立即销毁，避免大文件 OOM。
   - **防误删守卫**：`loadDbData` 失败不吞错并标记 `dbHealthy = false`；当 `!dbHealthy` 或 `liveIds.size === 0` 时坚决阻断孤儿清理；`_live_ids` 与 UUID 统一按小写比对。
2. **`app-server.ts`（`CodexAppServer`）**
   - 统一负责二进制探测与 `codex app-server --listen stdio://` 的 JSON-RPC 生命周期。
   - Windows `.cmd`/`.bat` 经 `cmd.exe /d /s /c` 安全启动；独立单请求超时，中途失败/超时保留已成功的 `deletedIds`，避免上层二次误回退。
3. **`index.ts`（`createCodexManager`）**
   - 薄 Adapter，接收 `{ rootPath?, appServer? }` 选项并将 `CodexStore` + `CodexAppServer` 适配为 `AgentManager`。

### 4.2 Antigravity 共享存储模块（`src/managers/antigravity-store.ts`）

`antigravity`（桌面端）与 `antigravity-cli`（终端版）共享同一套底层存储布局，差异仅在于工作区归属与标题来源（`config/projects/*.json` vs `history.jsonl` + `transcript.jsonl`）。两者共用 `AntigravityStore`：

- 单次只读快照加载 `conversation_summaries.db`（附带 `dbHealthy` 状态）；
- BFS 递归收集任意深度的子/孙会话后代集合，确保预告、物理删、DB 删完全一致；
- 事务性同步清理 `conversation_summaries`、`conversations_fts`（无触发器）与 `conversation_parents`；
- 统一的容错 URI 解析（防 `decodeURIComponent` 抛 `URIError`）与小写 UUID 残留检测。

### 4.3 运行时兼容与基础设施

- **`src/sqlite-compat.ts`**：自动探测 Bun 原生 `bun:sqlite` 或 Node 22.5+ 内置 `node:sqlite`，对上层提供统一的 `SqliteDb` 接口；可写连接自动执行 `PRAGMA busy_timeout = 5000`，并提供 `finalizeStatements()` 以便 `VACUUM` 前安全释放预编译语句。
- **`src/fs.ts`**：提供严格子路径 + `realpath` 校验的 `assertPathAllowed`、归一化去重与父子路径收敛的 `deletePaths`、同目录临时文件 + `renameSync` 原子写的 `writeJsonLines`，以及无 `shell: true` 注入风险的跨平台目录打开与命令执行工具。

---

## 5. 领域术语表（Glossary）

| 术语 | 定义 |
|---|---|
| **Agent Store** | 某款 AI 编程工具在本地维护的持久化会话数据与关联产物集合，对应一个 `AgentManager` 实例。 |
| **Workspace Group** | 按工作区归类的一组会话（代码类型 `AgentProject`）。区分有物理目录的真实工作区与无目录的虚拟全局分组（`isVirtual: true, rootPath: null`）。 |
| **Conversation** | 一次完整对话记录，包含正交的生命周期、来源、完整性与谱系属性。 |
| **Detached Child（断链子会话）** | 父会话已被删除、但自身内容仍然存在的子会话。删除它会丢失真实子会话内容，与纯垃圾回收有本质区别。 |
| **Unreferenced Artifact（无主残留产物）** | 磁盘上已不被任何存活会话引用的附属目录或文件（如孤儿 `brain/`、`annotations/`、`visualizations/`）。 |
| **Stale Auxiliary Record（过期辅助记录）** | 辅助 SQLite 库中引用了已删除会话 ID 的投影、队列、记忆或日志行。 |
| **Deletion Plan** | 执行删除前生成的只读影响评估承诺，包含直接删除项、级联计数、预计释放体积与显式确认警告。 |
| **Maintenance Plan** | 面向整库或按工作区聚合的维护方案，明确声明作用域（`global` / `project`）与影响度量（字节或条数）。 |

---

## 6. 接入新 Agent Adapter 指南

新增一款 Agent（如 Cursor、OpenCode、Windsurf）只需 3 步：

1. 在 `src/types.ts` 的 `AgentKind` 联合类型中追加标识；
2. 在 `src/managers/<agent>.ts` 实现工厂函数 `create<Agent>Manager(options?) => AgentManager`：
   - 允许通过 `options.rootPath` 注入自定义目录以便编写沙箱测试；
   - 将私有路径、索引映射与快照缓存留在模块内部，不泄漏给上层；
   - 所有物理删除必须经过 `src/fs.ts:deletePaths(targets, allowedRoots)`；
   - 仅返回非空且可执行的 `MaintenancePlan`；
3. 在 `src/index.ts` 的 `createManagers()` 注册该 Adapter，并在 `src/managers/<agent>.test.ts` 中基于 `os.tmpdir()` 补充生命周期与异常保护测试。
