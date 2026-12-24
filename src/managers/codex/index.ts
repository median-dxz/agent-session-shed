import path from "node:path";
import { formatFreedSpace } from "../../format.ts";
import { getPathSize, pathExists } from "../../fs.ts";
import { t } from "../../i18n.ts";
import { isSqliteSupported } from "../../sqlite-compat.ts";
import type {
  AgentManager,
  AgentProject,
  CleanupResult,
  ConversationItem,
  ConversationOrigin,
  DeletePlan,
  DeleteWarning,
  ListProjectsOptions,
  MaintenanceImpact,
  MaintenancePlan,
  ProjectMaintenanceEntry,
} from "../../types.ts";
import {
  createCodexAppServer,
  type CodexAppServer,
  type CodexAppServerSession,
} from "./app-server.ts";
import {
  CodexStore,
  collectCodexDescendants,
  resolveCodexRoot,
  type CodexScanSnapshot,
  type CodexThreadRecord,
  type OrphanThreadDataSummary,
} from "./store.ts";

export interface CreateCodexManagerOptions {
  rootPath?: string;
  appServer?: CodexAppServer;
}

interface ProjectBucket {
  project: AgentProject;
  records: CodexThreadRecord[];
}

interface ProjectMaintenanceRule {
  id: "cleanArchived" | "cleanGuardians" | "cleanMissingFiles" | "cleanOrphans";
  getLabel: () => string;
  describe: (projectCount: number, itemCount: number) => string;
  predicate: (record: CodexThreadRecord) => boolean;
  deletePhysicalRollouts: boolean;
  formatDetail: (count: number, freedBytes: number) => string;
}

const PROJECT_MAINTENANCE_RULES: readonly ProjectMaintenanceRule[] = [
  {
    id: "cleanArchived",
    getLabel: () => t().codex.rules.cleanArchived.label,
    describe: (projectCount, itemCount) =>
      t().codex.rules.cleanArchived.describe(projectCount, itemCount),
    predicate: (r) => r.isArchived && !r.hasLiveChildren,
    deletePhysicalRollouts: true,
    formatDetail: (count, freed) =>
      t().codex.rules.cleanArchived.detail(count, formatFreedSpace(freed)),
  },
  {
    id: "cleanGuardians",
    getLabel: () => t().codex.rules.cleanGuardians.label,
    describe: (projectCount, itemCount) =>
      t().codex.rules.cleanGuardians.describe(projectCount, itemCount),
    predicate: (r) => r.isGuardian && !r.hasLiveChildren,
    deletePhysicalRollouts: true,
    formatDetail: (count, freed) =>
      t().codex.rules.cleanGuardians.detail(count, formatFreedSpace(freed)),
  },
  {
    id: "cleanMissingFiles",
    getLabel: () => t().codex.rules.cleanMissingFiles.label,
    describe: (projectCount, itemCount) =>
      t().codex.rules.cleanMissingFiles.describe(projectCount, itemCount),
    predicate: (r) => r.isMissingFile && !r.hasLiveChildren,
    deletePhysicalRollouts: false,
    formatDetail: (count, freed) =>
      t().codex.rules.cleanMissingFiles.detail(
        count,
        freed > 0 ? formatFreedSpace(freed) : null,
      ),
  },
  {
    id: "cleanOrphans",
    getLabel: () => t().codex.rules.cleanOrphans.label,
    describe: (projectCount, itemCount) =>
      t().codex.rules.cleanOrphans.describe(projectCount, itemCount),
    predicate: (r) => Boolean(r.parent?.isOrphan) && !r.hasLiveChildren,
    deletePhysicalRollouts: true,
    formatDetail: (count, freed) =>
      t().codex.rules.cleanOrphans.detail(count, formatFreedSpace(freed)),
  },
];

function makeImpact(totalBytes: number, totalCount: number): MaintenanceImpact {
  return totalBytes > 0
    ? { kind: "bytes", totalBytes }
    : { kind: "count", totalCount };
}

