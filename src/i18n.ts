export type Locale = "en" | "zh";

const RUNTIME_LOCALE = Intl.DateTimeFormat().resolvedOptions().locale;

function isChineseLocale(raw: string): boolean {
  return /^zh(?:$|[_.-])/i.test(raw.trim());
}

export function detectLocale(
  env: Record<string, string | undefined> = process.env,
  runtimeLocale: string = RUNTIME_LOCALE,
): Locale {
  for (const key of ["LC_ALL", "LC_MESSAGES", "LANG"] as const) {
    const value = env[key]?.trim();
    if (value) {
      return isChineseLocale(value) ? "zh" : "en";
    }
  }

  return isChineseLocale(runtimeLocale) ? "zh" : "en";
}

export function getLocale(): Locale {
  return detectLocale();
}

const en = {
  cli: {
    help: (version: string) => `agent-session-shed (agss) v${version}

Inspect, delete, and clean up local session data across:
  - Claude Code      (~/.claude/projects)
  - Codex            (~/.codex)
  - Antigravity      (~/.gemini/antigravity)
  - Antigravity CLI  (~/.gemini/antigravity-cli)

Usage:
  agss               Launch interactive session manager
  agss --help, -h    Show this help message
  agss --version, -v Show version
`,
    errorPrefix: "Error:",
  },
  common: {
    unknown: "Unknown",
    unknownTime: "Unknown",
    unknownReason: "Unknown reason",
    unknownError: "Unknown error",
    notFound: (target: string) => `Not found: ${target}`,
    sessionFallback: (shortId: string) => `Session ${shortId}`,
    deletedTag: "(deleted)",
    deletedParent: (shortId: string) => `${shortId} (deleted)`,
    sqliteUnavailable:
      "Native SQLite support is unavailable (requires Node 22.5+ or Bun)",
  },
  fs: {
    unauthorizedPath: (targetPath: string) =>
      `Refused to delete unauthorized path: ${targetPath}`,
    partialDeleteFailed: (
      freedBytes: number,
      failedCount: number,
      summary: string,
    ) =>
      `Partial deletion failed (freed ${freedBytes} bytes, ${failedCount} failed): ${summary}`,
    invalidControlChars: "Command argument contains invalid control characters",
  },
  sqlite: {
    loadFailed: (reason: string) =>
      `Unable to load SQLite module (requires Node 22.5+ or Bun): ${reason}`,
  },
  ui: {
    recordCount: (count: number) =>
      `${count} ${count === 1 ? "record" : "records"}`,
    appTitle: "Agent Session Manager",
    available: "Available",
    unavailable: (reason: string) => `Unavailable: ${reason}`,
    statusLabel: "Status",
    rootLabel: "Root",
    selectManagerHint:
      "Tab/Shift+Tab to switch, Enter to open, Ctrl+O for folder, q to quit",
    unknownItemCount: "Unknown",
    itemCount: (count: number) =>
      `${String(count).padStart(4)} ${count === 1 ? "item " : "items"}`,
    virtualGroup: "(virtual)",
    projectsHeading: "Projects",
    badges: {
      missingFile: "Missing",
      branchProtected: "Protected",
      orphanSubagent: "Orphan",
      archivedSubagent: "Archived Sub",
      archived: "Archived",
      guardian: "Guardian",
      cliExec: "CLI Exec",
      subagent: "Subagent",
      active: "Active",
    },
    columns: {
      index: "  #",
      status: "Status",
      updated: "Updated",
      size: "  Size",
      titlePreview: "Title / Preview",
      parent: "Parent",
    },
    projectLabel: "Project",
    totalItems: (count: number) =>
      `(${count} ${count === 1 ? "item" : "items"})`,
    emptyProject: "No sessions found",
    deletePreviewHeading: "Items to delete:",
    parentNote: (title: string) => `(Parent: ${title})`,
    selectedItemsLabel: (count: number) => `  Selected:           ${count}`,
    cascadedSubagentsLabel: (count: number) => `+${count}`,
    cascadedRowPrefix: "  Cascaded subagents: ",
    estimatedSpacePrefix: "  Estimated space:    ",
    maintenanceMenuHeading: "Maintenance Actions",
    maintenancePreviewHeading: (title: string, count: number) =>
      `${title} — ${count} ${count === 1 ? "item" : "items"} to clean:`,
    moreItems: (count: number) => `... and ${count} more`,
    batchHeading: (label: string) => `Batch: ${label}`,
    selectedProjects: (count: number) => `  Selected projects: ${count}`,
    estimatedImpact: (impactText: string) =>
      `  Estimated impact:  ${impactText}`,
  },
  flow: {
    impactCountLabel: "Estimated items",
    impactSpaceLabel: "Estimated space",
    confirmProceed: "Proceed? (y/N): ",
    confirmShort: "Confirm? (y/N): ",
    confirmExecute: "Execute? (y/N): ",
    confirmContinue: "Continue anyway? (y/N): ",
    confirmDelete: (count: number) =>
      `Delete ${count} ${count === 1 ? "item" : "items"}? (y/N): `,
    spinnerDone: (text: string) => `${text} done`,
    spinnerFail: (text: string) => `${text} failed`,
    maintenanceDone: (
      label: string,
      count: number,
      freedText: string | null,
      isBatch: boolean,
    ) => {
      const unit = count === 1 ? "item" : "items";
      const freed = freedText ? `, freed ${freedText}` : "";
      return isBatch
        ? `Batch ${label} completed: ${count} ${unit}${freed}`
        : `${label} completed: ${count} ${unit}${freed}`;
    },
    moreResults: (count: number) => `... and ${count} more results`,
    nothingToClean: (label: string) => `Nothing to clean for ${label}.`,
    skippedMaintenance: (label: string) => `Skipped maintenance: ${label}`,
    runningMaintenance: (managerLabel: string, planLabel: string) =>
      `Running ${managerLabel} - ${planLabel}`,
    promptSelectProjectForMaintenance:
      "\n  Select projects (# / all / Enter back / Ctrl+O open): ",
    noProjectSelected: "No project selected.",
    nothingToCleanInSelected: (label: string) =>
      `Nothing to clean for ${label} in selected projects.`,
    batchMaintenanceSummary: (projectCount: number, planLabel: string) =>
      `Run [${planLabel}] across ${projectCount} projects`,
    cancelledBatchMaintenance: (planLabel: string) =>
      `Cancelled batch ${planLabel}`,
    runningBatchMaintenance: (projectCount: number, planLabel: string) =>
      `Running ${planLabel} across ${projectCount} projects`,
    noMaintenanceActions: "No maintenance actions available for this manager.",
    promptSelectMaintenance:
      "\n  Select actions (# / all / Enter back): ",
    noMaintenanceSelected: "No maintenance action selected.",
    maintenanceAlreadyClean: (label: string) =>
      `${label} no longer needs cleanup; skipped.`,
    loadingProject: (managerLabel: string, projectName: string) =>
      `Loading ${managerLabel} sessions: ${projectName}`,
    loadedProject: (projectName: string, count: number) =>
      `Loaded ${count} ${count === 1 ? "item" : "items"} in ${projectName}`,
    failedProject: (projectName: string) => `Failed to load ${projectName}`,
    promptDeleteItems:
      "\n  Delete items (# / all / Enter back / Ctrl+O open): ",
    noItemSelected: "No item selected.",
    cancelledDelete: "Deletion cancelled.",
    deleteSummaryWithCascade: (
      selected: number,
      cascade: number,
      total: number,
    ) =>
      `Delete ${selected} selected ${selected === 1 ? "item" : "items"} (+${cascade} cascaded ${cascade === 1 ? "subagent" : "subagents"}, ${total} total)`,
    deleteSummary: (selected: number) =>
      `Delete ${selected} ${selected === 1 ? "item" : "items"}`,
    deletingItems: (managerLabel: string) => `Deleting ${managerLabel} items`,
    deleteDone: (count: number, freedSpace: string) =>
      `Deleted ${count} ${count === 1 ? "item" : "items"}, freed ${freedSpace}`,
    scanningProjects: (managerLabel: string) =>
      `Scanning ${managerLabel} projects`,
    scannedProjects: (managerLabel: string, count: number) =>
      `Scanned ${managerLabel}: found ${count} ${count === 1 ? "project" : "projects"}`,
    scanFailed: (managerLabel: string) =>
      `Failed to scan ${managerLabel} projects`,
    noProjectsFound: (managerLabel: string) =>
      `No ${managerLabel} projects found.`,
    managerFooterTitle: (managerLabel: string) => `${managerLabel} Manager`,
    managerFooterRoot: (rootPath: string) => `Root: ${rootPath}`,
    promptSelectProject: (hasMaintenance: boolean) =>
      `\n  Select project (# / all${hasMaintenance ? " / c maintenance" : ""} / Enter back / Ctrl+O open): `,
    promptEmptyManager: (hasMaintenance: boolean) =>
      `\n  Action (${hasMaintenance ? "c maintenance / " : ""}Enter back / Ctrl+O open): `,
    exited: "Exited session manager.",
    managerUnavailable: (label: string, reason: string) =>
      `${label} is unavailable: ${reason}`,
  },
  claude: {
    fallbackPreview: "(Unable to extract first user message)",
    deletedSession: (shortId: string) => `Deleted Claude session ${shortId}`,
    noMaintenance: "No maintenance actions available for Claude",
  },
  gemini: {
    untitledSession: "(Untitled session)",
    listSessionsFailed: "gemini --list-sessions failed",
    missingRoot: "Not found: ~/.gemini",
    missingCli: "gemini CLI is not installed",
    deleteSessionFailed: (id: string) => `Failed to delete Gemini session: ${id}`,
    deletedSession: (title: string) => `Deleted Gemini session ${title}`,
    cleanTmpLabel: "Clean tmp",
    cleanTmpDesc: "Delete temporary and checkpoint data under ~/.gemini/tmp",
    cleanProjectLabel: "Clean project",
    cleanProjectDesc: "Delete project directories and index entries under ~/.gemini",
    unsupportedAction: (actionId: string) =>
      `Unsupported Gemini action: ${actionId}`,
    cleanedTmp: (slug: string) => `Cleaned Gemini tmp: ${slug}`,
    cleanedProject: (slug: string) => `Cleaned Gemini project directory: ${slug}`,
  },
  antigravityStore: {
    missingSummaryTable: "Table conversation_summaries does not exist",
    missingConversationIdCol:
      "Column conversation_id is missing from conversation_summaries",
    sqliteSkippedDb:
      "Native SQLite support is unavailable; skipped conversation_summaries.db cleanup",
    sqliteCannotCleanDb:
      "Native SQLite support is unavailable; cannot clean conversation_summaries.db",
    dbCleanupFailed: (reason: string) =>
      `Antigravity database cleanup failed: ${reason}`,
  },
  antigravity: {
    globalProjectName: "(Global & Unlinked)",
    cliGlobalProjectName: "(Global / No Workspace)",
    cascadeWarning: (count: number) =>
      `Will also cascade-delete ${count} child subagent ${count === 1 ? "session" : "sessions"}`,
    dbUnreadableAbort: (reason: string) =>
      `Antigravity database is unreadable; aborted deletion: ${reason}`,
    deletedSession: (title: string) => `Deleted Antigravity session ${title}`,
    deletedCliSession: (title: string) =>
      `Deleted Antigravity CLI session ${title}`,
    cascadedCleaned: (count: number) =>
      `Cascade-deleted ${count} child subagent ${count === 1 ? "session" : "sessions"}`,
    cliDbUnreadablePlanWarning: (reason: string) =>
      `Unable to read conversation_summaries.db (${reason}); only local files and history.jsonl will be cleaned`,
    cliDbUnreadableSkipped: (reason: string) =>
      `Unable to read conversation_summaries.db (${reason}); skipped database index cleanup`,
    cleanOrphanBrainsLabel: "Clean orphan brain directories",
    cleanOrphanBrainsDesc: (count: number) =>
      `Remove ${count} orphaned ${count === 1 ? "directory" : "directories"} under brain/ not referenced in the database`,
    cliCleanOrphanBrainsDesc: (count: number) =>
      `Remove ${count} orphaned ${count === 1 ? "directory" : "directories"} under brain/ not referenced in history or sessions`,
    cleanOrphanAnnotationsLabel: "Clean orphan annotation files",
    cleanOrphanAnnotationsDesc: (count: number) =>
      `Remove ${count} orphaned .pbtxt ${count === 1 ? "file" : "files"} under annotations/ not referenced in the database`,
    cliCleanOrphanAnnotationsDesc: (count: number) =>
      `Remove ${count} orphaned .pbtxt ${count === 1 ? "file" : "files"} under annotations/ not referenced in history or sessions`,
    dbUnreadableSkipMaintenance: (reason?: string) =>
      `Database is unreadable; skipped maintenance cleanup${reason ? `: ${reason}` : ""}`,
    cliDbUnreadableSkipMaintenance: (reason?: string) =>
      `conversation_summaries.db is unreadable; skipped maintenance cleanup${reason ? `: ${reason}` : ""}`,
    noOrphanAnnotations: "No orphaned annotation files found",
    cleanedOrphanAnnotations: (count: number, size: string) =>
      `Cleaned ${count} orphaned annotation ${count === 1 ? "file" : "files"} (${size})`,
    noOrphanBrains: "No orphaned brain directories found",
    cleanedOrphanBrain: (shortId: string, size: string) =>
      `Cleaned orphaned brain/${shortId} (${size})`,
    unsupportedAction: (label: string, actionId: string) =>
      `Unsupported maintenance action for ${label}: ${actionId}`,
  },
  codex: {
    virtualProjectLabel: "(Global / Unknown Workspace)",
    missingRoot: "Not found: ~/.codex",
    sqliteUnavailableForState:
      "SQLite is unavailable; cannot safely manage Codex state database",
    sqliteReadError:
      "SQLite is unavailable; cannot read Codex state database",
    stateDbOpenFailed: (fileName: string, reason: string) =>
      `Failed to open Codex state database (${fileName}): ${reason}`,
    stateDbMissingThreads: (fileName: string) =>
      `Codex state database (${fileName}) is missing the threads table`,
    stateDbMissingIdCol: (fileName: string) =>
      `Codex state database (${fileName}) threads table is missing the id column`,
    stateDbReadFailed: (fileName: string, reason: string) =>
      `Failed to read Codex state database (${fileName}): ${reason}`,
    missingFileTitle: (shortId: string) => `[Missing File] ${shortId}`,
    branchProtectedWarning: (count: number) =>
      `${count} selected ${count === 1 ? "session has" : "sessions have"} live child branches; Codex App Server rejects deleting referenced parents, so database records must be cleaned directly.`,
    branchProtectedConfirm:
      "Force-remove branch references and delete via database? (y/N): ",
    missingCodexBinWarning:
      "codex binary not found (cannot call App Server thread/delete); will fall back to offline cleanup (remove local files and sync SQLite databases).",
    missingCodexBinConfirm:
      "Fall back to offline cleanup (remove files and sync SQLite databases)? (y/N): ",
    stateDbUnhealthyWarning: (reason: string) =>
      `Codex state database could not be read (${reason}); only local files and readable auxiliary databases will be cleaned.`,
    busyThreadsWarning: (count: number) =>
      `${count} selected ${count === 1 ? "session appears" : "sessions appear"} to have an active writer lock; locked sessions will be skipped during deletion.`,
    activeReasonLoaded: "currently loaded in App Server",
    activeReasonWriterLocked: "writer lock is held",
    activeReasonLoadedAndLocked:
      "currently loaded in App Server and writer lock is held",
    skippedActiveThread: (title: string, reason: string) =>
      `Skipped active session: ${title} (${reason})`,
    skippedHasLiveDescendants: (title: string, count: number) =>
      `Skipped ${title} (${count} live child ${count === 1 ? "session" : "sessions"} outside selection)`,
    residualSummary: (count: number) =>
      `Post-delete check found ${count} residual ${count === 1 ? "entry" : "entries"} (no automatic repair performed):`,
    residualItem: (shortId: string, store: string) => `  - ${shortId}: ${store}`,
    appServerNotice: (error: string) => `App Server: ${error}`,
    deletedViaAppServer: (title: string) => `Deleted via App Server: ${title}`,
    noteBranchUnlinked: " (unlinked branch and deleted)",
    noteMissingCursor: " (cleaned DB records and residuals)",
    noteOfflineCleanup: " (offline cleanup)",
    deletedLocally: (title: string, note: string) =>
      `Cleaned locally: ${title}${note}`,
    dbSyncWarning: (err: string) => `Database sync warning: ${err}`,
    dbSyncSuccess: "Synced SQLite records and indexes",
    dbOpenFailed: (fileName: string, reason: string) =>
      `${fileName}: failed to open (${reason})`,
    dbCleanFailed: (fileName: string, reason: string) =>
      `${fileName}: cleanup failed (${reason})`,
    dbCleanedRows: (fileName: string, count: number) =>
      `${fileName}: cleaned ${count} orphan ${count === 1 ? "row" : "rows"}`,
    orphanInspectBlockedDb:
      "State database is unreadable; blocked orphan data inspection",
    orphanInspectBlockedNoLive:
      "No live sessions found; skipped orphan data inspection to prevent data loss",
    orphanInspectBlockedSqlite: "SQLite is unavailable in this runtime",
    orphanCleanBlockedDb:
      "State database is unreadable; blocked orphan database cleanup to prevent data loss",
    orphanCleanBlockedNoLive:
      "No live sessions found; blocked orphan database cleanup to prevent data loss",
    orphanCleanBlockedSqlite:
      "SQLite is unavailable; cannot clean orphan database records",
    orphanVisBlockedDb:
      "State database is unreadable; blocked orphan visualization cleanup to prevent data loss",
    orphanVisBlockedNoLive:
      "No live sessions found; blocked orphan visualization cleanup to prevent data loss",
    noOrphanDbRecords: "No orphan database records found",
    noOrphanVis: "No orphan visualization directories found",
    cleanedOrphanVis: (count: number, freed: string) =>
      `Cleaned ${count} orphan visualization ${count === 1 ? "directory" : "directories"}, freed ${freed}`,
    unsupportedAction: (actionId: string) =>
      `Unsupported Codex maintenance action: ${actionId}`,
    nothingForRule: (label: string) => `No items to clean for ${label}`,
    cleanOrphanVisLabel: "Clean orphan visualizations",
    cleanOrphanVisDesc: (count: number) =>
      `Remove ${count} orphaned ${count === 1 ? "directory" : "directories"} under ~/.codex/visualizations with no matching session`,
    cleanOrphanDbLabel: "Clean orphan DB projections & logs",
    cleanOrphanDbDesc: (count: number, dbList: string) =>
      `Remove ${count} orphaned thread ${count === 1 ? "record" : "records"} from auxiliary databases and reclaim space [${dbList}]`,
    rules: {
      cleanArchived: {
        label: "Clean archived sessions",
        describe: (projectCount: number, itemCount: number) =>
          projectCount > 1
            ? `Delete ${itemCount} archived sessions across ${projectCount} projects (skips branch-protected sessions)`
            : `Delete ${itemCount} archived ${itemCount === 1 ? "session" : "sessions"} in this project (skips branch-protected sessions)`,
        detail: (count: number, freed: string) =>
          count > 0
            ? `Cleaned ${count} archived Codex ${count === 1 ? "session" : "sessions"}, freed ${freed}`
            : "No archived Codex sessions to clean",
      },
      cleanGuardians: {
        label: "Clean guardian reviews",
        describe: (projectCount: number, itemCount: number) =>
          projectCount > 1
            ? `Delete ${itemCount} Guardian review sessions across ${projectCount} projects (skips branch-protected sessions)`
            : `Delete ${itemCount} Guardian review ${itemCount === 1 ? "session" : "sessions"} in this project`,
        detail: (count: number, freed: string) =>
          `Cleaned ${count} Guardian review ${count === 1 ? "session" : "sessions"}, freed ${freed}`,
      },
      cleanMissingFiles: {
        label: "Clean missing-file records",
        describe: (projectCount: number, itemCount: number) =>
          projectCount > 1
            ? `Remove ${itemCount} stale records with missing files and leftover visualizations across ${projectCount} projects`
            : `Remove ${itemCount} stale ${itemCount === 1 ? "record" : "records"} with missing files and leftover visualizations`,
        detail: (count: number, freed: string | null) =>
          freed
            ? `Removed ${count} missing-file ${count === 1 ? "record" : "records"} and visualizations, freed ${freed}`
            : `Removed ${count} missing-file ${count === 1 ? "record" : "records"} from SQLite and indexes`,
      },
      cleanOrphans: {
        label: "Clean orphan subagents",
        describe: (projectCount: number, itemCount: number) =>
          projectCount > 1
            ? `Delete ${itemCount} orphaned child sessions whose parent was deleted across ${projectCount} projects`
            : `Delete ${itemCount} orphaned child ${itemCount === 1 ? "session" : "sessions"} whose parent was deleted`,
        detail: (count: number, freed: string) =>
          `Cleaned ${count} orphaned child ${count === 1 ? "session" : "sessions"}, freed ${freed}`,
      },
    },
    appServer: {
      launchFailed: (reason: string) =>
        `Failed to launch Codex App Server: ${reason}`,
      processError: (reason: string) =>
        `Codex App Server process error: ${reason}`,
      stdinError: (reason: string) =>
        `Codex App Server stdin error: ${reason}`,
      exitedEarlySignal: (signal: string) =>
        `Codex App Server exited early (signal ${signal})`,
      exitedEarlyCode: (code: number | string) =>
        `Codex App Server exited early (exit code ${code})`,
      processEnded: "Codex App Server process has ended",
      timeout: (timeoutMs: number, method: string) =>
        `Codex App Server request timed out (${timeoutMs}ms): ${method}`,
      writeFailed: (reason: string) =>
        `Failed to write request to Codex App Server: ${reason}`,
      initFailed: (detail: string) => `Initialization failed: ${detail}`,
      binNotFound: "codex binary not found",
    },
  },
};

