import fs from "node:fs";
import path from "node:path";
import {
  deletePaths,
  getHomePath,
  getPathSize,
  isCommandAvailable,
  pathExists,
  readTextFile,
  runCommand,
} from "../fs.ts";
import { parseRelativeTime, truncate } from "../format.ts";
import { t } from "../i18n.ts";
import type {
  AgentManager,
  AgentProject,
  CleanupResult,
  ConversationItem,
  DeletePlan,
  ListProjectsOptions,
  MaintenancePlan,
  ProjectMaintenanceEntry,
} from "../types.ts";

const GEMINI_ROOT = getHomePath(".gemini");
const GEMINI_TMP_ROOT = path.join(GEMINI_ROOT, "tmp");
const GEMINI_HISTORY_ROOT = path.join(GEMINI_ROOT, "history");
const GEMINI_PROJECTS_JSON = path.join(GEMINI_ROOT, "projects.json");

interface GeminiProjectRecord {
  project: AgentProject;
  slug: string;
}

interface GeminiSessionRecord {
  item: ConversationItem;
  index: number;
}

function getGeminiProjectDataSize(slug: string) {
  return (
    getPathSize(path.join(GEMINI_TMP_ROOT, slug)) +
    getPathSize(path.join(GEMINI_HISTORY_ROOT, slug))
  );
}

function getProjectRootFromMetadata(projectDir: string) {
  const metadataPath = path.join(projectDir, ".project_root");
  if (!pathExists(metadataPath)) return null;

  const content = readTextFile(metadataPath).trim();
  return content ? content : null;
}

function getGeminiProjectFromIndex(): GeminiProjectRecord[] {
  if (!pathExists(GEMINI_PROJECTS_JSON)) return [];

  try {
    const parsed = JSON.parse(readTextFile(GEMINI_PROJECTS_JSON)) as {
      projects?: Record<string, string>;
    };

    return Object.entries(parsed.projects ?? {}).map(([rootPath, slug]) => ({
      slug,
      project: {
        id: rootPath.toLowerCase(),
        name: slug,
        rootPath,
        isVirtual: false,
        conversationCount: null,
        totalSizeBytes: getGeminiProjectDataSize(slug),
      },
    }));
  } catch {
    return [];
  }
}

function getGeminiFallbackProjects(): GeminiProjectRecord[] {
  const discovered = new Map<string, GeminiProjectRecord>();

  for (const baseDir of [GEMINI_TMP_ROOT, GEMINI_HISTORY_ROOT]) {
    if (!pathExists(baseDir)) continue;

    for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const projectDir = path.join(baseDir, entry.name);
      const rootPath = getProjectRootFromMetadata(projectDir);
      if (!rootPath) continue;

      const key = rootPath.toLowerCase();
      if (discovered.has(key)) continue;

      discovered.set(key, {
        slug: entry.name,
        project: {
          id: key,
          name: entry.name,
          rootPath,
          isVirtual: false,
          conversationCount: null,
          totalSizeBytes: getGeminiProjectDataSize(entry.name),
        },
      });
    }
  }

  return [...discovered.values()];
}

function mergeGeminiProjects(): GeminiProjectRecord[] {
  const merged = new Map<string, GeminiProjectRecord>();

  for (const record of [...getGeminiProjectFromIndex(), ...getGeminiFallbackProjects()]) {
    merged.set(record.project.id, record);
  }

  return [...merged.values()].sort((left, right) =>
    left.project.name.localeCompare(right.project.name),
  );
}

function parseGeminiSessions(output: string): GeminiSessionRecord[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .flatMap((line) => {
      const match = line.match(
        /^\s*(\d+)\.\s*(.*?)\s*\(([^)]+)\)\s*\[([0-9a-f-]+)\]\s*$/i,
      );
      if (!match) return [];

      const index = Number.parseInt(match[1], 10);
      const title = match[2].trim() || t().gemini.untitledSession;
      const updatedAt = parseRelativeTime(match[3]);
      const sessionId = match[4];

      return [
        {
          index,
          item: {
            id: sessionId,
            title,
            preview: title,
            updatedAt,
            sizeBytes: null,
            lifecycle: "active",
            origin: "user",
            integrity: "ok",
          } satisfies ConversationItem,
        },
      ];
    });
}

