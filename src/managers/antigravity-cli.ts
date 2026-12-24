import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  deletePaths,
  getHomePath,
  getPathSize,
  normalizePath,
  pathExists,
  readJsonLines,
  writeJsonLines,
} from "../fs.ts";
import { cleanPreviewText, formatSize, parseSafeDate } from "../format.ts";
import { t } from "../i18n.ts";
import type {
  AgentManager,
  AgentProject,
  CleanupResult,
  ConversationItem,
  ConversationLineage,
  ConversationParentRef,
  DeletePlan,
  DeleteWarning,
  GlobalMaintenancePlan,
  ListProjectsOptions,
  MaintenancePlan,
} from "../types.ts";
import {
  collectCascadeDescendants,
  createAntigravityStore,
  parseWorkspaceUris,
  type ResidualItem,
  type SummaryDbSnapshot,
} from "./antigravity-store.ts";

const GLOBAL_PROJECT_ID = "__GLOBAL__";

interface CliHistoryRow {
  display?: string;
  timestamp?: number;
  workspace?: string;
  conversationId?: string;
  type?: string;
}

interface TranscriptStep {
  type?: string;
  content?: string;
}

interface HistorySessionAggregate {
  firstPrompt: string;
  maxTimestamp: number;
  latestWorkspace: string;
  latestWorkspaceTimestamp: number;
}

interface CachedCliSnapshot {
  dbSnapshot: SummaryDbSnapshot;
  projects: AgentProject[];
  conversationsByProject: Map<string, ConversationItem[]>;
  sizeByConversationId: Map<string, number>;
  titleByConversationId: Map<string, string>;
  activeSessionIdsLower: Set<string>;
  residualBrains: ResidualItem[] | null;
  residualAnnotations: ResidualItem[] | null;
}

function extractTranscriptPreviewFromLine(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  let step: TranscriptStep;
  try {
    step = JSON.parse(trimmed) as TranscriptStep;
  } catch {
    return null;
  }

  if (step?.type !== "USER_INPUT" || !step?.content) return null;
  const match = step.content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  const rawText = match ? match[1] : step.content;
  const normalized = cleanPreviewText(
    rawText.replace(/\u001b\[[0-9;]*m/g, " "),
  );
  if (!normalized || normalized.startsWith("/")) return null;
  return normalized;
}

function extractCliPreviewFromTranscript(brainDir: string): string | null {
  const transcriptPath = path.join(
    brainDir,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  if (!pathExists(transcriptPath)) return null;

  const CHUNK_SIZE = 16 * 1024;
  let fd: number;
  try {
    fd = fs.openSync(transcriptPath, "r");
  } catch {
    return null;
  }

  const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
  const decoder = new StringDecoder("utf8");
  let remainder = "";

  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buffer, 0, CHUNK_SIZE, null);
      if (bytesRead === 0) break;

      const text = remainder + decoder.write(buffer.subarray(0, bytesRead));
      let lineStart = 0;

      while (true) {
        const newlineIndex = text.indexOf("\n", lineStart);
        if (newlineIndex === -1) break;
        const preview = extractTranscriptPreviewFromLine(
          text.slice(lineStart, newlineIndex),
        );
        lineStart = newlineIndex + 1;
        if (preview) return preview;
      }

      remainder = text.slice(lineStart);
    }

    const finalText = remainder + decoder.end();
    if (finalText) {
      return extractTranscriptPreviewFromLine(finalText);
    }
  } catch {
    // 忽略解析错误，回退到历史输入
  } finally {
    fs.closeSync(fd);
  }

  return null;
}

function aggregateHistoryRows(
  rows: CliHistoryRow[],
): Map<string, HistorySessionAggregate> {
  const map = new Map<string, HistorySessionAggregate>();

  for (const row of rows) {
    const conversationId = row?.conversationId?.trim();
    if (!conversationId) continue;

    let agg = map.get(conversationId);
    if (!agg) {
      agg = {
        firstPrompt: "",
        maxTimestamp: 0,
        latestWorkspace: "",
        latestWorkspaceTimestamp: -1,
      };
      map.set(conversationId, agg);
    }

    const display = row.display?.trim() || "";
    if (!agg.firstPrompt && display && !display.startsWith("/")) {
      agg.firstPrompt = display;
    }

    const ts =
      typeof row.timestamp === "number" && Number.isFinite(row.timestamp)
        ? row.timestamp
        : 0;
    if (ts > agg.maxTimestamp) {
      agg.maxTimestamp = ts;
    }

    const workspace = row.workspace?.trim() || "";
    if (workspace && ts >= agg.latestWorkspaceTimestamp) {
      agg.latestWorkspace = workspace;
      agg.latestWorkspaceTimestamp = ts;
    }
  }

  return map;
}