function buildProjectBuckets(records: CodexThreadRecord[]): ProjectBucket[] {
  const virtualLabel = t().codex.virtualProjectLabel;
  const byProject = new Map<string, CodexThreadRecord[]>();
  for (const record of records) {
    const list = byProject.get(record.projectId) ?? [];
    list.push(record);
    byProject.set(record.projectId, list);
  }

  const baseNameRoots = new Map<string, string[]>();
  for (const [, projectRecords] of byProject.entries()) {
    const first = projectRecords[0];
    const baseName = first.isVirtualProject
      ? virtualLabel
      : path.basename(first.projectRootPath);
    const roots = baseNameRoots.get(baseName) ?? [];
    roots.push(first.projectRootPath);
    baseNameRoots.set(baseName, roots);
  }

  return [...byProject.entries()]
    .map(([projectId, projectRecords]) => {
      const first = projectRecords[0];
      const baseName = first.isVirtualProject
        ? virtualLabel
        : path.basename(first.projectRootPath);
      const duplicates = baseNameRoots.get(baseName) ?? [];
      const name =
        !first.isVirtualProject && duplicates.length > 1
          ? `${baseName} (${first.projectRootPath})`
          : baseName;

      const totalSizeBytes = projectRecords.reduce(
        (sum, r) => sum + r.sizeBytes,
        0,
      );

      return {
        project: {
          id: projectId,
          name,
          rootPath: first.isVirtualProject ? null : first.projectRootPath,
          isVirtual: first.isVirtualProject,
          conversationCount: projectRecords.length,
          totalSizeBytes,
        },
        records: projectRecords,
      } satisfies ProjectBucket;
    })
    .sort((left, right) => left.project.name.localeCompare(right.project.name));
}

function toConversationItem(record: CodexThreadRecord): ConversationItem {
  const origin: ConversationOrigin = record.isGuardian
    ? "guardian"
    : record.isExec
      ? "cli-exec"
      : record.parent
        ? "subagent"
        : "user";

  const hasLineage = Boolean(record.parent || record.hasLiveChildren);

  return {
    id: record.id,
    title: record.title,
    preview: record.preview,
    updatedAt: record.updatedAt,
    sizeBytes: record.sizeBytes,
    lifecycle: record.isArchived ? "archived" : "active",
    origin,
    integrity: record.isMissingFile ? "missing-file" : "ok",
    ...(hasLineage
      ? {
          lineage: {
            ...(record.parent ? { parent: record.parent } : {}),
            ...(record.hasLiveChildren ? { hasLiveChildren: true } : {}),
          },
        }
      : {}),
  };
}

function measurePathsBytes(paths: string[]): number {
  let total = 0;
  for (const p of paths) {
    if (p && pathExists(p)) {
      total += getPathSize(p);
    }
  }
  return total;
}

