import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {
  cleanDisplayPath,
  deletePaths,
  getHomePath,
  getPathSize,
  listFilesRecursive,
  normalizePath,
  pathExists,
  readJsonLines,
  writeJsonLines,
} from "../../fs.ts";
import { parseSafeDate } from "../../format.ts";
import { t } from "../../i18n.ts";
import {
  isSqliteSupported,
  openSqlite,
  type SqliteDb,
} from "../../sqlite-compat.ts";

export interface CodexThreadParentRef {
  id: string;
  title: string;
  isOrphan: boolean;
}

export interface CodexThreadRecord {
  id: string;
  projectId: string;
  projectRootPath: string;
  isVirtualProject: boolean;
  title: string;
  preview: string;
  updatedAt: Date | null;
  sizeBytes: number;
  rolloutPaths: string[];
  visualizationPaths: string[];
  isArchived: boolean;
  isMissingFile: boolean;
  isGuardian: boolean;
  isExec: boolean;
  hasLiveChildren: boolean;
  parent?: CodexThreadParentRef;
}

export interface ResidualVisualizationItem {
  id: string;
  path: string;
  sizeBytes: number;
  updatedAt: Date | null;
}

export interface CodexScanSnapshot {
  dbPath: string | null;
  dbHealthy: boolean;
  dbError?: string;
  records: CodexThreadRecord[];
  liveIds: Set<string>;
  liveIdsLower: Set<string>;
  parentToChildren: Map<string, Set<string>>;
  orphanVisualizations: ResidualVisualizationItem[];
}

export interface DeletionResidual {
  id: string;
  store: string;
}

export function resolveCodexRoot(customRoot?: string): string {
  if (customRoot && customRoot.trim()) {
    return customRoot;
  }
  const envHome = process.env.CODEX_HOME?.trim();
  if (envHome) {
    return path.resolve(envHome);
  }
  return getHomePath(".codex");
}

export function collectCodexDescendants(
  rootIds: Iterable<string>,
  parentToChildren: Map<string, Set<string>>,
): Set<string> {
  const result = new Set<string>();
  const queue: string[] = [];

  for (const rawId of rootIds) {
    const trimmed = rawId.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (!result.has(lower)) {
      result.add(lower);
      queue.push(lower);
    }
  }

  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    const children = parentToChildren.get(current);
    if (!children) continue;
    for (const child of children) {
      const childLower = child.trim().toLowerCase();
      if (childLower && !result.has(childLower)) {
        result.add(childLower);
        queue.push(childLower);
      }
    }
  }

  return result;
}

export interface OrphanThreadDataSummary {
  orphanThreadCount: number;
  estimatedReclaimableBytes: number;
  affectedDbs: Array<{
    label: string;
    orphanThreadCount: number;
    dbSizeBytes: number;
  }>;
  blockedReason?: string;
}

export interface OrphanThreadDataCleanupResult {
  deletedRows: number;
  totalFreedBytes: number;
  details: string[];
  errors: string[];
}

interface CodexActiveIndexItem {
  id: string;
  thread_name?: string;
  updated_at?: string;
}

interface CodexDbThreadRow {
  id: string;
  title?: string;
  archived?: number;
  archived_at?: number;
  updated_at?: number;
  updated_at_ms?: number;
  rollout_path?: string;
  thread_source?: string;
  source?: string;
  agent_path?: string;
  cwd?: string;
}

interface ParsedCodexSource {
  isGuardian: boolean;
  isExec: boolean;
  parentId?: string;
}

interface CodexDbEdgeRow {
  parent_thread_id?: string;
  child_thread_id?: string;
}

interface CodexRolloutMeta {
  id?: string;
  cwd?: string;
  timestamp?: string;
  isGuardian: boolean;
  isExec: boolean;
  parentId?: string;
  firstUserPrompt?: string;
}

interface DbTableSpec {
  table: string;
  /** 定向删除指定 thread id 时匹配的列（OR 连接） */
  deleteColumns: string[];
  /** 孤儿检测/清理时匹配的列；为空数组表示不参与孤儿清理（例如 threads 主表） */
  orphanColumns: string[];
}

interface CodexDbSchemaSpec {
  prefix: string;
  vacuumOnOrphanClean: boolean;
  tables: DbTableSpec[];
}

/**
 * 单一事实源：集中声明 Codex 全部 SQLite 库与表列清单，
 * 同时驱动定向删除与孤儿数据检测/清理。
 *
 * 注：state.thread_spawn_edges 的孤儿清理仅按 child_thread_id 判定，
 * 以免误删“父已删但子仍存活”的边（那条边用于识别存活的断链孤儿子会话）；
 * 定向删除具体会话时则按 parent_thread_id 或 child_thread_id 双向清理。
 */
const CODEX_DB_SPECS: readonly CodexDbSchemaSpec[] = [
  {
    prefix: "thread_history",
    vacuumOnOrphanClean: true,
    tables: [
      { table: "thread_items", deleteColumns: ["thread_id"], orphanColumns: ["thread_id"] },
      { table: "thread_realtime_items", deleteColumns: ["thread_id"], orphanColumns: ["thread_id"] },
      { table: "thread_turns", deleteColumns: ["thread_id"], orphanColumns: ["thread_id"] },
      {
        table: "thread_history_projection_state",
        deleteColumns: ["thread_id"],
        orphanColumns: ["thread_id"],
      },
    ],
  },
  {
    prefix: "logs",
    vacuumOnOrphanClean: true,
    tables: [
      { table: "logs", deleteColumns: ["thread_id"], orphanColumns: ["thread_id"] },
    ],
  },
  {
    prefix: "queue",
    vacuumOnOrphanClean: true,
    tables: [
      { table: "queued_items", deleteColumns: ["thread_id"], orphanColumns: ["thread_id"] },
      {
        table: "queued_thread_revisions",
        deleteColumns: ["thread_id"],
        orphanColumns: ["thread_id"],
      },
    ],
  },
  {
    prefix: "memories",
    vacuumOnOrphanClean: false,
    tables: [
      { table: "stage1_outputs", deleteColumns: ["thread_id"], orphanColumns: ["thread_id"] },
    ],
  },
  {
    prefix: "memories_v2",
    vacuumOnOrphanClean: false,
    tables: [
      { table: "stage1_outputs", deleteColumns: ["thread_id"], orphanColumns: ["thread_id"] },
    ],
  },
  {
    prefix: "goals",
    vacuumOnOrphanClean: false,
    tables: [
      { table: "thread_goals", deleteColumns: ["thread_id"], orphanColumns: ["thread_id"] },
      {
        table: "thread_goal_continuation_deferrals",
        deleteColumns: ["thread_id"],
        orphanColumns: ["thread_id"],
      },
    ],
  },
  {
    prefix: "state",
    vacuumOnOrphanClean: false,
    tables: [
      {
        table: "thread_dynamic_tools",
        deleteColumns: ["thread_id"],
        orphanColumns: ["thread_id"],
      },
      {
        table: "thread_spawn_edges",
        deleteColumns: ["parent_thread_id", "child_thread_id"],
        orphanColumns: ["child_thread_id"],
      },
      {
        table: "session_model_ids",
        deleteColumns: ["session_id"],
        orphanColumns: ["session_id"],
      },
      {
        table: "thread_read_receipts",
        deleteColumns: ["thread_id"],
        orphanColumns: ["thread_id"],
      },
      {
        table: "thread_attachments",
        deleteColumns: ["thread_id"],
        orphanColumns: ["thread_id"],
      },
      {
        table: "threads",
        deleteColumns: ["id"],
        orphanColumns: [],
      },
    ],
  },
];

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEAD_SCAN_MAX_LINES = 10;
const HEAD_SCAN_MAX_BYTES = 256 * 1024;
const HEAD_SCAN_CHUNK_BYTES = 16 * 1024;
const VERIFY_HISTORY_TABLES = [
  "thread_turns",
  "thread_items",
  "thread_realtime_items",
  "thread_history_projection_state",
] as const;
const SQL_IN_CHUNK_SIZE = 200;
const LOCK_PROBE_BATCH_SIZE = 200;
const LOCK_PROBE_TIMEOUT_MS = 5000;

