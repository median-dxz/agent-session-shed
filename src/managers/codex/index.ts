import path from "node:path";
import { formatFreedSpace } from "../../format.ts";
import { getHomePath, getPathSize, pathExists } from "../../fs.ts";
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
} from "./app-server.ts";
import {
  CodexStore,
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
  label: string;
  describe: (projectCount: number, itemCount: number) => string;
  predicate: (record: CodexThreadRecord) => boolean;
  deletePhysicalRollouts: boolean;
  formatDetail: (count: number, freedBytes: number) => string;
}

const VIRTUAL_PROJECT_LABEL = "(全局或未知工作区)";

const PROJECT_MAINTENANCE_RULES: readonly ProjectMaintenanceRule[] = [
  {
    id: "cleanArchived",
    label: "清理归档会话",
    describe: (projectCount, itemCount) =>
      projectCount > 1
        ? `在 ${projectCount} 个项目中清理 ${itemCount} 个已归档会话（自动跳过受分支保护会话）`
        : `删除该项目下 ${itemCount} 个已归档会话（自动跳过受分支保护会话）`,
    predicate: (r) => r.isArchived && !r.hasLiveChildren,
    deletePhysicalRollouts: true,
    formatDetail: (count, freed) =>
      count > 0
        ? `已清理 ${count} 个 Codex 归档会话，释放 ${formatFreedSpace(freed)}`
        : "没有需要清理的 Codex 归档会话",
  },
  {
    id: "cleanGuardians",
    label: "清理审阅会话",
    describe: (projectCount, itemCount) =>
      projectCount > 1
        ? `在 ${projectCount} 个项目中清理 ${itemCount} 个 Guardian review 审查会话（自动跳过受分支保护会话）`
        : `删除该项目下由系统自动发起的 ${itemCount} 个 Guardian review 审查会话`,
    predicate: (r) => r.isGuardian && !r.hasLiveChildren,
    deletePhysicalRollouts: true,
    formatDetail: (count, freed) =>
      `已清理 ${count} 个 Guardian 审阅会话，释放 ${formatFreedSpace(freed)}`,
  },
  {
    id: "cleanMissingFiles",
    label: "清理丢失记录",
    describe: (projectCount, itemCount) =>
      projectCount > 1
        ? `在 ${projectCount} 个项目中移除 ${itemCount} 条本地文件已不存在的失效记录及关联可视化残留`
        : `移除数据库中本地文件已不存在的 ${itemCount} 条失效记录及关联可视化残留`,
    predicate: (r) => r.isMissingFile && !r.hasLiveChildren,
    deletePhysicalRollouts: false,
    formatDetail: (count, freed) =>
      freed > 0
        ? `已移除 ${count} 条丢失记录并清理关联可视化目录，释放 ${formatFreedSpace(freed)}`
        : `已成功从 SQLite 数据库与索引中移除 ${count} 条丢失记录`,
  },
  {
    id: "cleanOrphans",
    label: "清理孤儿会话",
    describe: (projectCount, itemCount) =>
      projectCount > 1
        ? `在 ${projectCount} 个项目中清理 ${itemCount} 个父节点已删除的断链子会话`
        : `清理父节点已被删除的 ${itemCount} 个断链子会话`,
    predicate: (r) => Boolean(r.parent?.isOrphan) && !r.hasLiveChildren,
    deletePhysicalRollouts: true,
    formatDetail: (count, freed) =>
      `已清理 ${count} 个孤儿子会话，释放 ${formatFreedSpace(freed)}`,
  },
];

function makeImpact(totalBytes: number, totalCount: number): MaintenanceImpact {
  return totalBytes > 0
    ? { kind: "bytes", totalBytes }
    : { kind: "count", totalCount };
}