export function createCodexManager(
  options: CreateCodexManagerOptions = {},
): AgentManager {
  const rootPath = resolveCodexRoot(options.rootPath);
  const store = new CodexStore(rootPath);
  const appServer = options.appServer ?? createCodexAppServer();

  let cachedSnapshot: CodexScanSnapshot | null = null;
  let cachedBuckets: ProjectBucket[] | null = null;
  let cachedOrphanDbSummary: OrphanThreadDataSummary | null = null;

  const invalidateCache = () => {
    cachedSnapshot = null;
    cachedBuckets = null;
    cachedOrphanDbSummary = null;
  };

  const getSnapshot = async (forceRefresh = false): Promise<{
    snapshot: CodexScanSnapshot;
    buckets: ProjectBucket[];
  }> => {
    if (!cachedSnapshot || !cachedBuckets || forceRefresh) {
      cachedSnapshot = await store.scan();
      cachedBuckets = buildProjectBuckets(cachedSnapshot.records);
      cachedOrphanDbSummary = null;
    }
    return {
      snapshot: cachedSnapshot,
      buckets: cachedBuckets,
    };
  };

  const getOrphanDbSummary = async (): Promise<OrphanThreadDataSummary> => {
    const { snapshot } = await getSnapshot();
    if (!cachedOrphanDbSummary) {
      cachedOrphanDbSummary = await store.inspectOrphanThreadData(snapshot);
    }
    return cachedOrphanDbSummary;
  };

  const resolveProjectRecords = async (
    projectId: string,
    conversationIds: string[],
  ): Promise<{
    snapshot: CodexScanSnapshot;
    selectedRecords: CodexThreadRecord[];
  }> => {
    const { snapshot, buckets } = await getSnapshot();
    const bucket = buckets.find((b) => b.project.id === projectId);
    if (!bucket) {
      return { snapshot, selectedRecords: [] };
    }

    const byId = new Map(bucket.records.map((r) => [r.id, r]));
    const seen = new Set<string>();
    const selectedRecords: CodexThreadRecord[] = [];
    for (const id of conversationIds) {
      if (seen.has(id)) continue;
      const record = byId.get(id);
      if (record) {
        seen.add(id);
        selectedRecords.push(record);
      }
    }

    return { snapshot, selectedRecords };
  };

  const executeRecordDeletions = async (
    records: CodexThreadRecord[],
    snapshot: CodexScanSnapshot,
    execOptions: {
      deletePhysicalRollouts: boolean;
      formatSummary?: (count: number, freedBytes: number) => string;
    },
  ): Promise<CleanupResult> => {
    if (records.length === 0) {
      return { itemCount: 0, totalFreedBytes: 0, details: [] };
    }

    const details: string[] = [];
    const targetIdsLower = new Set(records.map((r) => r.id.toLowerCase()));
    const scopeById = new Map<string, Set<string>>();
    const allScopeIds = new Set<string>();
    const unexpectedDescCountById = new Map<string, number>();

    for (const record of records) {
      const scope = collectCodexDescendants(
        [record.id],
        snapshot.parentToChildren,
      );
      scopeById.set(record.id, scope);
      for (const id of scope) allScopeIds.add(id);
      allScopeIds.add(record.id);
    }

    const hasOpenSession = typeof appServer.openSession === "function";
    let session: CodexAppServerSession | null = null;
    const deletedIds = new Set<string>();
    const localDeletedIds = new Set<string>();
    const trackedRolloutPaths = new Map<string, string[]>();
    let totalFreedBytes = 0;

    try {
      if (appServer.isAvailable() && hasOpenSession) {
        try {
          session = await appServer.openSession!();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          details.push(t().codex.appServerNotice(msg));
        }
      }

      const loadedLower = new Set<string>();
      if (session) {
        try {
          const loaded = await session.listLoadedThreads();
          for (const id of loaded) {
            const lower = id.trim().toLowerCase();
            if (lower) loadedLower.add(lower);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          details.push(t().codex.appServerNotice(msg));
        }

        for (const record of records) {
          if (record.hasLiveChildren || record.isMissingFile) continue;
          try {
            const liveDescendants = await session.listDescendants(record.id);
            const scope = scopeById.get(record.id)!;
            let unexpectedCount = 0;
            for (const descId of liveDescendants) {
              const lower = descId.trim().toLowerCase();
              if (!lower) continue;
              scope.add(lower);
              allScopeIds.add(lower);
              if (!targetIdsLower.has(lower)) {
                unexpectedCount += 1;
              }
            }
            if (unexpectedCount > 0) {
              unexpectedDescCountById.set(record.id, unexpectedCount);
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            details.push(t().codex.appServerNotice(msg));
          }
        }
      }

      const busyLower = new Set<string>();
      for (const id of store.findBusyThreadIds(allScopeIds)) {
        const lower = id.trim().toLowerCase();
        if (lower) busyLower.add(lower);
      }

      const activeRecords: CodexThreadRecord[] = [];
      for (const record of records) {
        const scope = scopeById.get(record.id)!;
        let hasLoaded = false;
        let hasBusy = false;
        for (const idLower of scope) {
          if (loadedLower.has(idLower)) hasLoaded = true;
          if (busyLower.has(idLower)) hasBusy = true;
        }
        if (hasLoaded || hasBusy) {
          const reason =
            hasLoaded && hasBusy
              ? t().codex.activeReasonLoadedAndLocked
              : hasLoaded
                ? t().codex.activeReasonLoaded
                : t().codex.activeReasonWriterLocked;
          details.push(t().codex.skippedActiveThread(record.title, reason));
          continue;
        }

        const unexpectedCount = unexpectedDescCountById.get(record.id) ?? 0;
        if (unexpectedCount > 0) {
          details.push(
            t().codex.skippedHasLiveDescendants(record.title, unexpectedCount),
          );
          continue;
        }

        activeRecords.push(record);
      }

      const directLocalRecords: CodexThreadRecord[] = [];
      const rpcCandidates: CodexThreadRecord[] = [];

      for (const record of activeRecords) {
        if (record.hasLiveChildren || record.isMissingFile) {
          directLocalRecords.push(record);
        } else {
          rpcCandidates.push(record);
        }
      }

      const fallbackRecords: CodexThreadRecord[] = [...directLocalRecords];

      const recordRpcDeleted = (
        record: CodexThreadRecord,
        rolloutSizeBefore: number,
      ) => {
        deletedIds.add(record.id);
        trackedRolloutPaths.set(record.id, record.rolloutPaths);

        // 清理关联可视化目录，并清干净 RPC 后可能残留的 .jsonl / .jsonl.zst 副本
        const visFreed = store.deleteVisualizationDirs(record.visualizationPaths);
        const residualRolloutFreed = store.deleteRolloutFiles(
          record.rolloutPaths,
        );
        const rolloutFreed = Math.max(rolloutSizeBefore, residualRolloutFreed);
        totalFreedBytes += rolloutFreed + visFreed;

        details.push(t().codex.deletedViaAppServer(record.title));
      };

      if (
        rpcCandidates.length > 0 &&
        (session || (!hasOpenSession && appServer.isAvailable()))
      ) {
        const rolloutSizeBefore = new Map<string, number>();
        for (const record of rpcCandidates) {
          rolloutSizeBefore.set(
            record.id,
            measurePathsBytes(record.rolloutPaths),
          );
        }

        if (session) {
          for (let i = 0; i < rpcCandidates.length; i += 1) {
            const record = rpcCandidates[i];
            try {
              const rpcRes = await session.deleteThread(record.id);
              if (rpcRes.ok) {
                recordRpcDeleted(
                  record,
                  rolloutSizeBefore.get(record.id) ?? 0,
                );
              } else {
                if (rpcRes.error) {
                  details.push(t().codex.appServerNotice(rpcRes.error));
                }
                fallbackRecords.push(record);
              }
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              details.push(t().codex.appServerNotice(msg));
              fallbackRecords.push(...rpcCandidates.slice(i));
              break;
            }
          }
        } else {
          const rpcResult = await appServer.deleteThreads(
            rpcCandidates.map((r) => r.id),
          );
          const rpcSuccessSet = new Set(rpcResult.deletedIds);

          if (rpcResult.error) {
            details.push(t().codex.appServerNotice(rpcResult.error));
          }

          for (const record of rpcCandidates) {
            if (rpcSuccessSet.has(record.id)) {
              recordRpcDeleted(record, rolloutSizeBefore.get(record.id) ?? 0);
            } else {
              fallbackRecords.push(record);
            }
          }
        }
      } else {
        fallbackRecords.push(...rpcCandidates);
      }

      for (const record of fallbackRecords) {
        trackedRolloutPaths.set(record.id, record.rolloutPaths);
        if (execOptions.deletePhysicalRollouts) {
          totalFreedBytes += store.deleteRecordFiles(record);
        } else {
          totalFreedBytes += store.deleteVisualizationDirs(
            record.visualizationPaths,
          );
        }
        deletedIds.add(record.id);
        localDeletedIds.add(record.id);

        const note = record.hasLiveChildren
          ? t().codex.noteBranchUnlinked
          : record.isMissingFile
            ? t().codex.noteMissingCursor
            : t().codex.noteOfflineCleanup;
        details.push(t().codex.deletedLocally(record.title, note));
      }

      if (localDeletedIds.size > 0) {
        const { errors } = await store.syncStorageAfterDeletion(localDeletedIds);
        if (errors.length > 0) {
          for (const err of errors) {
            details.push(t().codex.dbSyncWarning(err));
          }
        } else {
          details.push(t().codex.dbSyncSuccess);
        }
      }
    } finally {
      session?.close();
    }

    if (deletedIds.size > 0) {
      if (execOptions.formatSummary) {
        details.unshift(
          execOptions.formatSummary(deletedIds.size, totalFreedBytes),
        );
      }

      const residuals = await store.verifyDeletionResiduals(
        deletedIds,
        trackedRolloutPaths,
      );
      if (residuals.length > 0) {
        details.push(t().codex.residualSummary(residuals.length));
        const maxDisplay = 10;
        for (const item of residuals.slice(0, maxDisplay)) {
          details.push(t().codex.residualItem(item.id.slice(0, 8), item.store));
        }
        if (residuals.length > maxDisplay) {
          details.push(t().ui.moreItems(residuals.length - maxDisplay));
        }
      }

      invalidateCache();
    }

    return {
      itemCount: deletedIds.size,
      totalFreedBytes,
      details,
    };
  };

  return {
    kind: "codex",
    label: "Codex",
    rootPath,

    async isAvailable() {
      if (!pathExists(rootPath)) {
        return { ok: false, reason: t().common.notFound(rootPath) };
      }
      const stateDb = store.getStateDbPath();
      if (stateDb && !isSqliteSupported()) {
        return {
          ok: false,
          reason: t().codex.sqliteUnavailableForState,
        };
      }
      return { ok: true };
    },

    async listProjects(listOptions?: ListProjectsOptions) {
      const { buckets } = await getSnapshot(Boolean(listOptions?.forceRefresh));
      return buckets.map((b) => b.project);
    },

    async listConversations(projectId: string) {
      const { buckets } = await getSnapshot();
      const bucket = buckets.find((b) => b.project.id === projectId);
      if (!bucket) return [];

      return bucket.records
        .map(toConversationItem)
        .sort(
          (left, right) =>
            (right.updatedAt?.getTime() ?? 0) -
            (left.updatedAt?.getTime() ?? 0),
        );
    },

    async planDelete(projectId: string, conversationIds: string[]): Promise<DeletePlan> {
      const { snapshot, selectedRecords } = await resolveProjectRecords(
        projectId,
        conversationIds,
      );

      const warnings: DeleteWarning[] = [];
      const branchProtectedCount = selectedRecords.filter(
        (r) => r.hasLiveChildren,
      ).length;

      if (branchProtectedCount > 0) {
        warnings.push({
          severity: "warn",
          message: t().codex.branchProtectedWarning(branchProtectedCount),
          requiresExplicitConfirm: true,
          confirmPrompt: t().codex.branchProtectedConfirm,
        });
      }

      // 仅当存在需要走 RPC 的普通会话时，才检查并提示 codex 二进制缺失
      const rpcCandidates = selectedRecords.filter(
        (r) => !r.hasLiveChildren && !r.isMissingFile,
      );
      if (rpcCandidates.length > 0 && !appServer.isAvailable()) {
        warnings.push({
          severity: "warn",
          message: t().codex.missingCodexBinWarning,
          requiresExplicitConfirm: true,
          confirmPrompt: t().codex.missingCodexBinConfirm,
        });
      }

      if (!snapshot.dbHealthy) {
        warnings.push({
          severity: "warn",
          message: t().codex.stateDbUnhealthyWarning(
            snapshot.dbError ?? t().common.unknownReason,
          ),
        });
      }

      if (selectedRecords.length > 0) {
        const scopeIds = new Set<string>();
        const scopeById = new Map<string, Set<string>>();
        for (const record of selectedRecords) {
          const scope = collectCodexDescendants(
            [record.id],
            snapshot.parentToChildren,
          );
          scopeById.set(record.id, scope);
          for (const id of scope) scopeIds.add(id);
          scopeIds.add(record.id);
        }
        const busyLower = new Set(
          Array.from(store.findBusyThreadIds(scopeIds), (id) =>
            id.toLowerCase(),
          ),
        );
        if (busyLower.size > 0) {
          let busyCount = 0;
          for (const record of selectedRecords) {
            const scope = scopeById.get(record.id)!;
            let hit = busyLower.has(record.id.toLowerCase());
            if (!hit) {
              for (const id of scope) {
                if (busyLower.has(id)) {
                  hit = true;
                  break;
                }
              }
            }
            if (hit) busyCount += 1;
          }
          if (busyCount > 0) {
            warnings.push({
              severity: "warn",
              message: t().codex.busyThreadsWarning(busyCount),
            });
          }
        }
      }

      const estimatedFreedBytes = selectedRecords.reduce(
        (sum, r) => sum + r.sizeBytes,
        0,
      );

      return {
        projectId,
        selectedIds: selectedRecords.map((r) => r.id),
        cascadeCount: 0,
        estimatedFreedBytes,
        warnings,
      };
    },

    async deleteConversations(plan: DeletePlan): Promise<CleanupResult> {
      const { snapshot, selectedRecords } = await resolveProjectRecords(
        plan.projectId,
        plan.selectedIds,
      );

      return executeRecordDeletions(selectedRecords, snapshot, {
        deletePhysicalRollouts: true,
      });
    },

    async listMaintenancePlans(): Promise<MaintenancePlan[]> {
      const { snapshot, buckets } = await getSnapshot();
      const plans: MaintenancePlan[] = [];

      // 1. 项目级维护计划（统一排除 hasLiveChildren，且仅在存在可清理项时返回）
      for (const rule of PROJECT_MAINTENANCE_RULES) {
        const targets: ProjectMaintenanceEntry[] = [];
        let totalBytes = 0;
        let totalCount = 0;

        for (const bucket of buckets) {
          const matched = bucket.records.filter(rule.predicate);
          if (matched.length === 0) continue;

          const projectBytes = matched.reduce((sum, r) => sum + r.sizeBytes, 0);
          totalBytes += projectBytes;
          totalCount += matched.length;
          targets.push({
            projectId: bucket.project.id,
            projectName: bucket.project.name,
            impact: makeImpact(projectBytes, matched.length),
          });
        }

        if (targets.length === 0) continue;

        plans.push({
          scope: "project",
          id: rule.id,
          label: rule.getLabel(),
          description: rule.describe(targets.length, totalCount),
          impact: makeImpact(totalBytes, totalCount),
          targets,
        });
      }

      // 2. 全局维护计划：残留可视化目录（H1：dbHealthy 且有存活会话时才允许）
      if (snapshot.dbHealthy && snapshot.orphanVisualizations.length > 0) {
        const totalVisBytes = snapshot.orphanVisualizations.reduce(
          (sum, item) => sum + item.sizeBytes,
          0,
        );
        plans.push({
          scope: "global",
          id: "cleanOrphanVisualizations",
          label: t().codex.cleanOrphanVisLabel,
          description: t().codex.cleanOrphanVisDesc(
            snapshot.orphanVisualizations.length,
          ),
          impact: makeImpact(
            totalVisBytes,
            snapshot.orphanVisualizations.length,
          ),
          previewItems: snapshot.orphanVisualizations.map((item) => ({
            id: item.id,
            sizeBytes: item.sizeBytes,
            updatedAt: item.updatedAt,
          })),
        });
      }

      // 3. 全局维护计划：残留数据库投影与日志（H1：dbHealthy 且有存活会话时才允许）
      const orphanDbSummary = await getOrphanDbSummary();
      if (orphanDbSummary.orphanThreadCount > 0) {
        const dbList = orphanDbSummary.affectedDbs
          .map((d) => `${d.label}(${d.orphanThreadCount})`)
          .join(", ");
        plans.push({
          scope: "global",
          id: "cleanOrphanThreadData",
          label: t().codex.cleanOrphanDbLabel,
          description: t().codex.cleanOrphanDbDesc(
            orphanDbSummary.orphanThreadCount,
            dbList,
          ),
          impact: makeImpact(
            orphanDbSummary.estimatedReclaimableBytes,
            orphanDbSummary.orphanThreadCount,
          ),
        });
      }

      return plans;
    },

    async runMaintenancePlan(
      actionId: string,
      projectIds?: string[],
    ): Promise<CleanupResult> {
      const { snapshot, buckets } = await getSnapshot();

      if (actionId === "cleanOrphanThreadData") {
        const res = await store.cleanOrphanThreadData(snapshot);
        invalidateCache();
        if (res.deletedRows === 0 && res.errors.length === 0) {
          return {
            itemCount: 0,
            totalFreedBytes: 0,
            details: [t().codex.noOrphanDbRecords],
          };
        }
        return {
          itemCount: res.deletedRows,
          totalFreedBytes: res.totalFreedBytes,
          details: res.details,
        };
      }

      if (actionId === "cleanOrphanVisualizations") {
        if (!snapshot.dbHealthy) {
          return {
            itemCount: 0,
            totalFreedBytes: 0,
            details: [snapshot.dbError ?? t().codex.orphanVisBlockedDb],
          };
        }
        if (snapshot.liveIdsLower.size === 0) {
          return {
            itemCount: 0,
            totalFreedBytes: 0,
            details: [t().codex.orphanVisBlockedNoLive],
          };
        }

        if (snapshot.orphanVisualizations.length === 0) {
          return {
            itemCount: 0,
            totalFreedBytes: 0,
            details: [t().codex.noOrphanVis],
          };
        }

        const pathsToDelete = snapshot.orphanVisualizations.map((r) => r.path);
        const totalFreedBytes = store.deleteVisualizationDirs(pathsToDelete);
        invalidateCache();

        return {
          itemCount: pathsToDelete.length,
          totalFreedBytes,
          details: [
            t().codex.cleanedOrphanVis(
              pathsToDelete.length,
              formatFreedSpace(totalFreedBytes),
            ),
          ],
        };
      }

      const rule = PROJECT_MAINTENANCE_RULES.find((r) => r.id === actionId);
      if (!rule) {
        throw new Error(t().codex.unsupportedAction(actionId));
      }

      const projectFilter = projectIds ? new Set(projectIds) : null;
      const selectedBuckets = projectFilter
        ? buckets.filter((b) => projectFilter.has(b.project.id))
        : buckets;

      const targetRecords = selectedBuckets.flatMap((b) =>
        b.records.filter(rule.predicate),
      );
      if (targetRecords.length === 0) {
        return {
          itemCount: 0,
          totalFreedBytes: 0,
          details: [t().codex.nothingForRule(rule.getLabel())],
        };
      }

      return executeRecordDeletions(targetRecords, snapshot, {
        deletePhysicalRollouts: rule.deletePhysicalRollouts,
        formatSummary: rule.formatDetail,
      });
    },
  };
}
