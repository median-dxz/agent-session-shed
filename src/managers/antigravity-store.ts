import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getPathSize, pathExists } from "../fs.ts";
import { isSqliteSupported, openSqlite, type SqliteDb } from "../sqlite-compat.ts";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_PBTXT_REGEX =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.pbtxt$/i;

const SUMMARY_COLUMNS = [
  "conversation_id",
  "title",
  "preview",
  "step_count",
  "last_modified_time",
  "workspace_uris",
  "project_id",
  "parent_conversation_id",
  "nesting_depth",
  "status",
  "killed",
  "app_data_dir",
] as const;

export interface AntigravitySummaryRow {
  conversation_id: string;
  title?: string;
  preview?: string;
  step_count?: number;
  last_modified_time?: string;
  workspace_uris?: string;
  project_id?: string;
  parent_conversation_id?: string;
  nesting_depth?: number;
  status?: string;
  killed?: number | boolean | string;
  app_data_dir?: string;
}

export interface SummaryDbSnapshot {
  dbExists: boolean;
  /** 仅当 DB 存在且只读加载成功时为 true；读取失败时绝不可将空集合用于孤儿检测 */
  dbHealthy: boolean;
  dbError?: string;
  rows: AntigravitySummaryRow[];
  rowsById: Map<string, AntigravitySummaryRow>;
  activeIdSetLower: Set<string>;
  childrenByParent: Map<string, Set<string>>;
}

export interface ResidualItem {
  id: string;
  path: string;
  sizeBytes: number;
  updatedAt: Date | null;
}

export interface CascadeResolution {
  selectedIds: string[];
  descendantIds: string[];
  allIds: string[];
}

export interface AntigravityStore {
  readonly rootPath: string;
  readonly conversationsRoot: string;
  readonly brainRoot: string;
  readonly annotationsRoot: string;
  readonly chapterTitlesRoot: string;
  readonly dbPath: string;
  readonly allowedDeleteRoots: readonly string[];
  getConversationPaths(id: string): string[];
  getConversationSize(id: string): number;
  isConversationArchived(id: string, killed?: number | boolean | string): boolean;
  loadSummarySnapshot(): Promise<SummaryDbSnapshot>;
  listDiskConversationIdsLower(): Set<string>;
  findResidualBrains(protectedIdsLower: Set<string>): ResidualItem[];
  findResidualAnnotations(protectedIdsLower: Set<string>): ResidualItem[];
  deleteSummaries(
    ids: Iterable<string>,
    options?: { allowUnsupportedSqlite?: boolean },
  ): Promise<{ skippedReason?: string }>;
}