function buildProjectBuckets(records: CodexThreadRecord[]): ProjectBucket[] {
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
      ? VIRTUAL_PROJECT_LABEL
      : path.basename(first.projectRootPath);
    const roots = baseNameRoots.get(baseName) ?? [];
    roots.push(first.projectRootPath);
    baseNameRoots.set(baseName, roots);
  }

  return [...byProject.entries()]
    .map(([projectId, projectRecords]) => {
      const first = projectRecords[0];
      const baseName = first.isVirtualProject
        ? VIRTUAL_PROJECT_LABEL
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
  const rootPath = options.rootPath ?? getHomePath(".codex");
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

  return {
    kind: "codex",
    label: "Codex",
    rootPath,

    async isAvailable() {
      if (!pathExists(rootPath)) {
        return { ok: false, reason: "未找到 ~/.codex" };
      }
      const stateDb = store.getStateDbPath();
      if (stateDb && !isSqliteSupported()) {
        return {
          ok: false,
          reason: "当前运行环境不支持 SQLite，无法安全管理 Codex state 数据库",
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
          message: `选中的条目中包含 ${branchProtectedCount} 个受分支保护（存在存活子分支）的会话；Codex App Server 将拒绝删除被其他分支引用的对话，需要直接读写数据库解除分支依赖并清理。`,
          requiresExplicitConfirm: true,
          confirmPrompt: "确认通过数据库操作强制解除分支依赖并清理？(y/N): ",
        });
      }

      // 仅当存在需要走 RPC 的普通会话时，才检查并提示 codex 二进制缺失
      const rpcCandidates = selectedRecords.filter(
        (r) => !r.hasLiveChildren && !r.isMissingFile,
      );
      if (rpcCandidates.length > 0 && !appServer.isAvailable()) {
        warnings.push({
          severity: "warn",
          message:
            "未检测到 codex 可执行文件（无法调用官方 App Server thread/delete 接口），将改用本地脱机清理（删除文件并执行 SQLite 数据库残留同步清理）。",
          requiresExplicitConfirm: true,
          confirmPrompt:
            "是否改用本地脱机清理（删除文件并执行 SQLite 数据库残留同步清理）？(y/N): ",
        });
      }

      if (!snapshot.dbHealthy) {
        warnings.push({
          severity: "warn",
          message: `Codex state 数据库读取异常（${snapshot.dbError ?? "未知原因"}），仅会清理本地文件与可读辅助库。`,
        });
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
      const { selectedRecords } = await resolveProjectRecords(
        plan.projectId,
        plan.selectedIds,
      );

      if (selectedRecords.length === 0) {
        return { itemCount: 0, totalFreedBytes: 0, details: [] };
      }

      const deletedIds = new Set<string>();
      let totalFreedBytes = 0;
      const details: string[] = [];

      const directLocalRecords: CodexThreadRecord[] = [];
      const rpcCandidates: CodexThreadRecord[] = [];

      for (const record of selectedRecords) {
        if (record.hasLiveChildren || record.isMissingFile) {
          directLocalRecords.push(record);
        } else {
          rpcCandidates.push(record);
        }
      }

      const fallbackRecords: CodexThreadRecord[] = [...directLocalRecords];

      if (rpcCandidates.length > 0 && appServer.isAvailable()) {
        const rolloutSizeBefore = new Map<string, number>();
        for (const record of rpcCandidates) {
          rolloutSizeBefore.set(
            record.id,
            measurePathsBytes(record.rolloutPaths),
          );
        }

        const rpcResult = await appServer.deleteThreads(
          rpcCandidates.map((r) => r.id),
        );
        const rpcSuccessSet = new Set(rpcResult.deletedIds);
        const rpcFailedSet = new Set(rpcResult.failedIds);

        if (rpcResult.error) {
          details.push(`App Server 提示: ${rpcResult.error}`);
        }

        for (const record of rpcCandidates) {
          if (rpcSuccessSet.has(record.id)) {
            deletedIds.add(record.id);

            // 清理关联可视化目录，并清干净 RPC 后可能残留的 .jsonl / .jsonl.zst 副本
            const visFreed = store.deleteVisualizationDirs(
              record.visualizationPaths,
            );
            const residualRolloutFreed = store.deleteRolloutFiles(
              record.rolloutPaths,
            );
            const rolloutFreed = Math.max(
              rolloutSizeBefore.get(record.id) ?? 0,
              residualRolloutFreed,
            );
            totalFreedBytes += rolloutFreed + visFreed;

            details.push(`已通过 App Server 删除 ${record.title}`);
          } else if (rpcFailedSet.has(record.id) || !rpcSuccessSet.has(record.id)) {
            fallbackRecords.push(record);
          }
        }
      } else {
        fallbackRecords.push(...rpcCandidates);
      }

      for (const record of fallbackRecords) {
        totalFreedBytes += store.deleteRecordFiles(record);
        deletedIds.add(record.id);

        const note = record.hasLiveChildren
          ? " (已解除分支依赖并清理)"
          : record.isMissingFile
            ? " (已清理数据库游标与关联残留)"
            : " (脱机同步清理)";
        details.push(`已本地清理 ${record.title}${note}`);
      }

      if (deletedIds.size > 0) {
        const { errors } = await store.syncStorageAfterDeletion(deletedIds);
        if (errors.length > 0) {
          for (const err of errors) {
            details.push(`数据库同步警告: ${err}`);
          }
        } else {
          details.push("已同步清理 SQLite 数据库关联记录与索引");
        }
        invalidateCache();
      }

      return {
        itemCount: deletedIds.size,
        totalFreedBytes,
        details,
      };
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
          label: rule.label,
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
          label: "清理残留可视化目录",
          description: `删除 ~/.codex/visualizations 下已无对应会话的 ${snapshot.orphanVisualizations.length} 个孤儿残留目录`,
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
          label: "清理残留数据库投影与日志",
          description: `清理已删除会话在数据库中的 ${orphanDbSummary.orphanThreadCount} 个孤儿记录并压缩空间 [${dbList}]`,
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
            details: ["没有发现需要清理的孤儿数据库记录"],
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
            details: [
              snapshot.dbError ??
                "state 数据库不可读，已阻断孤儿可视化目录清理以防误删",
            ],
          };
        }
        if (snapshot.liveIdsLower.size === 0) {
          return {
            itemCount: 0,
            totalFreedBytes: 0,
            details: ["未发现任何存活会话，为防误删已阻断孤儿可视化目录清理"],
          };
        }

        if (snapshot.orphanVisualizations.length === 0) {
          return {
            itemCount: 0,
            totalFreedBytes: 0,
            details: ["没有发现残留可视化目录"],
          };
        }

        const pathsToDelete = snapshot.orphanVisualizations.map((r) => r.path);
        const totalFreedBytes = store.deleteVisualizationDirs(pathsToDelete);
        invalidateCache();

        return {
          itemCount: pathsToDelete.length,
          totalFreedBytes,
          details: [
            `已清理 ${pathsToDelete.length} 个孤儿可视化目录，释放 ${formatFreedSpace(totalFreedBytes)}`,
          ],
        };
      }

      const rule = PROJECT_MAINTENANCE_RULES.find((r) => r.id === actionId);
      if (!rule) {
        throw new Error(`Codex 不支持维护动作: ${actionId}`);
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
          details: [`没有需要清理的${rule.label}条目`],
        };
      }

      let totalFreedBytes = 0;
      for (const record of targetRecords) {
        if (rule.deletePhysicalRollouts) {
          totalFreedBytes += store.deleteRecordFiles(record);
        } else {
          // cleanMissingFiles 仍需清理关联的可视化目录残留
          totalFreedBytes += store.deleteVisualizationDirs(
            record.visualizationPaths,
          );
        }
      }

      const targetIds = targetRecords.map((r) => r.id);
      const { errors } = await store.syncStorageAfterDeletion(targetIds);
      invalidateCache();

      const details = [rule.formatDetail(targetIds.length, totalFreedBytes)];
      for (const err of errors) {
        details.push(`数据库同步警告: ${err}`);
      }

      return {
        itemCount: targetIds.length,
        totalFreedBytes,
        details,
      };
    },
  };
}