const POSIX_PYTHON_LOCK_PROBE = [
  "import errno, fcntl, os, sys",
  "for i, p in enumerate(sys.argv[1:]):",
  "    fd = None",
  "    try:",
  "        fd = os.open(p, os.O_RDONLY)",
  "        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)",
  "        fcntl.flock(fd, fcntl.LOCK_UN)",
  "    except OSError as e:",
  "        if e.errno in (errno.EWOULDBLOCK, errno.EAGAIN):",
  "            print(i)",
  "    finally:",
  "        if fd is not None:",
  "            try:",
  "                os.close(fd)",
  "            except OSError:",
  "                pass",
].join("\n");

const POSIX_FLOCK_PROBE = [
  "command -v flock >/dev/null 2>&1 || exit 127",
  "idx=0",
  'for p in "$@"; do',
  '  if [ -f "$p" ]; then',
  "    (",
  '      exec 9< "$p" 2>/dev/null || exit 0',
  "      flock -n 9 2>/dev/null || exit 42",
  "    )",
  '    if [ "$?" -eq 42 ]; then',
  '      printf \'%s\\n\' "$idx"',
  "    fi",
  "  fi",
  "  idx=$((idx + 1))",
  "done",
].join("\n");

function isExistingRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function probeWindowsLockFile(lockPath: string): boolean {
  let fd: number | null = null;
  try {
    try {
      fd = fs.openSync(lockPath, "r+");
    } catch (err: any) {
      if (err?.code === "ENOENT") return false;
      if (err?.code === "EBUSY") return true;
      if (err?.code === "EPERM" || err?.code === "EACCES") {
        // Read-only attribute or restricted write ACL: fall back to read-only open
        // so active LockFileEx byte-range locks are still detected without flagging
        // stale read-only lock files as busy.
        fd = fs.openSync(lockPath, "r");
      } else {
        return false;
      }
    }
    const probeBuf = Buffer.allocUnsafe(1);
    fs.readSync(fd, probeBuf, 0, 1, 0);
    return false;
  } catch (err: any) {
    return err?.code === "EBUSY";
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function parseBusyIndexLines(stdout: string, offset: number, out: Set<number>): void {
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const relIdx = Number(trimmed);
    if (Number.isInteger(relIdx) && relIdx >= 0) {
      out.add(offset + relIdx);
    }
  }
}

function probePosixLockFiles(lockPaths: string[]): Set<number> {
  const busyIndices = new Set<number>();
  if (lockPaths.length === 0) return busyIndices;

  let preferFlockFallback = false;

  for (let offset = 0; offset < lockPaths.length; offset += LOCK_PROBE_BATCH_SIZE) {
    const batch = lockPaths.slice(offset, offset + LOCK_PROBE_BATCH_SIZE);

    if (!preferFlockFallback) {
      const pyRes = spawnSync("python3", ["-c", POSIX_PYTHON_LOCK_PROBE, ...batch], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: LOCK_PROBE_TIMEOUT_MS,
      });
      if (!pyRes.error && pyRes.status === 0) {
        parseBusyIndexLines(pyRes.stdout ?? "", offset, busyIndices);
        continue;
      }
      preferFlockFallback = true;
    }

    const flockRes = spawnSync("sh", ["-c", POSIX_FLOCK_PROBE, "_", ...batch], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: LOCK_PROBE_TIMEOUT_MS,
    });
    if (!flockRes.error && flockRes.status === 0) {
      parseBusyIndexLines(flockRes.stdout ?? "", offset, busyIndices);
      continue;
    }

    // Neither python3 nor flock is available: fail open to not-busy.
    break;
  }

  return busyIndices;
}

function parseCodexSource(raw: unknown): ParsedCodexSource {
  let value: unknown = raw;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return { isGuardian: false, isExec: false };
    }
    if (trimmed.startsWith("{") || trimmed.startsWith('"')) {
      try {
        value = JSON.parse(trimmed);
      } catch {
        // fall through and inspect as plain string
      }
    }
    if (typeof value === "string") {
      const normalized = value.trim();
      return {
        isGuardian:
          normalized === "guardian" || normalized === "guardian_review",
        isExec: normalized === "exec" || normalized === "cli_exec",
      };
    }
  }

  if (!value || typeof value !== "object") {
    return { isGuardian: false, isExec: false };
  }

  const obj = value as Record<string, unknown>;
  const subagent =
    obj.subagent && typeof obj.subagent === "object"
      ? (obj.subagent as Record<string, unknown>)
      : null;

  const isGuardian =
    subagent?.other === "guardian" ||
    subagent?.other === "guardian_review" ||
    obj.subagent === "guardian";

  const threadSpawn =
    subagent?.thread_spawn && typeof subagent.thread_spawn === "object"
      ? (subagent.thread_spawn as Record<string, unknown>)
      : null;

  const rawParentId =
    typeof threadSpawn?.parent_thread_id === "string"
      ? threadSpawn.parent_thread_id.trim()
      : "";

  return {
    isGuardian,
    isExec: false,
    ...(rawParentId ? { parentId: rawParentId } : {}),
  };
}