export function createAntigravityCliManager(customRoot?: string): AgentManager {
  const rootPath = customRoot ?? getHomePath(".gemini", "antigravity-cli");
  const store = createAntigravityStore(rootPath);
  const historyPath = path.join(rootPath, "history.jsonl");
  let cachedSnapshot: CachedCliSnapshot | null = null;

  function invalidateCache() {
    cachedSnapshot = null;
  }

  function rewriteHistoryFile(deletedIds: Set<string>) {
    if (!pathExists(historyPath)) return;
    const rows = readJsonLines<CliHistoryRow>(historyPath).filter((row) => {
      const id = row?.conversationId?.trim();
      return !id || !deletedIds.has(id);
    });
    writeJsonLines(historyPath, rows);
  }

  function resolveFallbackMtime(sessionId: string): Date | null {
    const candidates = [
      path.join(store.conversationsRoot, `${sessionId}.db`),
      path.join(store.conversationsRoot, `${sessionId}.pb`),
      path.join(store.brainRoot, sessionId),
    ];
    for (const candidate of candidates) {
      if (!pathExists(candidate)) continue;
      try {
        return parseSafeDate(fs.statSync(candidate).mtime);
      } catch {
        // ignore stat errors
      }
    }
    return null;
  }

  async function ensureSnapshot(
    forceRefresh = false,
  ): Promise<CachedCliSnapshot> {
    if (cachedSnapshot && !forceRefresh) {
      return cachedSnapshot;
    }

    const rawHistoryRows = readJsonLines<CliHistoryRow>(historyPath);
    const historyBySession = aggregateHistoryRows(rawHistoryRows);
    const dbSnapshot = await store.loadSummarySnapshot();

    const activeSessionIdsLower = new Set<string>(dbSnapshot.activeIdSetLower);
    const sizeByConversationId = new Map<string, number>();
    const titleByConversationId = new Map<string, string>();

    for (const row of dbSnapshot.rows) {
      if (!row.conversation_id) continue;
      const summaryTitle =
        row.title?.trim() ||
        row.preview?.trim() ||
        t().common.sessionFallback(row.conversation_id.slice(0, 8));
      titleByConversationId.set(row.conversation_id, summaryTitle);
    }

    // 收集唯一会话及其唯一归属工作区（先去重再单次查盘）
    const sessionEntries: Array<{
      sessionId: string;
      workspacePath: string | null;
      historyAgg?: HistorySessionAggregate;
    }> = [];
    const seenSessionIds = new Set<string>();

    for (const [sessionId, agg] of historyBySession.entries()) {
      seenSessionIds.add(sessionId);
      activeSessionIdsLower.add(sessionId.toLowerCase());
      const summary = dbSnapshot.rowsById.get(sessionId);
      const workspacePath =
        agg.latestWorkspace ||
        parseWorkspaceUris(summary?.workspace_uris)[0] ||
        null;
      sessionEntries.push({ sessionId, workspacePath, historyAgg: agg });
    }

    if (dbSnapshot.dbHealthy) {
      for (const summary of dbSnapshot.rows) {
        const sessionId = summary.conversation_id;
        if (!sessionId || seenSessionIds.has(sessionId)) continue;
        const appDir = summary.app_data_dir?.trim();
        if (appDir && appDir !== "antigravity-cli") continue;
        seenSessionIds.add(sessionId);
        const workspacePath =
          parseWorkspaceUris(summary.workspace_uris)[0] || null;
        sessionEntries.push({ sessionId, workspacePath });
      }
    }

    const workspaceBuckets = new Map<
      string,
      {
        rootPath: string | null;
        isVirtual: boolean;
        conversations: ConversationItem[];
        totalSizeBytes: number;
      }
    >();

    for (const entry of sessionEntries) {
      const { sessionId, workspacePath, historyAgg } = entry;
      const paths = store.getConversationPaths(sessionId);
      if (paths.length === 0) continue;

      let sizeBytes = 0;
      for (const p of paths) {
        sizeBytes += getPathSize(p);
      }
      sizeByConversationId.set(sessionId, sizeBytes);

      const summary = dbSnapshot.rowsById.get(sessionId);
      const brainDir = path.join(store.brainRoot, sessionId);
      const previewFromTranscript = extractCliPreviewFromTranscript(brainDir);
      const summaryTitle = summary?.title?.trim() || "";
      const summaryPreview = summary?.preview?.trim() || "";
      const firstPrompt = historyAgg?.firstPrompt || "";

      const title =
        summaryTitle ||
        previewFromTranscript ||
        firstPrompt ||
        t().common.sessionFallback(sessionId.slice(0, 8));
      const preview =
        previewFromTranscript || summaryPreview || firstPrompt || title;
      titleByConversationId.set(sessionId, title);

      let updatedAt: Date | null = null;
      if (historyAgg && historyAgg.maxTimestamp > 0) {
        updatedAt = parseSafeDate(historyAgg.maxTimestamp);
      }
      if (!updatedAt && summary?.last_modified_time) {
        updatedAt = parseSafeDate(summary.last_modified_time);
      }
      if (!updatedAt) {
        updatedAt = resolveFallbackMtime(sessionId);
      }

      const archived = store.isConversationArchived(sessionId, summary?.killed);
      const parentId = summary?.parent_conversation_id?.trim() || "";
      const nestingDepth = summary?.nesting_depth ?? 0;
      const isSubagent = Boolean(parentId) || nestingDepth > 0;

      let lineage: ConversationLineage | undefined;
      if (isSubagent) {
        let parent: ConversationParentRef;
        if (parentId) {
          const parentExists = titleByConversationId.has(parentId);
          parent = {
            id: parentId,
            title: parentExists
              ? titleByConversationId.get(parentId)
              : t().common.deletedParent(parentId.slice(0, 8)),
            isOrphan: !parentExists,
          };
        } else {
          parent = {
            id: "",
            title: t().common.deletedTag,
            isOrphan: true,
          };
        }
        lineage = { parent };
      }

      const item: ConversationItem = {
        id: sessionId,
        title,
        preview,
        updatedAt,
        sizeBytes,
        lifecycle: archived ? "archived" : "active",
        origin: isSubagent ? "subagent" : "user",
        integrity: "ok",
        ...(lineage ? { lineage } : {}),
      };

      const isVirtual = !workspacePath;
      const wsKey = isVirtual
        ? GLOBAL_PROJECT_ID
        : normalizePath(workspacePath);
      let bucket = workspaceBuckets.get(wsKey);
      if (!bucket) {
        bucket = {
          rootPath: workspacePath,
          isVirtual,
          conversations: [],
          totalSizeBytes: 0,
        };
        workspaceBuckets.set(wsKey, bucket);
      }

      bucket.conversations.push(item);
      bucket.totalSizeBytes += sizeBytes;
    }

    const globalProjectName = t().antigravity.cliGlobalProjectName;
    const baseNameCounts = new Map<string, number>();
    for (const bucket of workspaceBuckets.values()) {
      if (bucket.conversations.length === 0) continue;
      const baseName = bucket.rootPath
        ? path.basename(bucket.rootPath) || bucket.rootPath
        : globalProjectName;
      baseNameCounts.set(baseName, (baseNameCounts.get(baseName) ?? 0) + 1);
    }

    const projects: AgentProject[] = [];
    const conversationsByProject = new Map<string, ConversationItem[]>();

    for (const [wsKey, bucket] of workspaceBuckets.entries()) {
      if (bucket.conversations.length === 0) continue;

      bucket.conversations.sort((a, b) => {
        return (b.updatedAt?.getTime() ?? 0) - (a.updatedAt?.getTime() ?? 0);
      });

      const baseName = bucket.rootPath
        ? path.basename(bucket.rootPath) || bucket.rootPath
        : globalProjectName;
      const isDuplicate = (baseNameCounts.get(baseName) ?? 0) > 1;
      const name =
        isDuplicate && bucket.rootPath
          ? `${baseName} (${bucket.rootPath})`
          : baseName;

      conversationsByProject.set(wsKey, bucket.conversations);
      projects.push({
        id: wsKey,
        name,
        rootPath: bucket.rootPath,
        isVirtual: bucket.isVirtual,
        conversationCount: bucket.conversations.length,
        totalSizeBytes: bucket.totalSizeBytes,
      });
    }

    projects.sort((a, b) => a.name.localeCompare(b.name));

    cachedSnapshot = {
      dbSnapshot,
      projects,
      conversationsByProject,
      sizeByConversationId,
      titleByConversationId,
      activeSessionIdsLower,
      residualBrains: null,
      residualAnnotations: null,
    };

    return cachedSnapshot;
  }

  function canSafelyDetectOrphans(snapshot: CachedCliSnapshot): boolean {
    // 若 DB 存在但读失败（含 SQLite 不可用），严禁执行孤儿检测以防误删 .db 会话
    return !snapshot.dbSnapshot.dbExists || snapshot.dbSnapshot.dbHealthy;
  }

  function computeResiduals(snapshot: CachedCliSnapshot): {
    brains: ResidualItem[];
    annotations: ResidualItem[];
  } {
    if (!canSafelyDetectOrphans(snapshot)) {
      return { brains: [], annotations: [] };
    }

    if (
      snapshot.residualBrains === null ||
      snapshot.residualAnnotations === null
    ) {
      const protectedIds = new Set<string>(snapshot.activeSessionIdsLower);
      for (const idLower of store.listDiskConversationIdsLower()) {
        protectedIds.add(idLower);
      }
      snapshot.residualBrains = store.findResidualBrains(protectedIds);
      snapshot.residualAnnotations =
        store.findResidualAnnotations(protectedIds);
    }

    return {
      brains: snapshot.residualBrains,
      annotations: snapshot.residualAnnotations,
    };
  }

  return {
    kind: "antigravity_cli",
    label: "Antigravity CLI",
    rootPath,
    async isAvailable() {
      if (!pathExists(rootPath)) {
        return { ok: false, reason: t().common.notFound(rootPath) };
      }
      return { ok: true };
    },
    async listProjects(options?: ListProjectsOptions) {
      const snapshot = await ensureSnapshot(Boolean(options?.forceRefresh));
      return snapshot.projects;
    },
    async listConversations(projectId: string) {
      const snapshot = await ensureSnapshot(false);
      return snapshot.conversationsByProject.get(projectId) ?? [];
    },
    async planDelete(
      projectId: string,
      conversationIds: string[],
    ): Promise<DeletePlan> {
      const snapshot = await ensureSnapshot(false);
      const cascade = collectCascadeDescendants(
        conversationIds,
        snapshot.dbSnapshot.childrenByParent,
      );

      let estimatedFreedBytes = 0;
      for (const id of cascade.allIds) {
        const cachedSize = snapshot.sizeByConversationId.get(id);
        estimatedFreedBytes +=
          cachedSize !== undefined ? cachedSize : store.getConversationSize(id);
      }

      const warnings: DeleteWarning[] = [];
      if (cascade.descendantIds.length > 0) {
        warnings.push({
          severity: "warn",
          message: t().antigravity.cascadeWarning(cascade.descendantIds.length),
        });
      }
      if (snapshot.dbSnapshot.dbExists && !snapshot.dbSnapshot.dbHealthy) {
        warnings.push({
          severity: "info",
          message: t().antigravity.cliDbUnreadablePlanWarning(
            snapshot.dbSnapshot.dbError ?? t().common.unknownReason,
          ),
        });
      }

      return {
        projectId,
        selectedIds: cascade.selectedIds,
        cascadeCount: cascade.descendantIds.length,
        estimatedFreedBytes,
        warnings,
      };
    },
    async deleteConversations(plan: DeletePlan): Promise<CleanupResult> {
      const prevSnapshot = cachedSnapshot;
      const dbSnapshot = await store.loadSummarySnapshot();
      const cascade = collectCascadeDescendants(
        plan.selectedIds,
        dbSnapshot.childrenByParent,
      );

      if (cascade.allIds.length === 0) {
        return { itemCount: 0, totalFreedBytes: 0, details: [] };
      }

      const allPathsToDelete = new Set<string>();
      for (const id of cascade.allIds) {
        for (const p of store.getConversationPaths(id)) {
          allPathsToDelete.add(p);
        }
      }

      const totalFreedBytes = deletePaths(Array.from(allPathsToDelete), [
        ...store.allowedDeleteRoots,
      ]);

      let skippedReason: string | undefined;
      if (dbSnapshot.dbExists && !dbSnapshot.dbHealthy) {
        skippedReason = t().antigravity.cliDbUnreadableSkipped(
          dbSnapshot.dbError ?? t().common.unknownReason,
        );
      } else {
        const dbRes = await store.deleteSummaries(cascade.allIds, {
          allowUnsupportedSqlite: true,
        });
        skippedReason = dbRes.skippedReason;
      }

      const deletedIdSet = new Set(cascade.allIds);
      rewriteHistoryFile(deletedIdSet);
      invalidateCache();

      const details = cascade.selectedIds.map((id) => {
        const title =
          prevSnapshot?.titleByConversationId.get(id) ||
          dbSnapshot.rowsById.get(id)?.title?.trim() ||
          id.slice(0, 8);
        return t().antigravity.deletedCliSession(title);
      });

      if (cascade.descendantIds.length > 0) {
        details.push(
          t().antigravity.cascadedCleaned(cascade.descendantIds.length),
        );
      }
      if (skippedReason) {
        details.push(skippedReason);
      }

      return {
        itemCount: cascade.allIds.length,
        totalFreedBytes,
        details,
      };
    },
    async listMaintenancePlans(): Promise<MaintenancePlan[]> {
      const snapshot = await ensureSnapshot(false);
      if (!canSafelyDetectOrphans(snapshot)) {
        return [];
      }

      const { brains, annotations } = computeResiduals(snapshot);
      const plans: GlobalMaintenancePlan[] = [];

      if (brains.length > 0) {
        const totalBytes = brains.reduce((sum, item) => sum + item.sizeBytes, 0);
        plans.push({
          scope: "global",
          id: "cleanOrphanBrains",
          label: t().antigravity.cleanOrphanBrainsLabel,
          description: t().antigravity.cliCleanOrphanBrainsDesc(brains.length),
          impact: { kind: "bytes", totalBytes },
          previewItems: brains.map((r) => ({
            id: r.id,
            sizeBytes: r.sizeBytes,
            updatedAt: r.updatedAt,
          })),
        });
      }

      if (annotations.length > 0) {
        const totalBytes = annotations.reduce(
          (sum, item) => sum + item.sizeBytes,
          0,
        );
        plans.push({
          scope: "global",
          id: "cleanOrphanAnnotations",
          label: t().antigravity.cleanOrphanAnnotationsLabel,
          description: t().antigravity.cliCleanOrphanAnnotationsDesc(
            annotations.length,
          ),
          impact: { kind: "bytes", totalBytes },
          previewItems: annotations.map((r) => ({
            id: r.id,
            sizeBytes: r.sizeBytes,
            updatedAt: r.updatedAt,
          })),
        });
      }

      return plans;
    },
    async runMaintenancePlan(actionId: string): Promise<CleanupResult> {
      const snapshot = await ensureSnapshot(true);
      if (!canSafelyDetectOrphans(snapshot)) {
        return {
          itemCount: 0,
          totalFreedBytes: 0,
          details: [
            t().antigravity.cliDbUnreadableSkipMaintenance(
              snapshot.dbSnapshot.dbError,
            ),
          ],
        };
      }

      const { brains, annotations } = computeResiduals(snapshot);

      if (actionId === "cleanOrphanAnnotations") {
        if (annotations.length === 0) {
          return {
            itemCount: 0,
            totalFreedBytes: 0,
            details: [t().antigravity.noOrphanAnnotations],
          };
        }

        const totalFreedBytes = deletePaths(
          annotations.map((r) => r.path),
          [store.annotationsRoot],
        );
        invalidateCache();

        return {
          itemCount: annotations.length,
          totalFreedBytes,
          details: [
            t().antigravity.cleanedOrphanAnnotations(
              annotations.length,
              formatSize(totalFreedBytes),
            ),
          ],
        };
      }

      if (actionId !== "cleanOrphanBrains") {
        throw new Error(
          t().antigravity.unsupportedAction("Antigravity CLI", actionId),
        );
      }

      if (brains.length === 0) {
        return {
          itemCount: 0,
          totalFreedBytes: 0,
          details: [t().antigravity.noOrphanBrains],
        };
      }

      const totalFreedBytes = deletePaths(
        brains.map((r) => r.path),
        [store.brainRoot],
      );
      invalidateCache();

      return {
        itemCount: brains.length,
        totalFreedBytes,
        details: brains.map((r) =>
          t().antigravity.cleanedOrphanBrain(
            r.id.slice(0, 8),
            formatSize(r.sizeBytes),
          ),
        ),
      };
    },
  };
}
