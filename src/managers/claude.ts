import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  deletePaths,
  getHomePath,
  getPathSize,
  normalizePath,
  pathExists,
} from "../fs.ts";
import { cleanPreviewText, parseSafeDate } from "../format.ts";
import { t } from "../i18n.ts";
import type {
  AgentManager,
  AgentProject,
  CleanupResult,
  ConversationItem,
  DeletePlan,
  ListProjectsOptions,
  MaintenancePlan,
} from "../types.ts";

function getSessionIdFromFileName(fileName: string) {
  return fileName.endsWith(".jsonl") ? fileName.slice(0, -6) : fileName;
}

function extractPreviewFromLine(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  let row: any;
  try {
    row = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (row?.type !== "user" || row?.message?.role !== "user") return null;
  if (row?.isMeta) return null;

  const rawContent = row.message.content;
  const rawText = Array.isArray(rawContent)
    ? rawContent
        .filter((part: any) => part?.type === "text")
        .map((part: any) => String(part.text ?? ""))
        .join(" ")
    : typeof rawContent === "string"
      ? rawContent
      : "";

  if (!rawText) return null;
  if (rawText.includes("<local-command-")) return null;
  if (rawText.includes("<command-name>")) return null;
  if (rawText.includes("<command-message>")) return null;
  if (rawText.includes("<command-args>")) return null;
  if (rawText.includes("<local-command-caveat>")) return null;

  const normalized = cleanPreviewText(
    rawText.replace(/<[^>]+>/g, " ").replace(/\u001b\[[0-9;]*m/g, " "),
  );

  if (!normalized) return null;
  if (/^\/[a-z0-9_-]+/i.test(normalized)) return null;

  return normalized;
}

export function extractClaudePreview(jsonlPath: string): string {
  const CHUNK_SIZE = 16 * 1024;
  let fd: number;
  try {
    fd = fs.openSync(jsonlPath, "r");
  } catch {
    return t().claude.fallbackPreview;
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
        const preview = extractPreviewFromLine(
          text.slice(lineStart, newlineIndex),
        );
        lineStart = newlineIndex + 1;
        if (preview) return preview;
      }

      remainder = text.slice(lineStart);
    }

    const finalText = remainder + decoder.end();
    if (finalText) {
      const preview = extractPreviewFromLine(finalText);
      if (preview) return preview;
    }
  } finally {
    fs.closeSync(fd);
  }

  return t().claude.fallbackPreview;
}

function listClaudeSessionIds(projectDir: string): string[] {
  if (!pathExists(projectDir)) return [];

  try {
    return fs
      .readdirSync(projectDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
      .map((entry) => getSessionIdFromFileName(entry.name));
  } catch {
    return [];
  }
}

function getClaudeSession(
  projectDir: string,
  sessionId: string,
): ConversationItem {
  const jsonlPath = path.join(projectDir, `${sessionId}.jsonl`);
  const subagentDir = path.join(projectDir, sessionId);
  let updatedAt: Date | null = null;
  let jsonlSize = 0;

  try {
    const stat = fs.statSync(jsonlPath);
    updatedAt = parseSafeDate(stat.mtime);
    jsonlSize = stat.size;
  } catch {
    // ignore stat errors
  }

  const totalSize = jsonlSize + getPathSize(subagentDir);
  const preview = extractClaudePreview(jsonlPath);

  return {
    id: sessionId,
    title: preview,
    preview,
    updatedAt,
    sizeBytes: totalSize,
    lifecycle: "active",
    origin: "user",
    integrity: "ok",
  };
}

export function createClaudeManager(customRoot?: string): AgentManager {
  const rootPath =
    customRoot ??
    (process.env.CLAUDE_CONFIG_DIR
      ? path.join(process.env.CLAUDE_CONFIG_DIR, "projects")
      : getHomePath(".claude", "projects"));

  function listProjectDirs(): string[] {
    if (!pathExists(rootPath)) return [];
    try {
      return fs
        .readdirSync(rootPath, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(rootPath, entry.name));
    } catch {
      return [];
    }
  }

  function resolveProjectDir(projectId: string): string | null {
    if (!projectId) return null;
    const targetNorm = normalizePath(projectId);
    for (const dir of listProjectDirs()) {
      if (dir === projectId || normalizePath(dir) === targetNorm) {
        return dir;
      }
    }
    return null;
  }

  return {
    kind: "claude",
    label: "Claude",
    rootPath,
    async isAvailable() {
      return pathExists(rootPath)
        ? { ok: true }
        : { ok: false, reason: t().common.notFound(rootPath) };
    },
    async listProjects(_options?: ListProjectsOptions): Promise<AgentProject[]> {
      return listProjectDirs()
        .map((projectDir) => {
          const sessionIds = listClaudeSessionIds(projectDir);
          const totalSizeBytes = sessionIds.reduce((sum, sessionId) => {
            const jsonlPath = path.join(projectDir, `${sessionId}.jsonl`);
            const subagentDir = path.join(projectDir, sessionId);
            return sum + getPathSize(jsonlPath) + getPathSize(subagentDir);
          }, 0);

          return {
            id: projectDir,
            name: path.basename(projectDir),
            rootPath: projectDir,
            isVirtual: false,
            conversationCount: sessionIds.length,
            totalSizeBytes,
          } satisfies AgentProject;
        })
        .sort((left, right) => left.name.localeCompare(right.name));
    },
    async listConversations(projectId: string): Promise<ConversationItem[]> {
      const projectDir = resolveProjectDir(projectId);
      if (!projectDir) return [];

      return listClaudeSessionIds(projectDir)
        .map((sessionId) => getClaudeSession(projectDir, sessionId))
        .sort((left, right) => {
          return (
            (right.updatedAt?.getTime() ?? 0) - (left.updatedAt?.getTime() ?? 0)
          );
        });
    },
    async planDelete(
      projectId: string,
      conversationIds: string[],
    ): Promise<DeletePlan> {
      const selectedIds = Array.from(new Set(conversationIds.filter(Boolean)));
      const projectDir = resolveProjectDir(projectId);
      let estimatedFreedBytes = 0;

      if (projectDir) {
        for (const sessionId of selectedIds) {
          const jsonlPath = path.join(projectDir, `${sessionId}.jsonl`);
          const subagentDir = path.join(projectDir, sessionId);
          estimatedFreedBytes +=
            getPathSize(jsonlPath) + getPathSize(subagentDir);
        }
      }

      return {
        projectId,
        selectedIds,
        cascadeCount: 0,
        estimatedFreedBytes,
        warnings: [],
      };
    },
    async deleteConversations(plan: DeletePlan): Promise<CleanupResult> {
      const projectDir = resolveProjectDir(plan.projectId);
      const uniqueIds = Array.from(new Set(plan.selectedIds.filter(Boolean)));
      if (!projectDir || uniqueIds.length === 0) {
        return { itemCount: 0, totalFreedBytes: 0, details: [] };
      }

      const pathsToDelete: string[] = [];
      for (const sessionId of uniqueIds) {
        pathsToDelete.push(
          path.join(projectDir, `${sessionId}.jsonl`),
          path.join(projectDir, sessionId),
        );
      }

      const totalFreedBytes = deletePaths(pathsToDelete, [rootPath]);

      return {
        itemCount: uniqueIds.length,
        totalFreedBytes,
        details: uniqueIds.map((id) => t().claude.deletedSession(id.slice(0, 8))),
      };
    },
    async listMaintenancePlans(): Promise<MaintenancePlan[]> {
      return [];
    },
    async runMaintenancePlan(): Promise<CleanupResult> {
      throw new Error(t().claude.noMaintenance);
    },
  };
}