function isRolloutFile(filePath: string): boolean {
  return filePath.endsWith(".jsonl") || filePath.endsWith(".jsonl.zst");
}

function extractSessionIdFromFile(filePath: string): string {
  const match = filePath.match(/([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl(?:\.zst)?$/i);
  if (match?.[1]) return match[1];
  const base = path.basename(filePath);
  if (base.endsWith(".jsonl.zst")) return base.slice(0, -10);
  if (base.endsWith(".jsonl")) return base.slice(0, -6);
  return base;
}

function expandRolloutSiblings(filePaths: string[]): string[] {
  const expanded = new Set<string>();
  for (const p of filePaths) {
    if (!p) continue;
    expanded.add(p);
    if (p.endsWith(".jsonl.zst")) {
      expanded.add(p.slice(0, -4));
    } else if (p.endsWith(".jsonl")) {
      expanded.add(`${p}.zst`);
    }
  }
  return Array.from(expanded);
}

function getExistingTables(db: SqliteDb): Set<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function getSqliteTotalSize(dbPath: string): number {
  let total = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    const p = `${dbPath}${suffix}`;
    if (pathExists(p)) {
      try {
        total += fs.statSync(p).size;
      } catch {
        // ignore stat race
      }
    }
  }
  return total;
}

function parseHeadLinesMeta(lines: string[]): CodexRolloutMeta {
  let id: string | undefined;
  let cwd: string | undefined;
  let timestamp: string | undefined;
  let isGuardian = false;
  let isExec = false;
  let parentId: string | undefined;
  let firstUserPrompt: string | undefined;

  const limit = Math.min(lines.length, HEAD_SCAN_MAX_LINES);
  for (let i = 0; i < limit; i++) {
    const line = lines[i].trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line);
      const p = parsed?.payload;
      if (!p || typeof p !== "object") continue;

      if (typeof p.id === "string" && !id) id = p.id;
      if (typeof p.cwd === "string" && !cwd) cwd = p.cwd;
      if (typeof p.timestamp === "string" && !timestamp) timestamp = p.timestamp;

      const parsedSource = parseCodexSource(p.source);
      if (!parentId) {
        if (typeof p.parent_id === "string" && p.parent_id.trim()) {
          parentId = p.parent_id.trim();
        } else if (parsedSource.parentId) {
          parentId = parsedSource.parentId;
        }
      }

      if (parsedSource.isGuardian) {
        isGuardian = true;
      }
      if (parsedSource.isExec || p.command === "exec") {
        isExec = true;
      }

      if (!firstUserPrompt) {
        if (p.type === "user_input" && typeof p.message === "string") {
          firstUserPrompt = p.message.trim();
        } else if (typeof p.prompt === "string") {
          firstUserPrompt = p.prompt.trim();
        }
      }
    } catch {
      // ignore truncated or malformed JSON line
    }
  }

  return {
    id,
    cwd,
    timestamp,
    isGuardian,
    isExec,
    parentId,
    firstUserPrompt,
  };
}