export function parseFileUri(uri: string): string {
  const trimmed = uri.trim();
  if (!trimmed) return "";
  if (!/^file:/i.test(trimmed)) {
    return trimmed;
  }

  try {
    return fileURLToPath(trimmed);
  } catch {
    const stripped =
      process.platform === "win32"
        ? trimmed.replace(/^file:\/\/\/?/i, "")
        : trimmed.replace(/^file:\/\//i, "");
    try {
      return decodeURIComponent(stripped);
    } catch {
      return stripped;
    }
  }
}

export function parseWorkspaceUris(rawJson?: string): string[] {
  if (!rawJson) return [];

  try {
    const parsed = JSON.parse(rawJson);
    if (Array.isArray(parsed)) {
      return parsed
        .map((uri) => (typeof uri === "string" ? parseFileUri(uri) : ""))
        .filter(Boolean);
    }
  } catch {
    const matches = rawJson.match(/file:\/\/\/[^"\\]+/gi);
    if (matches) {
      return matches.map((m) => parseFileUri(m)).filter(Boolean);
    }
  }

  return [];
}

export function collectCascadeDescendants(
  rootIds: Iterable<string>,
  childrenByParent: Map<string, Set<string>>,
): CascadeResolution {
  const selectedSet = new Set<string>();
  const selectedIds: string[] = [];

  for (const id of rootIds) {
    if (!id || selectedSet.has(id)) continue;
    selectedSet.add(id);
    selectedIds.push(id);
  }

  const visited = new Set<string>(selectedSet);
  const descendantIds: string[] = [];
  const queue: string[] = [...selectedIds];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = childrenByParent.get(current);
    if (!children) continue;

    for (const childId of children) {
      if (!childId || visited.has(childId)) continue;
      visited.add(childId);
      descendantIds.push(childId);
      queue.push(childId);
    }
  }

  return {
    selectedIds,
    descendantIds,
    allIds: [...selectedIds, ...descendantIds],
  };
}

function getExistingTables(db: SqliteDb): Set<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function getTableColumns(db: SqliteDb, tableName: string): Set<string> {
  const rows = db
    .prepare(`PRAGMA table_info("${tableName}")`)
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function addParentEdge(
  childrenByParent: Map<string, Set<string>>,
  parentId: string | undefined,
  childId: string | undefined,
) {
  const parent = parentId?.trim();
  const child = childId?.trim();
  if (!parent || !child || parent === child) return;
  let set = childrenByParent.get(parent);
  if (!set) {
    set = new Set<string>();
    childrenByParent.set(parent, set);
  }
  set.add(child);
}

export function createAntigravityStore(rootPath: string): AntigravityStore {
  const conversationsRoot = path.join(rootPath, "conversations");
  const brainRoot = path.join(rootPath, "brain");
  const annotationsRoot = path.join(rootPath, "annotations");
  const chapterTitlesRoot = path.join(rootPath, "chapter_titles");
  const dbPath = path.join(rootPath, "conversation_summaries.db");
  const allowedDeleteRoots = [
    conversationsRoot,
    brainRoot,
    annotationsRoot,
    chapterTitlesRoot,
  ] as const;

  function getConversationPaths(id: string): string[] {
    const candidates = [
      path.join(conversationsRoot, `${id}.db`),
      path.join(conversationsRoot, `${id}.db-wal`),
      path.join(conversationsRoot, `${id}.db-shm`),
      path.join(conversationsRoot, `${id}.pb`),
      path.join(brainRoot, id),
      path.join(annotationsRoot, `${id}.pbtxt`),
      path.join(chapterTitlesRoot, `${id}.pb`),
    ];
    return candidates.filter((p) => pathExists(p));
  }

  function getConversationSize(id: string): number {
    let total = 0;
    for (const p of getConversationPaths(id)) {
      total += getPathSize(p);
    }
    return total;
  }

  function isConversationArchived(
    id: string,
    killed?: number | boolean | string,
  ): boolean {
    if (
      killed === true ||
      killed === 1 ||
      killed === "1" ||
      killed === "true"
    ) {
      return true;
    }

    const annotationFile = path.join(annotationsRoot, `${id}.pbtxt`);
    if (pathExists(annotationFile)) {
      try {
        const content = fs.readFileSync(annotationFile, "utf8");
        if (/archived:\s*true/.test(content)) {
          return true;
        }
      } catch {
        // 无法读取 annotation 文件时不中断列表构建
      }
    }
    return false;
  }

  async function loadSummarySnapshot(): Promise<SummaryDbSnapshot> {
    const emptySnapshot = (
      dbExists: boolean,
      dbError?: string,
    ): SummaryDbSnapshot => ({
      dbExists,
      dbHealthy: false,
      dbError,
      rows: [],
      rowsById: new Map(),
      activeIdSetLower: new Set(),
      childrenByParent: new Map(),
    });

    if (!pathExists(dbPath)) {
      return emptySnapshot(false);
    }

    if (!isSqliteSupported()) {
      return emptySnapshot(
        true,
        "当前运行环境缺少原生 SQLite 支持 (需要 Node 22.5+ 或 Bun)",
      );
    }

    let db: SqliteDb;
    try {
      db = await openSqlite(dbPath, { readonly: true });
    } catch (error) {
      return emptySnapshot(
        true,
        error instanceof Error ? error.message : String(error),
      );
    }

    try {
      const tables = getExistingTables(db);
      if (!tables.has("conversation_summaries")) {
        return emptySnapshot(true, "conversation_summaries 表不存在");
      }

      const existingCols = getTableColumns(db, "conversation_summaries");
      if (!existingCols.has("conversation_id")) {
        return emptySnapshot(true, "conversation_summaries 缺少 conversation_id 列");
      }

      const selectedCols = SUMMARY_COLUMNS.filter((col) => existingCols.has(col));
      const rows = db
        .prepare(`SELECT ${selectedCols.join(", ")} FROM conversation_summaries`)
        .all() as AntigravitySummaryRow[];

      const rowsById = new Map<string, AntigravitySummaryRow>();
      const activeIdSetLower = new Set<string>();
      const childrenByParent = new Map<string, Set<string>>();

      for (const row of rows) {
        if (!row.conversation_id) continue;
        rowsById.set(row.conversation_id, row);
        activeIdSetLower.add(row.conversation_id.toLowerCase());
        addParentEdge(
          childrenByParent,
          row.parent_conversation_id,
          row.conversation_id,
        );
      }

      if (tables.has("conversation_parents")) {
        const parentCols = getTableColumns(db, "conversation_parents");
        if (parentCols.has("conversation_id") && parentCols.has("parent_id")) {
          const parentRows = db
            .prepare("SELECT conversation_id, parent_id FROM conversation_parents")
            .all() as Array<{ conversation_id?: string; parent_id?: string }>;
          for (const rel of parentRows) {
            addParentEdge(childrenByParent, rel.parent_id, rel.conversation_id);
          }
        }
      }

      return {
        dbExists: true,
        dbHealthy: true,
        rows,
        rowsById,
        activeIdSetLower,
        childrenByParent,
      };
    } catch (error) {
      return emptySnapshot(
        true,
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      db.close();
    }
  }

  function listDiskConversationIdsLower(): Set<string> {
    const ids = new Set<string>();
    if (!pathExists(conversationsRoot)) return ids;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(conversationsRoot, { withFileTypes: true });
    } catch {
      return ids;
    }

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (entry.name.endsWith(".db")) {
        ids.add(entry.name.slice(0, -3).toLowerCase());
      } else if (entry.name.endsWith(".pb")) {
        ids.add(entry.name.slice(0, -3).toLowerCase());
      }
    }

    return ids;
  }

  function findResidualBrains(protectedIdsLower: Set<string>): ResidualItem[] {
    if (!pathExists(brainRoot)) return [];

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(brainRoot, { withFileTypes: true });
    } catch {
      return [];
    }

    const items: ResidualItem[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!UUID_REGEX.test(entry.name)) continue;
      if (protectedIdsLower.has(entry.name.toLowerCase())) continue;

      const targetPath = path.join(brainRoot, entry.name);
      let updatedAt: Date | null = null;
      try {
        updatedAt = fs.statSync(targetPath).mtime;
      } catch {
        // ignore stat errors
      }
      items.push({
        id: entry.name,
        path: targetPath,
        sizeBytes: getPathSize(targetPath),
        updatedAt,
      });
    }

    return items;
  }

  function findResidualAnnotations(
    protectedIdsLower: Set<string>,
  ): ResidualItem[] {
    if (!pathExists(annotationsRoot)) return [];

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(annotationsRoot, { withFileTypes: true });
    } catch {
      return [];
    }

    const items: ResidualItem[] = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = entry.name.match(UUID_PBTXT_REGEX);
      if (!match) continue;
      const id = match[1];
      if (protectedIdsLower.has(id.toLowerCase())) continue;

      const targetPath = path.join(annotationsRoot, entry.name);
      let updatedAt: Date | null = null;
      let sizeBytes = 0;
      try {
        const stat = fs.statSync(targetPath);
        updatedAt = stat.mtime;
        sizeBytes = stat.size;
      } catch {
        // ignore stat errors
      }
      items.push({
        id,
        path: targetPath,
        sizeBytes,
        updatedAt,
      });
    }

    return items;
  }

  async function deleteSummaries(
    ids: Iterable<string>,
    options: { allowUnsupportedSqlite?: boolean } = {},
  ): Promise<{ skippedReason?: string }> {
    const idList = Array.from(new Set(ids)).filter(Boolean);
    if (idList.length === 0 || !pathExists(dbPath)) {
      return {};
    }

    if (!isSqliteSupported()) {
      if (options.allowUnsupportedSqlite) {
        return {
          skippedReason:
            "当前运行环境缺少原生 SQLite 支持，已跳过 conversation_summaries.db 索引清理",
        };
      }
      throw new Error(
        "当前运行环境缺少原生 SQLite 支持，无法清理 conversation_summaries.db",
      );
    }

    const db = await openSqlite(dbPath, { readonly: false });
    try {
      const tables = getExistingTables(db);
      const summaryCols = tables.has("conversation_summaries")
        ? getTableColumns(db, "conversation_summaries")
        : new Set<string>();
      const parentCols = tables.has("conversation_parents")
        ? getTableColumns(db, "conversation_parents")
        : new Set<string>();

      db.exec("BEGIN IMMEDIATE;");
      const delSummary = summaryCols.has("conversation_id")
        ? db.prepare("DELETE FROM conversation_summaries WHERE conversation_id = ?")
        : null;
      const delChildSummary = summaryCols.has("parent_conversation_id")
        ? db.prepare(
            "DELETE FROM conversation_summaries WHERE parent_conversation_id = ?",
          )
        : null;
      const delFts = tables.has("conversations_fts")
        ? db.prepare("DELETE FROM conversations_fts WHERE conversation_id = ?")
        : null;
      const delParents =
        parentCols.has("conversation_id") && parentCols.has("parent_id")
          ? db.prepare(
              "DELETE FROM conversation_parents WHERE conversation_id = ? OR parent_id = ?",
            )
          : null;

      for (const id of idList) {
        delSummary?.run(id);
        delChildSummary?.run(id);
        delFts?.run(id);
        delParents?.run(id, id);
      }

      db.exec("COMMIT;");
      return {};
    } catch (error) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // ignore rollback failure
      }
      throw new Error(
        `Antigravity 数据库清理失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      db.close();
    }
  }

  return {
    rootPath,
    conversationsRoot,
    brainRoot,
    annotationsRoot,
    chapterTitlesRoot,
    dbPath,
    allowedDeleteRoots,
    getConversationPaths,
    getConversationSize,
    isConversationArchived,
    loadSummarySnapshot,
    listDiskConversationIdsLower,
    findResidualBrains,
    findResidualAnnotations,
    deleteSummaries,
  };
}