export type Messages = typeof en;

const zh: Messages = {
  cli: {
    help: (version: string) => `agent-session-shed (agss) v${version}

查看、删除和清理以下工具的本地会话数据：
  - Claude Code      (~/.claude/projects)
  - Codex            (~/.codex)
  - Antigravity      (~/.gemini/antigravity)
  - Antigravity CLI  (~/.gemini/antigravity-cli)

用法:
  agss               启动交互式会话管理器
  agss --help, -h    查看帮助信息
  agss --version, -v 查看版本号
`,
    errorPrefix: "错误:",
  },
  common: {
    unknown: "未知",
    unknownTime: "未知时间",
    unknownReason: "未知原因",
    unknownError: "未知错误",
    notFound: (target: string) => `未找到 ${target}`,
    sessionFallback: (shortId: string) => `会话 ${shortId}`,
    deletedTag: "(已删除)",
    deletedParent: (shortId: string) => `${shortId} (已删除)`,
    sqliteUnavailable: "当前运行环境缺少原生 SQLite 支持 (需要 Node 22.5+ 或 Bun)",
  },
  fs: {
    unauthorizedPath: (targetPath: string) => `拒绝删除未授权路径: ${targetPath}`,
    partialDeleteFailed: (
      freedBytes: number,
      failedCount: number,
      summary: string,
    ) =>
      `部分路径删除失败（已释放 ${freedBytes} 字节，失败 ${failedCount} 项）: ${summary}`,
    invalidControlChars: "命令参数包含非法控制字符",
  },
  sqlite: {
    loadFailed: (reason: string) =>
      `当前环境无法加载 SQLite 模块，请使用 Node 22.5+ 或 Bun 运行: ${reason}`,
  },
  ui: {
    recordCount: (count: number) => `${count} 条记录`,
    appTitle: "多 Agent 会话管理器",
    available: "可用",
    unavailable: (reason: string) => `不可用: ${reason}`,
    statusLabel: "状态",
    rootLabel: "根目录",
    selectManagerHint: "Tab/Shift+Tab 切换，Enter 进入，Ctrl+O 打开，q 退出",
    unknownItemCount: "未知条目",
    itemCount: (count: number) => `${String(count).padStart(4)} 个条目`,
    virtualGroup: "(虚拟分组)",
    projectsHeading: "项目列表",
    badges: {
      missingFile: "文件缺失",
      branchProtected: "子分支保护",
      orphanSubagent: "孤儿子会话",
      archivedSubagent: "归档子会话",
      archived: "已归档",
      guardian: "Guardian",
      cliExec: "CLI Exec",
      subagent: "子会话",
      active: "活跃",
    },
    columns: {
      index: "  序号",
      status: "状态",
      updated: "更新时间",
      size: "  大小",
      titlePreview: "会话标题 / 预览",
      parent: "父会话",
    },
    projectLabel: "项目",
    totalItems: (count: number) => `(共 ${count} 个条目)`,
    emptyProject: "当前没有可管理条目",
    deletePreviewHeading: "将删除以下条目:",
    parentNote: (title: string) => `(父会话: ${title})`,
    selectedItemsLabel: (count: number) => `  选中条目:     ${count} 个`,
    cascadedSubagentsLabel: (count: number) => `+${count} 个`,
    cascadedRowPrefix: "  级联子会话:   ",
    estimatedSpacePrefix: "  预计释放空间: ",
    maintenanceMenuHeading: "快捷清理动作列表",
    maintenancePreviewHeading: (title: string, count: number) =>
      `${title} — 将清理以下 ${count} 个条目:`,
    moreItems: (count: number) => `... 以及另外 ${count} 个条目`,
    batchHeading: (label: string) => `批量 ${label}`,
    selectedProjects: (count: number) => `  选定项目数: ${count} 个`,
    estimatedImpact: (impactText: string) => `  预计处理:   ${impactText}`,
  },
  flow: {
    impactCountLabel: "预计处理条目",
    impactSpaceLabel: "预计释放空间",
    confirmProceed: "确认继续？(y/N): ",
    confirmShort: "确认？(y/N): ",
    confirmExecute: "确认执行？(y/N): ",
    confirmContinue: "仍要继续？(y/N): ",
    confirmDelete: (count: number) => `确认删除 ${count} 个条目？(y/N): `,
    spinnerDone: (text: string) => `${text} 完成`,
    spinnerFail: (text: string) => `${text} 失败`,
    maintenanceDone: (
      label: string,
      count: number,
      freedText: string | null,
      isBatch: boolean,
    ) => {
      const freed = freedText ? `，释放 ${freedText}` : "";
      return isBatch
        ? `批量 ${label} 完成！共处理 ${count} 个条目${freed}`
        : `${label} 完成，处理 ${count} 个条目${freed}`;
    },
    moreResults: (count: number) => `... 以及另外 ${count} 条结果`,
    nothingToClean: (label: string) => `当前没有需要清理的 ${label}。`,
    skippedMaintenance: (label: string) => `已跳过维护动作: ${label}`,
    runningMaintenance: (managerLabel: string, planLabel: string) =>
      `执行 ${managerLabel} - ${planLabel}`,
    promptSelectProjectForMaintenance:
      "\n  选择项目 (序号 / all / Enter 返回 / Ctrl+O 打开): ",
    noProjectSelected: "未选中任何项目。",
    nothingToCleanInSelected: (label: string) =>
      `所选项目中没有需要清理的 ${label}。`,
    batchMaintenanceSummary: (projectCount: number, planLabel: string) =>
      `在 ${projectCount} 个项目中批量执行 [${planLabel}]`,
    cancelledBatchMaintenance: (planLabel: string) =>
      `已取消批量执行 ${planLabel}`,
    runningBatchMaintenance: (projectCount: number, planLabel: string) =>
      `正在对 ${projectCount} 个项目执行 ${planLabel}`,
    noMaintenanceActions: "当前管理器没有可执行的快捷维护动作。",
    promptSelectMaintenance: "\n  选择清理动作 (序号 / all / Enter 返回): ",
    noMaintenanceSelected: "未选中任何维护动作。",
    maintenanceAlreadyClean: (label: string) => `${label} 已无需清理，已跳过。`,
    loadingProject: (managerLabel: string, projectName: string) =>
      `读取 ${managerLabel} 项目会话: ${projectName}`,
    loadedProject: (projectName: string, count: number) =>
      `已读取 ${projectName} 的 ${count} 个条目`,
    failedProject: (projectName: string) => `读取 ${projectName} 失败`,
    promptDeleteItems: "\n  删除条目 (序号 / all / Enter 返回 / Ctrl+O 打开): ",
    noItemSelected: "未选中任何条目。",
    cancelledDelete: "已取消删除。",
    deleteSummaryWithCascade: (
      selected: number,
      cascade: number,
      total: number,
    ) =>
      `将删除 ${selected} 个选中条目（含级联 ${cascade} 个子会话，共 ${total} 个）`,
    deleteSummary: (selected: number) => `将删除 ${selected} 个条目`,
    deletingItems: (managerLabel: string) => `删除 ${managerLabel} 条目`,
    deleteDone: (count: number, freedSpace: string) =>
      `删除完成，处理 ${count} 个条目，释放 ${freedSpace}`,
    scanningProjects: (managerLabel: string) => `扫描 ${managerLabel} 项目`,
    scannedProjects: (managerLabel: string, count: number) =>
      `已扫描 ${managerLabel}，找到 ${count} 个项目`,
    scanFailed: (managerLabel: string) => `扫描 ${managerLabel} 项目失败`,
    noProjectsFound: (managerLabel: string) => `没有发现 ${managerLabel} 项目。`,
    managerFooterTitle: (managerLabel: string) => `${managerLabel} 管理器`,
    managerFooterRoot: (rootPath: string) => `根目录: ${rootPath}`,
    promptSelectProject: (hasMaintenance: boolean) =>
      `\n  选择项目 (序号 / all${hasMaintenance ? " / c 快捷清理" : ""} / Enter 返回 / Ctrl+O 打开): `,
    promptEmptyManager: (hasMaintenance: boolean) =>
      `\n  选择操作 (${hasMaintenance ? "c 快捷清理 / " : ""}Enter 返回 / Ctrl+O 打开): `,
    exited: "已退出会话管理器。",
    managerUnavailable: (label: string, reason: string) =>
      `${label} 当前不可用: ${reason}`,
  },
  claude: {
    fallbackPreview: "(无法提取首条真实用户消息)",
    deletedSession: (shortId: string) => `已删除 Claude 会话 ${shortId}`,
    noMaintenance: "Claude 暂无额外维护动作",
  },
  gemini: {
    untitledSession: "(无标题会话)",
    listSessionsFailed: "gemini --list-sessions 执行失败",
    missingRoot: "未找到 ~/.gemini",
    missingCli: "未安装 gemini CLI",
    deleteSessionFailed: (id: string) => `删除 Gemini 会话失败: ${id}`,
    deletedSession: (title: string) => `已删除 Gemini 会话 ${title}`,
    cleanTmpLabel: "清理 tmp",
    cleanTmpDesc: "删除项目在 ~/.gemini/tmp 下的临时与 checkpoint 数据",
    cleanProjectLabel: "清理项目",
    cleanProjectDesc: "删除项目在 ~/.gemini 下的项目目录与索引",
    unsupportedAction: (actionId: string) => `Gemini 不支持动作: ${actionId}`,
    cleanedTmp: (slug: string) => `已清理 Gemini tmp: ${slug}`,
    cleanedProject: (slug: string) => `已清理 Gemini 项目目录: ${slug}`,
  },
  antigravityStore: {
    missingSummaryTable: "conversation_summaries 表不存在",
    missingConversationIdCol: "conversation_summaries 缺少 conversation_id 列",
    sqliteSkippedDb:
      "当前运行环境缺少原生 SQLite 支持，已跳过 conversation_summaries.db 索引清理",
    sqliteCannotCleanDb:
      "当前运行环境缺少原生 SQLite 支持，无法清理 conversation_summaries.db",
    dbCleanupFailed: (reason: string) => `Antigravity 数据库清理失败: ${reason}`,
  },
  antigravity: {
    globalProjectName: "(全局与未关联会话)",
    cliGlobalProjectName: "(全局或无工作区)",
    cascadeWarning: (count: number) =>
      `将同步级联删除 ${count} 个关联的子 Agent 会话`,
    dbUnreadableAbort: (reason: string) =>
      `Antigravity 数据库不可读，已中止删除: ${reason}`,
    deletedSession: (title: string) => `已删除 Antigravity 会话 ${title}`,
    deletedCliSession: (title: string) =>
      `已删除 Antigravity CLI 会话 ${title}`,
    cascadedCleaned: (count: number) =>
      `已联动级联清理 ${count} 个子 Agent 会话`,
    cliDbUnreadablePlanWarning: (reason: string) =>
      `当前无法读取 conversation_summaries.db（${reason}），仅清理本地文件与 history.jsonl`,
    cliDbUnreadableSkipped: (reason: string) =>
      `当前无法读取 conversation_summaries.db（${reason}），已跳过数据库索引清理`,
    cleanOrphanBrainsLabel: "清理残留 brain 目录",
    cleanOrphanBrainsDesc: (count: number) =>
      `删除 brain 目录下在数据库中已无记录的 ${count} 个残留目录`,
    cliCleanOrphanBrainsDesc: (count: number) =>
      `删除 brain 目录下在历史记录或会话列表中已不存在的 ${count} 个残留目录`,
    cleanOrphanAnnotationsLabel: "清理残留 annotations 文件",
    cleanOrphanAnnotationsDesc: (count: number) =>
      `删除 annotations 目录下在数据库中已无记录的 ${count} 个孤儿 .pbtxt 文件`,
    cliCleanOrphanAnnotationsDesc: (count: number) =>
      `删除 annotations 目录下在历史记录或会话列表中已不存在的 ${count} 个孤儿 .pbtxt 文件`,
    dbUnreadableSkipMaintenance: (reason?: string) =>
      `数据库不可读，已跳过维护清理${reason ? `: ${reason}` : ""}`,
    cliDbUnreadableSkipMaintenance: (reason?: string) =>
      `conversation_summaries.db 不可读，已跳过维护清理${reason ? `: ${reason}` : ""}`,
    noOrphanAnnotations: "没有发现残留 annotations 文件",
    cleanedOrphanAnnotations: (count: number, size: string) =>
      `已清理 ${count} 个孤儿 annotations 文件 (${size})`,
    noOrphanBrains: "没有发现残留 brain 目录",
    cleanedOrphanBrain: (shortId: string, size: string) =>
      `已清理残留 brain/${shortId} (${size})`,
    unsupportedAction: (label: string, actionId: string) =>
      `${label} 不支持动作: ${actionId}`,
  },
  codex: {
    virtualProjectLabel: "(全局或未知工作区)",
    missingRoot: "未找到 ~/.codex",
    sqliteUnavailableForState:
      "当前运行环境不支持 SQLite，无法安全管理 Codex state 数据库",
    sqliteReadError: "当前运行环境不支持 SQLite，无法读取 Codex state 数据库",
    stateDbOpenFailed: (fileName: string, reason: string) =>
      `无法打开 Codex state 数据库 (${fileName}): ${reason}`,
    stateDbMissingThreads: (fileName: string) =>
      `Codex state 数据库 (${fileName}) 缺少 threads 表`,
    stateDbMissingIdCol: (fileName: string) =>
      `Codex state 数据库 (${fileName}) 的 threads 表缺少 id 列`,
    stateDbReadFailed: (fileName: string, reason: string) =>
      `读取 Codex state 数据库 (${fileName}) 失败: ${reason}`,
    missingFileTitle: (shortId: string) => `[缺失文件] ${shortId}`,
    branchProtectedWarning: (count: number) =>
      `选中的条目中包含 ${count} 个受分支保护（存在存活子分支）的会话；Codex App Server 将拒绝删除被其他分支引用的对话，需要直接读写数据库解除分支依赖并清理。`,
    branchProtectedConfirm:
      "确认通过数据库操作强制解除分支依赖并清理？(y/N): ",
    missingCodexBinWarning:
      "未检测到 codex 可执行文件（无法调用官方 App Server thread/delete 接口），将改用本地脱机清理（删除文件并执行 SQLite 数据库残留同步清理）。",
    missingCodexBinConfirm:
      "是否改用本地脱机清理（删除文件并执行 SQLite 数据库残留同步清理）？(y/N): ",
    stateDbUnhealthyWarning: (reason: string) =>
      `Codex state 数据库读取异常（${reason}），仅会清理本地文件与可读辅助库。`,
    busyThreadsWarning: (count: number) =>
      `选中的条目中有 ${count} 个会话存在活跃写入锁，执行删除时将自动跳过。`,
    activeReasonLoaded: "当前已在 App Server 中加载",
    activeReasonWriterLocked: "写入锁被占用",
    activeReasonLoadedAndLocked: "当前已在 App Server 中加载且写入锁被占用",
    skippedActiveThread: (title: string, reason: string) =>
      `已跳过活跃会话: ${title}（${reason}）`,
    skippedHasLiveDescendants: (title: string, count: number) =>
      `已跳过 ${title}（存在 ${count} 个未选中的存活子会话）`,
    residualSummary: (count: number) =>
      `删除后只读校验发现 ${count} 处残留（未执行自动修复）:`,
    residualItem: (shortId: string, store: string) => `  - ${shortId}: ${store}`,
    appServerNotice: (error: string) => `App Server 提示: ${error}`,
    deletedViaAppServer: (title: string) => `已通过 App Server 删除 ${title}`,
    noteBranchUnlinked: " (已解除分支依赖并清理)",
    noteMissingCursor: " (已清理数据库游标与关联残留)",
    noteOfflineCleanup: " (脱机同步清理)",
    deletedLocally: (title: string, note: string) => `已本地清理 ${title}${note}`,
    dbSyncWarning: (err: string) => `数据库同步警告: ${err}`,
    dbSyncSuccess: "已同步清理 SQLite 数据库关联记录与索引",
    dbOpenFailed: (fileName: string, reason: string) =>
      `${fileName} 打开失败: ${reason}`,
    dbCleanFailed: (fileName: string, reason: string) =>
      `${fileName} 清理失败: ${reason}`,
    dbCleanedRows: (fileName: string, count: number) =>
      `${fileName}: 清理 ${count} 行孤儿记录`,
    orphanInspectBlockedDb: "state 数据库不可读，已阻断孤儿数据检测",
    orphanInspectBlockedNoLive:
      "未发现任何存活会话，为防误删已跳过孤儿数据检测",
    orphanInspectBlockedSqlite: "当前运行环境不支持 SQLite",
    orphanCleanBlockedDb: "state 数据库不可读，已阻断孤儿数据库清理以防误删",
    orphanCleanBlockedNoLive:
      "未发现任何存活会话，为防止清空有效历史已阻断孤儿数据库清理",
    orphanCleanBlockedSqlite: "当前运行环境不支持 SQLite，无法执行孤儿数据库清理",
    orphanVisBlockedDb:
      "state 数据库不可读，已阻断孤儿可视化目录清理以防误删",
    orphanVisBlockedNoLive:
      "未发现任何存活会话，为防误删已阻断孤儿可视化目录清理",
    noOrphanDbRecords: "没有发现需要清理的孤儿数据库记录",
    noOrphanVis: "没有发现残留可视化目录",
    cleanedOrphanVis: (count: number, freed: string) =>
      `已清理 ${count} 个孤儿可视化目录，释放 ${freed}`,
    unsupportedAction: (actionId: string) => `Codex 不支持维护动作: ${actionId}`,
    nothingForRule: (label: string) => `没有需要清理的${label}条目`,
    cleanOrphanVisLabel: "清理残留可视化目录",
    cleanOrphanVisDesc: (count: number) =>
      `删除 ~/.codex/visualizations 下已无对应会话的 ${count} 个孤儿残留目录`,
    cleanOrphanDbLabel: "清理残留数据库投影与日志",
    cleanOrphanDbDesc: (count: number, dbList: string) =>
      `清理已删除会话在数据库中的 ${count} 个孤儿记录并压缩空间 [${dbList}]`,
    rules: {
      cleanArchived: {
        label: "清理归档会话",
        describe: (projectCount: number, itemCount: number) =>
          projectCount > 1
            ? `在 ${projectCount} 个项目中清理 ${itemCount} 个已归档会话（自动跳过受分支保护会话）`
            : `删除该项目下 ${itemCount} 个已归档会话（自动跳过受分支保护会话）`,
        detail: (count: number, freed: string) =>
          count > 0
            ? `已清理 ${count} 个 Codex 归档会话，释放 ${freed}`
            : "没有需要清理的 Codex 归档会话",
      },
      cleanGuardians: {
        label: "清理审阅会话",
        describe: (projectCount: number, itemCount: number) =>
          projectCount > 1
            ? `在 ${projectCount} 个项目中清理 ${itemCount} 个 Guardian review 审查会话（自动跳过受分支保护会话）`
            : `删除该项目下由系统自动发起的 ${itemCount} 个 Guardian review 审查会话`,
        detail: (count: number, freed: string) =>
          `已清理 ${count} 个 Guardian 审阅会话，释放 ${freed}`,
      },
      cleanMissingFiles: {
        label: "清理丢失记录",
        describe: (projectCount: number, itemCount: number) =>
          projectCount > 1
            ? `在 ${projectCount} 个项目中移除 ${itemCount} 条本地文件已不存在的失效记录及关联可视化残留`
            : `移除数据库中本地文件已不存在的 ${itemCount} 条失效记录及关联可视化残留`,
        detail: (count: number, freed: string | null) =>
          freed
            ? `已移除 ${count} 条丢失记录并清理关联可视化目录，释放 ${freed}`
            : `已成功从 SQLite 数据库与索引中移除 ${count} 条丢失记录`,
      },
      cleanOrphans: {
        label: "清理孤儿会话",
        describe: (projectCount: number, itemCount: number) =>
          projectCount > 1
            ? `在 ${projectCount} 个项目中清理 ${itemCount} 个父节点已删除的断链子会话`
            : `清理父节点已被删除的 ${itemCount} 个断链子会话`,
        detail: (count: number, freed: string) =>
          `已清理 ${count} 个孤儿子会话，释放 ${freed}`,
      },
    },
    appServer: {
      launchFailed: (reason: string) => `无法启动 Codex App Server: ${reason}`,
      processError: (reason: string) => `Codex App Server 进程错误: ${reason}`,
      stdinError: (reason: string) => `Codex App Server stdin 错误: ${reason}`,
      exitedEarlySignal: (signal: string) =>
        `Codex App Server 提前退出 (信号 ${signal})`,
      exitedEarlyCode: (code: number | string) =>
        `Codex App Server 提前退出 (退出码 ${code})`,
      processEnded: "Codex App Server 进程已结束",
      timeout: (timeoutMs: number, method: string) =>
        `Codex App Server 请求超时 (${timeoutMs}ms): ${method}`,
      writeFailed: (reason: string) =>
        `向 Codex App Server 写入请求失败: ${reason}`,
      initFailed: (detail: string) => `初始化失败: ${detail}`,
      binNotFound: "未找到 codex 可执行文件",
    },
  },
};

const DICTIONARIES: Record<Locale, Messages> = { en, zh };

export function t(locale: Locale = getLocale()): Messages {
  return DICTIONARIES[locale];
}