function readPlainHeadLines(filePath: string): string[] {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const lines: string[] = [];
    let remainder = "";
    let totalRead = 0;
    const buffer = Buffer.allocUnsafe(HEAD_SCAN_CHUNK_BYTES);

    while (
      lines.length < HEAD_SCAN_MAX_LINES &&
      totalRead < HEAD_SCAN_MAX_BYTES
    ) {
      const toRead = Math.min(
        HEAD_SCAN_CHUNK_BYTES,
        HEAD_SCAN_MAX_BYTES - totalRead,
      );
      const bytesRead = fs.readSync(fd, buffer, 0, toRead, totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;

      remainder += buffer.toString("utf8", 0, bytesRead);
      const parts = remainder.split(/\r?\n/);
      remainder = parts.pop() ?? "";
      for (const line of parts) {
        lines.push(line);
        if (lines.length >= HEAD_SCAN_MAX_LINES) break;
      }
    }

    if (lines.length < HEAD_SCAN_MAX_LINES && remainder.trim()) {
      lines.push(remainder);
    }

    return lines;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

async function readZstdHeadLines(filePath: string): Promise<string[]> {
  const createDecompress = (zlib as any).createZstdDecompress;
  if (typeof createDecompress !== "function") {
    return [];
  }

  return new Promise<string[]>((resolve) => {
    const lines: string[] = [];
    let remainder = "";
    let totalDecodedBytes = 0;
    let settled = false;

    const rs = fs.createReadStream(filePath, {
      highWaterMark: HEAD_SCAN_CHUNK_BYTES,
    });
    const decompressor = createDecompress();

    const finish = () => {
      if (settled) return;
      settled = true;
      if (lines.length < HEAD_SCAN_MAX_LINES && remainder.trim()) {
        lines.push(remainder);
      }
      try {
        rs.unpipe(decompressor);
      } catch {
        // ignore
      }
      try {
        rs.destroy();
      } catch {
        // ignore
      }
      try {
        decompressor.destroy();
      } catch {
        // ignore
      }
      resolve(lines);
    };

    decompressor.on("data", (chunk: Buffer) => {
      if (settled) return;
      const remainingBudget = HEAD_SCAN_MAX_BYTES - totalDecodedBytes;
      if (remainingBudget <= 0) {
        finish();
        return;
      }

      const slice =
        chunk.length > remainingBudget
          ? chunk.subarray(0, remainingBudget)
          : chunk;
      totalDecodedBytes += slice.length;

      remainder += slice.toString("utf8");
      const parts = remainder.split(/\r?\n/);
      remainder = parts.pop() ?? "";
      for (const line of parts) {
        lines.push(line);
        if (lines.length >= HEAD_SCAN_MAX_LINES) {
          finish();
          return;
        }
      }

      if (totalDecodedBytes >= HEAD_SCAN_MAX_BYTES) {
        finish();
      }
    });

    decompressor.on("end", finish);
    decompressor.on("close", finish);
    decompressor.on("error", finish);
    rs.on("error", finish);

    rs.pipe(decompressor);
  });
}

async function readCodexSessionMeta(
  filePath: string,
): Promise<CodexRolloutMeta | null> {
  if (!pathExists(filePath)) return null;
  try {
    const lines = filePath.endsWith(".jsonl.zst")
      ? await readZstdHeadLines(filePath)
      : readPlainHeadLines(filePath);
    if (lines.length === 0) return null;
    return parseHeadLinesMeta(lines);
  } catch {
    return null;
  }
}

export class CodexStore {
  readonly rootPath: string;
  readonly sessionsRoot: string;
  readonly archivedRoot: string;
  readonly indexPath: string;
  readonly visualizationsRoot: string;
  readonly writerLocksRoot: string;
  private readonly allowedDeleteRoots: string[];

  constructor(codexRoot: string) {
    this.rootPath = codexRoot;
    this.sessionsRoot = path.join(codexRoot, "sessions");
    this.archivedRoot = path.join(codexRoot, "archived_sessions");
    this.indexPath = path.join(codexRoot, "session_index.jsonl");
    this.visualizationsRoot = path.join(codexRoot, "visualizations");
    this.writerLocksRoot = path.join(codexRoot, "thread-writer-locks");
    this.allowedDeleteRoots = [
      this.sessionsRoot,
      this.archivedRoot,
      this.visualizationsRoot,
    ];
  }

  getLatestDbPath(prefix: string): string | null {
    if (!pathExists(this.rootPath)) return null;
    const pattern = new RegExp(`^${prefix}_(\\d+)\\.sqlite$`, "i");
    try {
      const matched = fs
        .readdirSync(this.rootPath)
        .map((file) => {
          const m = file.match(pattern);
          return m ? { file, version: Number(m[1]) } : null;
        })
        .filter(
          (entry): entry is { file: string; version: number } => entry !== null,
        )
        .sort((a, b) => b.version - a.version);

      if (matched.length > 0) {
        return path.join(this.rootPath, matched[0].file);
      }
    } catch {
      // unreadable root handled by caller
    }
    return null;
  }

  getStateDbPath(): string | null {
    return this.getLatestDbPath("state");
  }

  private async loadDbData(dbPath: string | null): Promise<{
    dbHealthy: boolean;
    dbError?: string;
    threads: Map<string, CodexDbThreadRow>;
    parentToChildren: Map<string, Set<string>>;
    childToParent: Map<string, string>;
  }> {
    const threads = new Map<string, CodexDbThreadRow>();
    const parentToChildren = new Map<string, Set<string>>();
    const childToParent = new Map<string, string>();

    if (!dbPath || !pathExists(dbPath)) {
      return { dbHealthy: true, threads, parentToChildren, childToParent };
    }

    if (!isSqliteSupported()) {
      return {
        dbHealthy: false,
        dbError: t().codex.sqliteReadError,
        threads,
        parentToChildren,
        childToParent,
      };
    }

    let db: SqliteDb;
    try {
      db = await openSqlite(dbPath, { readonly: true });
    } catch (err) {
      return {
        dbHealthy: false,
        dbError: t().codex.stateDbOpenFailed(
          path.basename(dbPath),
          err instanceof Error ? err.message : String(err),
        ),
        threads,
        parentToChildren,
        childToParent,
      };
    }

    try {
      const existingTables = getExistingTables(db);
      if (!existingTables.has("threads")) {
        return {
          dbHealthy: false,
          dbError: t().codex.stateDbMissingThreads(path.basename(dbPath)),
          threads,
          parentToChildren,
          childToParent,
        };
      }

      const colRows = db
        .prepare("PRAGMA table_info(threads)")
        .all() as Array<{ name: string }>;
      const availableCols = new Set(colRows.map((c) => c.name));
      const desiredCols = [
        "id",
        "title",
        "archived",
        "archived_at",
        "updated_at",
        "updated_at_ms",
        "rollout_path",
        "thread_source",
        "source",
        "agent_path",
        "cwd",
      ].filter((col) => availableCols.has(col));

      if (!availableCols.has("id")) {
        return {
          dbHealthy: false,
          dbError: t().codex.stateDbMissingIdCol(path.basename(dbPath)),
          threads,
          parentToChildren,
          childToParent,
        };
      }

      const rows = db
        .prepare(`SELECT ${desiredCols.join(", ")} FROM threads`)
        .all() as CodexDbThreadRow[];
      for (const row of rows) {
        if (row.id) {
          threads.set(row.id.toLowerCase(), row);
        }
      }

      if (existingTables.has("thread_spawn_edges")) {
        const edgeRows = db
          .prepare(
            "SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges",
          )
          .all() as CodexDbEdgeRow[];
        for (const edge of edgeRows) {
          const p = edge.parent_thread_id?.trim();
          const c = edge.child_thread_id?.trim();
          if (p && c) {
            const pLower = p.toLowerCase();
            const cLower = c.toLowerCase();
            const set = parentToChildren.get(pLower) ?? new Set<string>();
            set.add(cLower);
            parentToChildren.set(pLower, set);
            childToParent.set(cLower, p);
          }
        }
      }

      for (const [lowerId, row] of threads.entries()) {
        if (childToParent.has(lowerId) || !row.source) continue;
        const parsedParent = parseCodexSource(row.source).parentId;
        if (parsedParent) {
          const pLower = parsedParent.toLowerCase();
          const set = parentToChildren.get(pLower) ?? new Set<string>();
          set.add(lowerId);
          parentToChildren.set(pLower, set);
          childToParent.set(lowerId, parsedParent);
        }
      }

      return { dbHealthy: true, threads, parentToChildren, childToParent };
    } catch (err) {
      return {
        dbHealthy: false,
        dbError: t().codex.stateDbReadFailed(
          path.basename(dbPath),
          err instanceof Error ? err.message : String(err),
        ),
        threads: new Map(),
        parentToChildren: new Map(),
        childToParent: new Map(),
      };
    } finally {
      db.close();
    }
  }

  private scanVisualizations(
    liveIdsLower: Set<string>,
    allowOrphanDetection: boolean,
  ): {
    liveVisMap: Map<string, string[]>;
    orphanVisualizations: ResidualVisualizationItem[];
  } {
    const liveVisMap = new Map<string, string[]>();
    const orphanVisualizations: ResidualVisualizationItem[] = [];

    if (!pathExists(this.visualizationsRoot)) {
      return { liveVisMap, orphanVisualizations };
    }

    const traverse = (dir: string, depth = 0) => {
      if (depth > 6) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const fullPath = path.join(dir, entry.name);

        if (UUID_REGEX.test(entry.name)) {
          const lowerId = entry.name.toLowerCase();
          if (liveIdsLower.has(lowerId)) {
            const list = liveVisMap.get(lowerId) ?? [];
            list.push(fullPath);
            liveVisMap.set(lowerId, list);
          } else if (allowOrphanDetection) {
            let updatedAt: Date | null = null;
            try {
              updatedAt = parseSafeDate(fs.statSync(fullPath).mtime);
            } catch {
              // ignore stat error
            }
            orphanVisualizations.push({
              id: entry.name,
              path: fullPath,
              sizeBytes: getPathSize(fullPath),
              updatedAt,
            });
          }
        } else {
          traverse(fullPath, depth + 1);
        }
      }
    };

    traverse(this.visualizationsRoot);
    return { liveVisMap, orphanVisualizations };
  }

  async scan(): Promise<CodexScanSnapshot> {
    const dbPath = this.getStateDbPath();
    const {
      dbHealthy,
      dbError,
      threads: dbThreads,
      parentToChildren,
      childToParent,
    } = await this.loadDbData(dbPath);

    const activeIndex = new Map<string, CodexActiveIndexItem>();
    for (const row of readJsonLines<CodexActiveIndexItem>(this.indexPath)) {
      if (row?.id) activeIndex.set(row.id.toLowerCase(), row);
    }

    const activeFiles = listFilesRecursive(this.sessionsRoot, isRolloutFile);
    const archivedFiles = listFilesRecursive(this.archivedRoot, isRolloutFile);

    const fileMap = new Map<
      string,
      {
        id: string;
        filePath: string;
        paths: string[];
        isArchived: boolean;
        sizeBytes: number;
        mtime: Date;
      }
    >();

    const registerRolloutFile = (filePath: string, isArchived: boolean) => {
      const id = extractSessionIdFromFile(filePath);
      const lowerId = id.toLowerCase();
      let stat: fs.Stats;
      try {
        stat = fs.statSync(filePath);
      } catch {
        return;
      }

      const existing = fileMap.get(lowerId);
      if (!existing) {
        fileMap.set(lowerId, {
          id,
          filePath,
          paths: [filePath],
          isArchived,
          sizeBytes: stat.size,
          mtime: stat.mtime,
        });
        return;
      }

      if (!existing.paths.includes(filePath)) {
        existing.paths.push(filePath);
        existing.sizeBytes += stat.size;
      }
      // 优先使用非归档、未压缩的 .jsonl 作为主读取文件
      if (
        (!isArchived && existing.isArchived) ||
        (isArchived === existing.isArchived &&
          filePath.endsWith(".jsonl") &&
          existing.filePath.endsWith(".jsonl.zst"))
      ) {
        existing.filePath = filePath;
        existing.isArchived = isArchived;
      }
      if (stat.mtime.getTime() > existing.mtime.getTime()) {
        existing.mtime = stat.mtime;
      }
    };

    for (const filePath of activeFiles) {
      registerRolloutFile(filePath, false);
    }
    for (const filePath of archivedFiles) {
      registerRolloutFile(filePath, true);
    }

    const allIdsByLower = new Map<string, string>();
    for (const [lowerId, row] of dbThreads.entries()) {
      allIdsByLower.set(lowerId, row.id);
    }
    for (const [lowerId, info] of fileMap.entries()) {
      if (!allIdsByLower.has(lowerId)) {
        allIdsByLower.set(lowerId, info.id);
      }
    }

    const liveIdsLower = new Set<string>(allIdsByLower.keys());
    const liveIds = new Set<string>(allIdsByLower.values());
    const allowOrphanDetection = dbHealthy && liveIdsLower.size > 0;

    const { liveVisMap, orphanVisualizations } = this.scanVisualizations(
      liveIdsLower,
      allowOrphanDetection,
    );

    // Pass 1: 流式读取缺失字段（含 thread_source 与 parentId）的文件头部，并同步合并父子边
    const fileMetaByLower = new Map<string, CodexRolloutMeta | null>();
    for (const [lowerId, id] of allIdsByLower.entries()) {
      const dbRow = dbThreads.get(lowerId);
      const fileInfo = fileMap.get(lowerId);
      if (!fileInfo) continue;

      const dbTitle = dbRow?.title?.trim() ?? "";
      const shortId = id.slice(0, 8);
      const hasRealDbTitle =
        Boolean(dbTitle) &&
        dbTitle !== `会话 ${shortId}` &&
        dbTitle !== `Session ${shortId}` &&
        dbTitle.toLowerCase() !== lowerId;
      const hasDbSource = Boolean(dbRow?.thread_source || dbRow?.source);
      const needsFileMeta =
        !dbRow?.cwd ||
        !hasRealDbTitle ||
        !hasDbSource ||
        !childToParent.has(lowerId);

      if (!needsFileMeta) continue;

      const meta = await readCodexSessionMeta(fileInfo.filePath);
      fileMetaByLower.set(lowerId, meta);

      if (meta?.parentId && !childToParent.has(lowerId)) {
        const parentTrimmed = meta.parentId.trim();
        if (parentTrimmed) {
          const parentLower = parentTrimmed.toLowerCase();
          childToParent.set(lowerId, parentTrimmed);
          const children = parentToChildren.get(parentLower) ?? new Set<string>();
          children.add(lowerId);
          parentToChildren.set(parentLower, children);
        }
      }
    }

    // Pass 2: 基于完整父子图构建强类型 CodexThreadRecord
    const records: CodexThreadRecord[] = [];
    for (const [lowerId, id] of allIdsByLower.entries()) {
      const dbRow = dbThreads.get(lowerId);
      const fileInfo = fileMap.get(lowerId);
      const indexItem = activeIndex.get(lowerId);
      const fileMeta = fileMetaByLower.get(lowerId) ?? null;

      const isMissingFile = !fileInfo;
      const fallbackPath = dbRow?.rollout_path || "";
      const effectiveCwd = dbRow?.cwd || fileMeta?.cwd || "";
      if (!effectiveCwd && !fileInfo && !fallbackPath) continue;

      const isVirtualProject = !effectiveCwd;
      const projectRootPath = effectiveCwd ? cleanDisplayPath(effectiveCwd) : "";
      const projectId = isVirtualProject
        ? "__GLOBAL__"
        : normalizePath(projectRootPath);

      const parentIdRaw = childToParent.get(lowerId);
      let parent: CodexThreadParentRef | undefined;
      if (parentIdRaw) {
        const parentLower = parentIdRaw.toLowerCase();
        const isParentMissing = !allIdsByLower.has(parentLower);
        const parentTitle =
          dbThreads.get(parentLower)?.title?.trim() ||
          activeIndex.get(parentLower)?.thread_name?.trim() ||
          parentIdRaw.slice(0, 8);

        parent = {
          id: allIdsByLower.get(parentLower) ?? parentIdRaw,
          title: isParentMissing
            ? t().common.deletedParent(parentIdRaw.slice(0, 8))
            : parentTitle,
          isOrphan: isParentMissing,
        };
      }

      const children = parentToChildren.get(lowerId);
      let hasLiveChildren = false;
      if (children && children.size > 0) {
        for (const childLower of children) {
          if (allIdsByLower.has(childLower)) {
            hasLiveChildren = true;
            break;
          }
        }
      }

      const isArchived = Boolean(fileInfo?.isArchived || dbRow?.archived === 1);
      const dbSource = parseCodexSource(dbRow?.source);
      const isGuardian =
        dbRow?.thread_source === "guardian_review" ||
        dbSource.isGuardian ||
        Boolean(fileMeta?.isGuardian);
      const isExec =
        dbRow?.thread_source === "cli_exec" ||
        dbSource.isExec ||
        Boolean(fileMeta?.isExec);

      let rawTitle =
        dbRow?.title?.trim() || indexItem?.thread_name?.trim() || "";
      const shortId = id.slice(0, 8);
      const isPlaceholderTitle =
        !rawTitle ||
        rawTitle === `会话 ${shortId}` ||
        rawTitle === `Session ${shortId}` ||
        rawTitle.toLowerCase() === lowerId;

      if (isPlaceholderTitle) {
        if (isGuardian) {
          rawTitle = `Guardian Review (${shortId})`;
        } else if (isExec) {
          rawTitle = fileMeta?.firstUserPrompt
            ? `CLI Exec: ${fileMeta.firstUserPrompt}`
            : `CLI Exec (${shortId})`;
        } else if (fileMeta?.firstUserPrompt) {
          rawTitle = fileMeta.firstUserPrompt;
        } else if (isMissingFile) {
          rawTitle = t().codex.missingFileTitle(shortId);
        } else {
          rawTitle = t().common.sessionFallback(shortId);
        }
      }

      const updatedAt =
        (dbRow?.updated_at_ms != null ? parseSafeDate(dbRow.updated_at_ms) : null) ??
        (dbRow?.updated_at != null ? parseSafeDate(dbRow.updated_at * 1000) : null) ??
        parseSafeDate(indexItem?.updated_at) ??
        parseSafeDate(fileInfo?.mtime) ??
        parseSafeDate(fileMeta?.timestamp);

      const visualizationPaths = liveVisMap.get(lowerId) ?? [];
      let visSizeBytes = 0;
      for (const vp of visualizationPaths) {
        visSizeBytes += getPathSize(vp);
      }
      const rolloutPaths = fileInfo ? [...fileInfo.paths] : [];

      records.push({
        id,
        projectId,
        projectRootPath,
        isVirtualProject,
        title: rawTitle,
        preview: fileMeta?.firstUserPrompt || rawTitle,
        updatedAt,
        sizeBytes: (fileInfo?.sizeBytes ?? 0) + visSizeBytes,
        rolloutPaths,
        visualizationPaths,
        isArchived,
        isMissingFile,
        isGuardian,
        isExec,
        hasLiveChildren,
        parent,
      });
    }

    return {
      dbPath,
      dbHealthy,
      dbError,
      records,
      liveIds,
      liveIdsLower,
      parentToChildren,
      orphanVisualizations,
    };
  }

  findBusyThreadIds(threadIds: Iterable<string>): Set<string> {
    const busy = new Set<string>();
    if (!pathExists(this.writerLocksRoot)) {
      return busy;
    }

    const candidates: Array<{ id: string; lockPath: string }> = [];
    const seenIds = new Set<string>();

    for (const rawId of threadIds) {
      const id = rawId.trim();
      if (
        !id ||
        seenIds.has(id) ||
        id.includes("/") ||
        id.includes("\\") ||
        id.includes("..")
      ) {
        continue;
      }
      seenIds.add(id);

      const directPath = path.join(this.writerLocksRoot, `${id}.lock`);
      if (isExistingRegularFile(directPath)) {
        candidates.push({ id, lockPath: directPath });
        continue;
      }

      const lowerId = id.toLowerCase();
      if (lowerId !== id) {
        const lowerPath = path.join(this.writerLocksRoot, `${lowerId}.lock`);
        if (isExistingRegularFile(lowerPath)) {
          candidates.push({ id, lockPath: lowerPath });
        }
      }
    }

    if (candidates.length === 0) {
      return busy;
    }

    if (process.platform === "win32") {
      for (const candidate of candidates) {
        if (probeWindowsLockFile(candidate.lockPath)) {
          busy.add(candidate.id);
        }
      }
      return busy;
    }

    const busyIndices = probePosixLockFiles(
      candidates.map((c) => c.lockPath),
    );
    for (const idx of busyIndices) {
      const candidate = candidates[idx];
      if (candidate) {
        busy.add(candidate.id);
      }
    }
    return busy;
  }

  isThreadWriterBusy(threadId: string): boolean {
    return this.findBusyThreadIds([threadId]).size > 0;
  }

  async verifyDeletionResiduals(
    deletedIds: Iterable<string>,
    trackedPaths?: Map<string, string[]>,
  ): Promise<DeletionResidual[]> {
    const deletedByLower = new Map<string, string>();
    for (const rawId of deletedIds) {
      const trimmed = rawId.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (!deletedByLower.has(lower)) {
        deletedByLower.set(lower, trimmed);
      }
    }
    if (deletedByLower.size === 0) {
      return [];
    }

    const lowerIds = Array.from(deletedByLower.keys());
    const residuals: DeletionResidual[] = [];
    const seenResiduals = new Set<string>();
    const addResidual = (lowerId: string, store: string) => {
      const canonicalId = deletedByLower.get(lowerId) ?? lowerId;
      const key = `${lowerId}\0${store}`;
      if (seenResiduals.has(key)) return;
      seenResiduals.add(key);
      residuals.push({ id: canonicalId, store });
    };

    const queryMatchingLowerIds = (
      db: SqliteDb,
      table: string,
      column: string,
    ): string[] => {
      const matched: string[] = [];
      for (let i = 0; i < lowerIds.length; i += SQL_IN_CHUNK_SIZE) {
        const chunk = lowerIds.slice(i, i + SQL_IN_CHUNK_SIZE);
        const placeholders = chunk.map(() => "?").join(", ");
        const rows = db
          .prepare(
            `SELECT DISTINCT LOWER(${column}) AS tid FROM ${table} WHERE ${column} IS NOT NULL AND LOWER(${column}) IN (${placeholders})`,
          )
          .all(...chunk) as Array<{ tid: string }>;
        for (const row of rows) {
          if (row.tid) matched.push(row.tid);
        }
      }
      return matched;
    };

    // 1. state_*.sqlite (readonly): check threads table
    if (isSqliteSupported()) {
      const stateDbPath = this.getStateDbPath();
      if (stateDbPath && pathExists(stateDbPath)) {
        let db: SqliteDb | null = null;
        try {
          db = await openSqlite(stateDbPath, { readonly: true });
          const existingTables = getExistingTables(db);
          if (existingTables.has("threads")) {
            const colRows = db
              .prepare("PRAGMA table_info(threads)")
              .all() as Array<{ name: string }>;
            if (colRows.some((c) => c.name === "id")) {
              const storeLabel = `${path.basename(stateDbPath)}:threads`;
              for (const tid of queryMatchingLowerIds(db, "threads", "id")) {
                addResidual(tid, storeLabel);
              }
            }
          }
        } catch {
          // readonly verification skips unreadable DB without mutating
        } finally {
          db?.close();
        }
      }
    }

    // 2. Physical rollout files (expanded with .jsonl / .jsonl.zst siblings)
    if (trackedPaths !== undefined) {
      const trackedByLower = new Map<string, string[]>();
      for (const [rawId, paths] of trackedPaths.entries()) {
        const lower = rawId.trim().toLowerCase();
        if (!lower || !paths || paths.length === 0) continue;
        const list = trackedByLower.get(lower) ?? [];
        list.push(...paths);
        trackedByLower.set(lower, list);
      }
      for (const lowerId of lowerIds) {
        const rawPaths = trackedByLower.get(lowerId);
        if (!rawPaths || rawPaths.length === 0) continue;
        for (const filePath of expandRolloutSiblings(rawPaths)) {
          if (pathExists(filePath)) {
            addResidual(lowerId, `rollout:${path.basename(filePath)}`);
          }
        }
      }
    } else {
      const diskFiles = [
        ...listFilesRecursive(this.sessionsRoot, isRolloutFile),
        ...listFilesRecursive(this.archivedRoot, isRolloutFile),
      ];
      for (const filePath of diskFiles) {
        const lowerId = extractSessionIdFromFile(filePath).toLowerCase();
        if (deletedByLower.has(lowerId)) {
          addResidual(lowerId, `rollout:${path.basename(filePath)}`);
        }
      }
    }

    // 3. session_index.jsonl
    if (pathExists(this.indexPath)) {
      for (const row of readJsonLines<CodexActiveIndexItem>(this.indexPath)) {
        const rowIdLower =
          typeof row?.id === "string" ? row.id.trim().toLowerCase() : "";
        if (rowIdLower && deletedByLower.has(rowIdLower)) {
          addResidual(rowIdLower, "session_index.jsonl");
        }
      }
    }

    // 4. thread_history_*.sqlite (readonly)
    if (isSqliteSupported()) {
      const historyDbPath = this.getLatestDbPath("thread_history");
      if (historyDbPath && pathExists(historyDbPath)) {
        let db: SqliteDb | null = null;
        try {
          db = await openSqlite(historyDbPath, { readonly: true });
          const existingTables = getExistingTables(db);
          const dbBase = path.basename(historyDbPath);
          for (const table of VERIFY_HISTORY_TABLES) {
            if (!existingTables.has(table)) continue;
            const storeLabel = `${dbBase}:${table}`;
            for (const tid of queryMatchingLowerIds(db, table, "thread_id")) {
              addResidual(tid, storeLabel);
            }
          }
        } catch {
          // readonly verification skips unreadable DB without mutating
        } finally {
          db?.close();
        }
      }
    }

    return residuals;
  }

  deleteRolloutFiles(rolloutPaths: string[]): number {
    if (rolloutPaths.length === 0) return 0;
    return deletePaths(
      expandRolloutSiblings(rolloutPaths),
      this.allowedDeleteRoots,
    );
  }

  deleteVisualizationDirs(visPaths: string[]): number {
    if (visPaths.length === 0) return 0;
    return deletePaths(visPaths, this.allowedDeleteRoots);
  }

  deleteRecordFiles(record: CodexThreadRecord): number {
    return (
      this.deleteRolloutFiles(record.rolloutPaths) +
      this.deleteVisualizationDirs(record.visualizationPaths)
    );
  }

  rewriteIndex(deletedIds: Iterable<string>): void {
    if (!pathExists(this.indexPath)) return;
    const deletedLower = new Set(
      Array.from(deletedIds, (id) => id.toLowerCase()),
    );
    if (deletedLower.size === 0) return;

    const rows = readJsonLines<Record<string, unknown>>(this.indexPath).filter(
      (row) => !deletedLower.has(String(row.id ?? "").toLowerCase()),
    );
    writeJsonLines(this.indexPath, rows);
  }

  async syncStorageAfterDeletion(deletedIds: Iterable<string>): Promise<{
    errors: string[];
  }> {
    const ids = Array.from(deletedIds);
    if (ids.length === 0) return { errors: [] };

    const errors: string[] = [];

    if (isSqliteSupported()) {
      for (const dbSpec of CODEX_DB_SPECS) {
        const dbPath = this.getLatestDbPath(dbSpec.prefix);
        if (!dbPath || !pathExists(dbPath)) continue;

        let db: SqliteDb;
        try {
          db = await openSqlite(dbPath, { readonly: false });
        } catch (err) {
          errors.push(
            t().codex.dbOpenFailed(
              path.basename(dbPath),
              err instanceof Error ? err.message : String(err),
            ),
          );
          continue;
        }

        try {
          const existing = getExistingTables(db);
          const activeTables = dbSpec.tables.filter(
            (t) => t.deleteColumns.length > 0 && existing.has(t.table),
          );
          if (activeTables.length === 0) continue;

          try {
            db.exec("PRAGMA foreign_keys = ON;");
          } catch {
            // ignore pragma not supported
          }
          db.exec("BEGIN IMMEDIATE;");

          const compiled = activeTables.map((t) => {
            const whereClause = t.deleteColumns
              .map((col) => `LOWER(${col}) = LOWER(?)`)
              .join(" OR ");
            return {
              paramCount: t.deleteColumns.length,
              stmt: db.prepare(`DELETE FROM ${t.table} WHERE ${whereClause}`),
            };
          });

          for (const id of ids) {
            for (const { stmt, paramCount } of compiled) {
              stmt.run(...Array(paramCount).fill(id));
            }
          }

          db.exec("COMMIT;");
        } catch (err) {
          try {
            db.exec("ROLLBACK;");
          } catch {
            // ignore
          }
          errors.push(
            t().codex.dbCleanFailed(
              path.basename(dbPath),
              err instanceof Error ? err.message : String(err),
            ),
          );
        } finally {
          db.close();
        }
      }
    }

    this.rewriteIndex(ids);
    return { errors };
  }

  async inspectOrphanThreadData(
    snapshot: Pick<CodexScanSnapshot, "dbHealthy" | "dbError" | "liveIdsLower">,
  ): Promise<OrphanThreadDataSummary> {
    if (!snapshot.dbHealthy) {
      return {
        orphanThreadCount: 0,
        estimatedReclaimableBytes: 0,
        affectedDbs: [],
        blockedReason: snapshot.dbError ?? t().codex.orphanInspectBlockedDb,
      };
    }

    if (snapshot.liveIdsLower.size === 0) {
      return {
        orphanThreadCount: 0,
        estimatedReclaimableBytes: 0,
        affectedDbs: [],
        blockedReason: t().codex.orphanInspectBlockedNoLive,
      };
    }

    if (!isSqliteSupported()) {
      return {
        orphanThreadCount: 0,
        estimatedReclaimableBytes: 0,
        affectedDbs: [],
        blockedReason: t().codex.orphanInspectBlockedSqlite,
      };
    }

    const allOrphanIds = new Set<string>();
    const affectedDbs: OrphanThreadDataSummary["affectedDbs"] = [];
    let estimatedReclaimableBytes = 0;

    for (const dbSpec of CODEX_DB_SPECS) {
      const dbPath = this.getLatestDbPath(dbSpec.prefix);
      if (!dbPath || !pathExists(dbPath)) continue;

      const orphanTables = dbSpec.tables.filter(
        (t) => t.orphanColumns.length > 0,
      );
      if (orphanTables.length === 0) continue;

      let db: SqliteDb;
      try {
        db = await openSqlite(dbPath, { readonly: true });
      } catch {
        continue;
      }

      try {
        const existing = getExistingTables(db);
        const dbOrphans = new Set<string>();
        const dbDistinct = new Set<string>();

        for (const tableSpec of orphanTables) {
          if (!existing.has(tableSpec.table)) continue;
          for (const col of tableSpec.orphanColumns) {
            const rows = db
              .prepare(
                `SELECT DISTINCT LOWER(${col}) AS tid FROM ${tableSpec.table} WHERE ${col} IS NOT NULL AND ${col} != ''`,
              )
              .all() as Array<{ tid: string }>;
            for (const row of rows) {
              if (!row.tid) continue;
              dbDistinct.add(row.tid);
              if (!snapshot.liveIdsLower.has(row.tid)) {
                dbOrphans.add(row.tid);
                allOrphanIds.add(row.tid);
              }
            }
          }
        }

        if (dbOrphans.size > 0) {
          const dbSizeBytes = getSqliteTotalSize(dbPath);
          affectedDbs.push({
            label: path.basename(dbPath),
            orphanThreadCount: dbOrphans.size,
            dbSizeBytes,
          });
          if (dbSpec.vacuumOnOrphanClean && dbDistinct.size > 0) {
            estimatedReclaimableBytes += Math.round(
              (dbSizeBytes * dbOrphans.size) / dbDistinct.size,
            );
          }
        }
      } finally {
        db.close();
      }
    }

    return {
      orphanThreadCount: allOrphanIds.size,
      estimatedReclaimableBytes,
      affectedDbs,
    };
  }

  async cleanOrphanThreadData(
    snapshot: Pick<CodexScanSnapshot, "dbHealthy" | "dbError" | "liveIdsLower">,
  ): Promise<OrphanThreadDataCleanupResult> {
    if (!snapshot.dbHealthy) {
      const reason = snapshot.dbError ?? t().codex.orphanCleanBlockedDb;
      return {
        deletedRows: 0,
        totalFreedBytes: 0,
        details: [reason],
        errors: [reason],
      };
    }

    if (snapshot.liveIdsLower.size === 0) {
      const reason = t().codex.orphanCleanBlockedNoLive;
      return {
        deletedRows: 0,
        totalFreedBytes: 0,
        details: [reason],
        errors: [reason],
      };
    }

    if (!isSqliteSupported()) {
      const reason = t().codex.orphanCleanBlockedSqlite;
      return {
        deletedRows: 0,
        totalFreedBytes: 0,
        details: [reason],
        errors: [reason],
      };
    }

    let deletedRows = 0;
    let totalFreedBytes = 0;
    const details: string[] = [];
    const errors: string[] = [];

    for (const dbSpec of CODEX_DB_SPECS) {
      const dbPath = this.getLatestDbPath(dbSpec.prefix);
      if (!dbPath || !pathExists(dbPath)) continue;

      const orphanTables = dbSpec.tables.filter(
        (t) => t.orphanColumns.length > 0,
      );
      if (orphanTables.length === 0) continue;

      const label = path.basename(dbPath);
      const beforeSize = getSqliteTotalSize(dbPath);

      let db: SqliteDb;
      try {
        db = await openSqlite(dbPath, { readonly: false });
      } catch (err) {
        const msg = t().codex.dbOpenFailed(
          label,
          err instanceof Error ? err.message : String(err),
        );
        errors.push(msg);
        details.push(msg);
        continue;
      }

      let dbDeleted = 0;

      try {
        const existing = getExistingTables(db);
        const activeTables = orphanTables.filter((t) => existing.has(t.table));
        if (activeTables.length === 0) {
          continue;
        }

        db.exec("BEGIN IMMEDIATE;");
        db.exec(
          "CREATE TEMP TABLE IF NOT EXISTS _live_ids (id TEXT PRIMARY KEY);",
        );
        db.exec("DELETE FROM _live_ids;");
        const insertLive = db.prepare(
          "INSERT OR IGNORE INTO _live_ids (id) VALUES (?)",
        );
        for (const lowerId of snapshot.liveIdsLower) {
          insertLive.run(lowerId);
        }

        for (const tableSpec of activeTables) {
          for (const col of tableSpec.orphanColumns) {
            const res = db
              .prepare(
                `DELETE FROM ${tableSpec.table} WHERE ${col} IS NOT NULL AND ${col} != '' AND LOWER(${col}) NOT IN (SELECT id FROM _live_ids)`,
              )
              .run();
            dbDeleted += res.changes ?? 0;
          }
        }

        db.exec("DROP TABLE _live_ids;");
        db.exec("COMMIT;");

        if (dbDeleted > 0 && dbSpec.vacuumOnOrphanClean) {
          db.finalizeStatements();
          db.exec("VACUUM;");
        }
      } catch (err) {
        try {
          db.exec("ROLLBACK;");
        } catch {
          // ignore
        }
        const msg = t().codex.dbCleanFailed(
          label,
          err instanceof Error ? err.message : String(err),
        );
        errors.push(msg);
        details.push(msg);
        continue;
      } finally {
        db.close();
      }

      if (dbDeleted > 0) {
        deletedRows += dbDeleted;
        const afterSize = getSqliteTotalSize(dbPath);
        const freed = Math.max(0, beforeSize - afterSize);
        totalFreedBytes += freed;
        details.push(t().codex.dbCleanedRows(label, dbDeleted));
      }
    }

    return { deletedRows, totalFreedBytes, details, errors };
  }
}
