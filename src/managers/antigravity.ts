import fs from "node:fs";
import path from "node:path";
import { deletePaths, getHomePath, normalizePath, pathExists } from "../fs.ts";
import { isSqliteSupported } from "../sqlite-compat.ts";
import { formatSize, parseSafeDate } from "../format.ts";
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
  parseFileUri,
  parseWorkspaceUris,
  type AntigravitySummaryRow,
  type ResidualItem,
  type SummaryDbSnapshot,
} from "./antigravity-store.ts";

const GLOBAL_PROJECT_ID = "__GLOBAL__";

interface ProjectConfig {
  id: string;
  name: string;
  rootPath?: string;
}

interface ResolvedProject {
  key: string;
  name: string;
  rootPath: string | null;
  isVirtual: boolean;
}

interface CachedAntigravitySnapshot {
  dbSnapshot: SummaryDbSnapshot;
  projects: AgentProject[];
  conversationsByProject: Map<string, ConversationItem[]>;
  sizeByConversationId: Map<string, number>;
  titleByConversationId: Map<string, string>;
  residualBrains: ResidualItem[] | null;
  residualAnnotations: ResidualItem[] | null;
}

function loadAntigravityProjects(
  customConfigDir?: string,
): Map<string, ProjectConfig> {
  const configProjectsDir =
    customConfigDir ?? getHomePath(".gemini", "config", "projects");
  const map = new Map<string, ProjectConfig>();
  if (!pathExists(configProjectsDir)) return map;

  try {
    const entries = fs.readdirSync(configProjectsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      try {
        const fullPath = path.join(configProjectsDir, entry.name);
        const raw = fs.readFileSync(fullPath, "utf8");
        const data = JSON.parse(raw);
        if (
          data &&
          typeof data.id === "string" &&
          typeof data.name === "string"
        ) {
          let rootPath: string | undefined;
          const resources = data.projectResources?.resources;
          if (Array.isArray(resources) && resources.length > 0) {
            const firstUri =
              resources[0]?.folderUri || resources[0]?.gitFolder?.folderUri;
            if (typeof firstUri === "string") {
              rootPath = parseFileUri(firstUri) || undefined;
            }
          }
          map.set(data.id, {
            id: data.id,
            name: data.name,
            rootPath,
          });
        }
      } catch {
        // 忽略单个损坏的项目配置文件
      }
    }
  } catch {
    // 忽略目录不可读情况
  }

  return map;
}

function resolveProjectKey(
  row: AntigravitySummaryRow,
  projectConfigs: Map<string, ProjectConfig>,
): ResolvedProject {
  const uris = parseWorkspaceUris(row.workspace_uris);
  const firstUri = uris[0];
  const projectId = row.project_id?.trim() || "";
  const isGlobal = !firstUri || projectId === "outside-of-project";

  if (isGlobal) {
    return {
      key: GLOBAL_PROJECT_ID,
      name: t().antigravity.globalProjectName,
      rootPath: null,
      isVirtual: true,
    };
  }

  const config = projectId ? projectConfigs.get(projectId) : undefined;
  if (config) {
    return {
      key: config.id,
      name: config.name,
      rootPath: config.rootPath || firstUri,
      isVirtual: false,
    };
  }

  return {
    key: projectId || normalizePath(firstUri),
    name: path.basename(firstUri) || firstUri,
    rootPath: firstUri,
    isVirtual: false,
  };
}

function isDesktopRow(row: AntigravitySummaryRow): boolean {
  const appDir = row.app_data_dir?.trim();
  return !appDir || appDir === "antigravity";
}

function formatConversationTitle(row: AntigravitySummaryRow): string {
  return (
    row.title?.trim() ||
    row.preview?.trim() ||
    t().common.sessionFallback(row.conversation_id.slice(0, 8))
  );
}