function removeGeminiProjectIndex(rootPath: string) {
  if (!pathExists(GEMINI_PROJECTS_JSON)) return;

  try {
    const parsed = JSON.parse(readTextFile(GEMINI_PROJECTS_JSON)) as {
      projects?: Record<string, string>;
    };
    const nextProjects = Object.fromEntries(
      Object.entries(parsed.projects ?? {}).filter(([key]) => key !== rootPath),
    );
    fs.writeFileSync(
      GEMINI_PROJECTS_JSON,
      `${JSON.stringify({ ...parsed, projects: nextProjects }, null, 2)}\n`,
    );
  } catch {
    // ignore broken index file and only clean directories
  }
}

export function createGeminiManager(): AgentManager {
  let cachedProjects: Map<string, GeminiProjectRecord> | null = null;
  const cachedSessions = new Map<string, Map<string, GeminiSessionRecord>>();

  const getProjectMap = (forceRefresh = false) => {
    if (!cachedProjects || forceRefresh) {
      cachedProjects = new Map(
        mergeGeminiProjects().map((record) => [record.project.id, record]),
      );
    }
    return cachedProjects;
  };

  const invalidateCache = () => {
    cachedProjects = null;
    cachedSessions.clear();
  };

  const loadSessions = async (projectId: string): Promise<GeminiSessionRecord[]> => {
    const record = getProjectMap().get(projectId);
    if (!record || !record.project.rootPath) return [];

    const result = await runCommand("gemini", ["--list-sessions"], {
      cwd: record.project.rootPath,
    });

    if (result.code !== 0) {
      throw new Error(result.stderr.trim() || t().gemini.listSessionsFailed);
    }

    const sessions = parseGeminiSessions(result.stdout).sort((left, right) => {
      return (
        (right.item.updatedAt?.getTime() ?? 0) -
        (left.item.updatedAt?.getTime() ?? 0)
      );
    });

    cachedSessions.set(
      projectId,
      new Map(sessions.map((entry) => [entry.item.id, entry])),
    );
    return sessions;
  };

  return {
    kind: "gemini",
    label: "Gemini",
    rootPath: GEMINI_ROOT,
    async isAvailable() {
      if (!pathExists(GEMINI_ROOT)) {
        return { ok: false, reason: t().gemini.missingRoot };
      }
      if (!isCommandAvailable("gemini")) {
        return { ok: false, reason: t().gemini.missingCli };
      }
      return { ok: true };
    },
    async listProjects(options?: ListProjectsOptions) {
      return [...getProjectMap(Boolean(options?.forceRefresh)).values()].map(
        (record) => record.project,
      );
    },
    async listConversations(projectId: string) {
      const sessions = await loadSessions(projectId);
      return sessions.map((entry) => entry.item);
    },
    async planDelete(projectId: string, conversationIds: string[]): Promise<DeletePlan> {
      const uniqueIds = Array.from(new Set(conversationIds));
      return {
        projectId,
        selectedIds: uniqueIds,
        cascadeCount: 0,
        estimatedFreedBytes: null,
        warnings: [],
      };
    },
    async deleteConversations(plan: DeletePlan): Promise<CleanupResult> {
      const record = getProjectMap().get(plan.projectId);
      if (!record || !record.project.rootPath) {
        return { itemCount: 0, totalFreedBytes: null, details: [] };
      }

      if (!cachedSessions.has(plan.projectId)) {
        await loadSessions(plan.projectId);
      }
      const sessionMap = cachedSessions.get(plan.projectId) ?? new Map();
      const targets = plan.selectedIds
        .map((id) => sessionMap.get(id))
        .filter((entry): entry is GeminiSessionRecord => Boolean(entry))
        .sort((left, right) => right.index - left.index);

      const details: string[] = [];
      for (const entry of targets) {
        const result = await runCommand(
          "gemini",
          ["--delete-session", String(entry.index)],
          { cwd: record.project.rootPath },
        );

        if (result.code !== 0) {
          throw new Error(
            result.stderr.trim() || t().gemini.deleteSessionFailed(entry.item.id),
          );
        }
        details.push(t().gemini.deletedSession(truncate(entry.item.title, 60)));
      }

      cachedSessions.delete(plan.projectId);
      return {
        itemCount: targets.length,
        totalFreedBytes: null,
        details,
      };
    },
    async listMaintenancePlans(): Promise<MaintenancePlan[]> {
      const records = [...getProjectMap(true).values()];
      const tmpTargets: ProjectMaintenanceEntry[] = [];
      const folderTargets: ProjectMaintenanceEntry[] = [];

      for (const record of records) {
        const tmpBytes = getPathSize(path.join(GEMINI_TMP_ROOT, record.slug));
        if (tmpBytes > 0) {
          tmpTargets.push({
            projectId: record.project.id,
            projectName: record.project.name,
            impact: { kind: "bytes", totalBytes: tmpBytes },
          });
        }

        const totalBytes = getGeminiProjectDataSize(record.slug);
        if (totalBytes > 0) {
          folderTargets.push({
            projectId: record.project.id,
            projectName: record.project.name,
            impact: { kind: "bytes", totalBytes },
          });
        }
      }

      const plans: MaintenancePlan[] = [];
      if (tmpTargets.length > 0) {
        const totalBytes = tmpTargets.reduce(
          (sum, entry) =>
            sum + (entry.impact.kind === "bytes" ? entry.impact.totalBytes : 0),
          0,
        );
        plans.push({
          scope: "project",
          id: "cleanTmp",
          label: t().gemini.cleanTmpLabel,
          description: t().gemini.cleanTmpDesc,
          impact: { kind: "bytes", totalBytes },
          targets: tmpTargets,
        });
      }

      if (folderTargets.length > 0) {
        const totalBytes = folderTargets.reduce(
          (sum, entry) =>
            sum + (entry.impact.kind === "bytes" ? entry.impact.totalBytes : 0),
          0,
        );
        plans.push({
          scope: "project",
          id: "cleanProjectFolder",
          label: t().gemini.cleanProjectLabel,
          description: t().gemini.cleanProjectDesc,
          impact: { kind: "bytes", totalBytes },
          targets: folderTargets,
        });
      }

      return plans;
    },
    async runMaintenancePlan(
      actionId: string,
      projectIds?: string[],
    ): Promise<CleanupResult> {
      if (actionId !== "cleanTmp" && actionId !== "cleanProjectFolder") {
        throw new Error(t().gemini.unsupportedAction(actionId));
      }

      const projectMap = getProjectMap(true);
      const selectedIds = projectIds ?? [...projectMap.keys()];
      let itemCount = 0;
      let totalFreedBytes = 0;
      const details: string[] = [];

      for (const projectId of selectedIds) {
        const record = projectMap.get(projectId);
        if (!record) continue;

        if (actionId === "cleanTmp") {
          const targetDir = path.join(GEMINI_TMP_ROOT, record.slug);
          const freed = deletePaths([targetDir], [GEMINI_TMP_ROOT]);
          if (freed > 0) itemCount += 1;
          totalFreedBytes += freed;
          details.push(t().gemini.cleanedTmp(record.slug));
          continue;
        }

        const targetPaths = [
          path.join(GEMINI_TMP_ROOT, record.slug),
          path.join(GEMINI_HISTORY_ROOT, record.slug),
        ];
        const freed = deletePaths(targetPaths, [
          GEMINI_TMP_ROOT,
          GEMINI_HISTORY_ROOT,
        ]);
        if (record.project.rootPath) {
          removeGeminiProjectIndex(record.project.rootPath);
        }
        if (freed > 0) itemCount += 1;
        totalFreedBytes += freed;
        details.push(t().gemini.cleanedProject(record.slug));
      }

      invalidateCache();
      return {
        itemCount,
        totalFreedBytes,
        details,
      };
    },
  };
}