export function createAntigravityManager(
  customRoot?: string,
  customConfigDir?: string,
): AgentManager {
  const rootPath = customRoot ?? getHomePath(".gemini", "antigravity");
  const store = createAntigravityStore(rootPath);
  let cachedSnapshot: CachedAntigravitySnapshot | null = null;

  function invalidateCache() {
    cachedSnapshot = null;
  }

  async function ensureSnapshot(
    forceRefresh = false,
  ): Promise<CachedAntigravitySnapshot> {
    if (cachedSnapshot && !forceRefresh) {
      return cachedSnapshot;
    }

    const dbSnapshot = await store.loadSummarySnapshot();
    const projectConfigs = loadAntigravityProjects(customConfigDir);
    const titleByConversationId = new Map<string, string>();
    const sizeByConversationId = new Map<string, number>();

    for (const row of dbSnapshot.rows) {
      if (!row.conversation_id) continue;
      titleByConversationId.set(
        row.conversation_id,
        formatConversationTitle(row),
      );
    }

    const projectBuckets = new Map<
      string,
      {
        info: ResolvedProject;
        conversations: ConversationItem[];
        totalSizeBytes: number;
      }
    >();

    if (dbSnapshot.dbHealthy) {
      for (const row of dbSnapshot.rows) {
        if (!row.conversation_id || !isDesktopRow(row)) continue;

        const sizeBytes = store.getConversationSize(row.conversation_id);
        sizeByConversationId.set(row.conversation_id, sizeBytes);

        const title = titleByConversationId.get(row.conversation_id)!;
        const preview = row.preview?.trim() || title;
        const updatedAt = parseSafeDate(row.last_modified_time);
        const archived = store.isConversationArchived(
          row.conversation_id,
          row.killed,
        );

        const parentId = row.parent_conversation_id?.trim() || "";
        const nestingDepth = row.nesting_depth ?? 0;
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
          id: row.conversation_id,
          title,
          preview,
          updatedAt,
          sizeBytes,
          lifecycle: archived ? "archived" : "active",
          origin: isSubagent ? "subagent" : "user",
          integrity: "ok",
          ...(lineage ? { lineage } : {}),
        };

        const resolved = resolveProjectKey(row, projectConfigs);
        let bucket = projectBuckets.get(resolved.key);
        if (!bucket) {
          bucket = {
            info: resolved,
            conversations: [],
            totalSizeBytes: 0,
          };
          projectBuckets.set(resolved.key, bucket);
        }

        bucket.conversations.push(item);
        bucket.totalSizeBytes += sizeBytes;
      }
    }

    const projects: AgentProject[] = [];
    const conversationsByProject = new Map<string, ConversationItem[]>();

    for (const bucket of projectBuckets.values()) {
      if (bucket.conversations.length === 0) continue;

      bucket.conversations.sort((a, b) => {
        return (b.updatedAt?.getTime() ?? 0) - (a.updatedAt?.getTime() ?? 0);
      });

      conversationsByProject.set(bucket.info.key, bucket.conversations);
      projects.push({
        id: bucket.info.key,
        name: bucket.info.name,
        rootPath: bucket.info.rootPath,
        isVirtual: bucket.info.isVirtual,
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
      residualBrains: null,
      residualAnnotations: null,
    };

    return cachedSnapshot;
  }

  function getProtectedIdsLower(dbSnapshot: SummaryDbSnapshot): Set<string> {
    const protectedIds = new Set<string>(dbSnapshot.activeIdSetLower);
    for (const idLower of store.listDiskConversationIdsLower()) {
      protectedIds.add(idLower);
    }
    return protectedIds;
  }

  function computeResiduals(snapshot: CachedAntigravitySnapshot): {
    brains: ResidualItem[];
    annotations: ResidualItem[];
  } {
    if (!snapshot.dbSnapshot.dbHealthy) {
      return { brains: [], annotations: [] };
    }

    if (
      snapshot.residualBrains === null ||
      snapshot.residualAnnotations === null
    ) {
      const protectedIds = getProtectedIdsLower(snapshot.dbSnapshot);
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
    kind: "antigravity",
    label: "Antigravity",
    rootPath,
    async isAvailable() {
      if (!isSqliteSupported()) {
        return {
          ok: false,
          reason: t().common.sqliteUnavailable,
        };
      }
      if (!pathExists(rootPath)) {
        return { ok: false, reason: t().common.notFound(rootPath) };
      }
      if (!pathExists(store.dbPath)) {
        return { ok: false, reason: t().common.notFound(store.dbPath) };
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

      return {
        projectId,
        selectedIds: cascade.selectedIds,
        cascadeCount: cascade.descendantIds.length,
        estimatedFreedBytes,
        warnings,
      };
    },
    async deleteConversations(plan: DeletePlan): Promise<CleanupResult> {
      const dbSnapshot = await store.loadSummarySnapshot();
      if (dbSnapshot.dbExists && !dbSnapshot.dbHealthy) {
        throw new Error(
          t().antigravity.dbUnreadableAbort(
            dbSnapshot.dbError ?? t().common.unknownError,
          ),
        );
      }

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

      await store.deleteSummaries(cascade.allIds);
      invalidateCache();

      const details = cascade.selectedIds.map((id) => {
        const row = dbSnapshot.rowsById.get(id);
        const title = row ? formatConversationTitle(row) : id.slice(0, 8);
        return t().antigravity.deletedSession(title);
      });

      if (cascade.descendantIds.length > 0) {
        details.push(
          t().antigravity.cascadedCleaned(cascade.descendantIds.length),
        );
      }

      return {
        itemCount: cascade.allIds.length,
        totalFreedBytes,
        details,
      };
    },
    async listMaintenancePlans(): Promise<MaintenancePlan[]> {
      const snapshot = await ensureSnapshot(false);
      if (!snapshot.dbSnapshot.dbHealthy) {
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
          description: t().antigravity.cleanOrphanBrainsDesc(brains.length),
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
          description: t().antigravity.cleanOrphanAnnotationsDesc(annotations.length),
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
      if (!snapshot.dbSnapshot.dbHealthy) {
        return {
          itemCount: 0,
          totalFreedBytes: 0,
          details: [
            t().antigravity.dbUnreadableSkipMaintenance(snapshot.dbSnapshot.dbError),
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
        throw new Error(t().antigravity.unsupportedAction("Antigravity", actionId));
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
