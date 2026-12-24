import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { openSqlite } from "../sqlite-compat.ts";
import {
  createCodexAppServer,
  findCodexBinary,
  type CodexAppServer,
} from "./codex/app-server.ts";
import { createCodexManager } from "./codex/index.ts";
import { resolveCodexRoot } from "./codex/store.ts";

function makeSandboxDir(prefix: string): string {
  const dir = path.join(
    os.tmpdir(),
    `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function cleanupDir(dir: string) {
  await new Promise((resolve) => setTimeout(resolve, 40));
  try {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // ignore Windows file lock cleanup race
  }
}

async function initCodexStateDb(dbPath: string) {
  const db = await openSqlite(dbPath, { readonly: false });
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      title TEXT,
      archived INTEGER DEFAULT 0,
      archived_at INTEGER,
      updated_at INTEGER,
      updated_at_ms INTEGER,
      rollout_path TEXT,
      thread_source TEXT,
      agent_path TEXT,
      cwd TEXT
    );
    CREATE TABLE thread_spawn_edges (
      parent_thread_id TEXT,
      child_thread_id TEXT
    );
    CREATE TABLE thread_dynamic_tools (
      thread_id TEXT,
      tool_name TEXT
    );
    CREATE TABLE session_model_ids (
      session_id TEXT,
      model_id TEXT
    );
    CREATE TABLE thread_read_receipts (
      thread_id TEXT,
      seq INTEGER
    );
    CREATE TABLE thread_attachments (
      thread_id TEXT,
      name TEXT
    );
  `);
  return db;
}

async function initThreadHistoryDb(dbPath: string) {
  const db = await openSqlite(dbPath, { readonly: false });
  db.exec(`
    CREATE TABLE thread_items (thread_id TEXT, body TEXT);
    CREATE TABLE thread_realtime_items (thread_id TEXT, body TEXT);
    CREATE TABLE thread_turns (thread_id TEXT, body TEXT);
    CREATE TABLE thread_history_projection_state (thread_id TEXT, state TEXT);
  `);
  return db;
}

async function initLogsDb(dbPath: string) {
  const db = await openSqlite(dbPath, { readonly: false });
  db.exec(`
    CREATE TABLE logs (thread_id TEXT, msg TEXT);
  `);
  return db;
}

async function simulateAppServerDelete(
  sandbox: string,
  id: string,
  rolloutToRemove?: string,
) {
  if (rolloutToRemove && fs.existsSync(rolloutToRemove)) {
    fs.rmSync(rolloutToRemove);
  }
  const stateDbPath = path.join(sandbox, "state_5.sqlite");
  if (fs.existsSync(stateDbPath)) {
    const db = await openSqlite(stateDbPath, { readonly: false });
    db.prepare("DELETE FROM threads WHERE LOWER(id) = LOWER(?)").run(id);
    db.prepare(
      "DELETE FROM thread_spawn_edges WHERE LOWER(parent_thread_id) = LOWER(?) OR LOWER(child_thread_id) = LOWER(?)",
    ).run(id, id);
    db.prepare(
      "DELETE FROM thread_read_receipts WHERE LOWER(thread_id) = LOWER(?)",
    ).run(id);
    db.close();
  }
  const historyDbPath = path.join(sandbox, "thread_history_1.sqlite");
  if (fs.existsSync(historyDbPath)) {
    const db = await openSqlite(historyDbPath, { readonly: false });
    db.prepare(
      "DELETE FROM thread_items WHERE LOWER(thread_id) = LOWER(?)",
    ).run(id);
    db.prepare(
      "DELETE FROM thread_turns WHERE LOWER(thread_id) = LOWER(?)",
    ).run(id);
    db.close();
  }
  const indexPath = path.join(sandbox, "session_index.jsonl");
  if (fs.existsSync(indexPath)) {
    const kept = fs
      .readFileSync(indexPath, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .filter((line) => {
        try {
          const parsed = JSON.parse(line) as { id?: string };
          return parsed.id?.toLowerCase() !== id.toLowerCase();
        } catch {
          return true;
        }
      });
    fs.writeFileSync(indexPath, kept.length > 0 ? kept.join("\n") + "\n" : "");
  }
}

async function acquireRealOsFileLock(
  lockPath: string,
): Promise<{ release: () => Promise<void> }> {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  if (!fs.existsSync(lockPath)) {
    fs.writeFileSync(lockPath, "lock");
  }

  let child: ChildProcessWithoutNullStreams;
  if (process.platform === "win32") {
    const psScript = [
      `$p = '${lockPath.replace(/'/g, "''")}'`,
      `$fs = [System.IO.File]::Open($p, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::ReadWrite)`,
      `$fs.Lock(0, 1)`,
      `[Console]::Out.WriteLine('LOCKED')`,
      `[Console]::Out.Flush()`,
      `[void][Console]::In.ReadLine()`,
      `$fs.Unlock(0, 1)`,
      `$fs.Close()`,
    ].join("; ");
    child = spawn("pwsh", ["-NoProfile", "-Command", psScript], {
      stdio: ["pipe", "pipe", "pipe"],
    });
  } else {
    const pyScript = [
      "import fcntl, sys",
      `f = open(${JSON.stringify(lockPath)}, "r+")`,
      "fcntl.flock(f.fileno(), fcntl.LOCK_EX)",
      "print('LOCKED', flush=True)",
      "sys.stdin.readline()",
      "f.close()",
    ].join("\n");
    child = spawn("python3", ["-c", pyScript], {
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  await new Promise<void>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Timed out acquiring real file lock: ${stderr}`));
    }, 10_000);
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      if (stdout.includes("LOCKED")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("exit", (code) => {
      if (!stdout.includes("LOCKED")) {
        clearTimeout(timer);
        reject(new Error(`Lock holder exited early (${code}): ${stderr}`));
      }
    });
  });

  return {
    async release() {
      if (child.exitCode !== null) return;
      await new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
        child.stdin.write("\n");
        child.stdin.end();
      });
    },
  };
}

test("Codex manager handles scanning, routed deletes, branch protection, maintenance, orphan databases, and zstd/long-line parsing", async (t) => {
  const sandbox = makeSandboxDir("test-codex-e2e");
  t.after(() => cleanupDir(sandbox));

  const sessionsDir = path.join(sandbox, "sessions", "2026", "04");
  const archivedDir = path.join(sandbox, "archived_sessions");
  const visRoot = path.join(sandbox, "visualizations");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(archivedDir, { recursive: true });
  fs.mkdirSync(visRoot, { recursive: true });

  const projectRoot = path.join(sandbox, "workspace-alpha");
  const stateDbPath = path.join(sandbox, "state_5.sqlite");
  const historyDbPath = path.join(sandbox, "thread_history_1.sqlite");
  const logsDbPath = path.join(sandbox, "logs_2.sqlite");

  // 各类会话 UUID
  const idActiveRpc = "11111111-1111-4111-8111-111111111111";
  const idZstGuardian = "22222222-2222-4222-8222-222222222222";
  const idArchivedPlain = "33333333-3333-4333-8333-333333333333";
  const idArchivedProtected = "44444444-4444-4444-8444-444444444444";
  const idChildFromFileMeta = "55555555-5555-4555-8555-555555555555";
  const idMissingWithVis = "66666666-6666-4666-8666-666666666666";
  const idOrphanChild = "77777777-7777-4777-8777-777777777777";
  const idDeadParent = "88888888-8888-4888-8888-888888888888";
  const idOrphanDbOnly = "99999999-9999-4999-8999-999999999999";
  const idOrphanVisOnly = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const idFallbackActive = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  // 1. 创建物理 rollout 文件
  const activeJsonl = path.join(sessionsDir, `rollout-${idActiveRpc}.jsonl`);
  const activeSiblingZst = `${activeJsonl}.zst`;
  fs.writeFileSync(
    activeJsonl,
    JSON.stringify({
      payload: {
        id: idActiveRpc,
        cwd: projectRoot,
        timestamp: "2026-04-01T10:00:00Z",
        type: "user_input",
        message: "普通活跃会话",
      },
    }) + "\n",
  );
  fs.writeFileSync(
    activeSiblingZst,
    zlib.zstdCompressSync(Buffer.from('{"payload":{"note":"sibling"}}\n')),
  );

  // .jsonl.zst 压缩 Guardian 会话（故意在 DB 中不写 thread_source，验证不会因 dbHasFullMeta 漏判 guardian！）
  const zstGuardianPath = path.join(
    sessionsDir,
    `rollout-${idZstGuardian}.jsonl.zst`,
  );
  const zstPayload =
    JSON.stringify({
      payload: {
        id: idZstGuardian,
        cwd: projectRoot,
        source: { subagent: { other: "guardian" } },
      },
    }) +
    "\n" +
    JSON.stringify({
      payload: {
        type: "user_input",
        message: "审查高风险命令",
      },
    }) +
    "\n";
  fs.writeFileSync(
    zstGuardianPath,
    zlib.zstdCompressSync(Buffer.from(zstPayload)),
  );

  // 普通已归档会话
  const archivedPlainPath = path.join(
    archivedDir,
    `rollout-${idArchivedPlain}.jsonl`,
  );
  fs.writeFileSync(
    archivedPlainPath,
    JSON.stringify({
      payload: { id: idArchivedPlain, cwd: projectRoot },
    }) + "\n",
  );

  // 已归档但被子会话引用的受保护父会话（仅靠子文件 parent_id 关联，测试两遍 parentToChildren 合并）
  const archivedProtectedPath = path.join(
    archivedDir,
    `rollout-${idArchivedProtected}.jsonl`,
  );
  fs.writeFileSync(
    archivedProtectedPath,
    JSON.stringify({
      payload: { id: idArchivedProtected, cwd: projectRoot },
    }) + "\n",
  );

  // 首行超过 12KB 的大 JSONL 子会话（测试 >8KB 分块读取 + fileMeta.parentId 合并）
  const hugePadding = "x".repeat(12 * 1024);
  const childPath = path.join(
    sessionsDir,
    `rollout-${idChildFromFileMeta}.jsonl`,
  );
  fs.writeFileSync(
    childPath,
    JSON.stringify({
      payload: {
        id: idChildFromFileMeta,
        cwd: projectRoot,
        parent_id: idArchivedProtected,
        padding: hugePadding,
      },
    }) +
      "\n" +
      JSON.stringify({
        payload: {
          type: "user_input",
          message: "超长首行后的子分支提示词内容",
        },
      }) +
      "\n",
  );

  // 断链孤儿子会话
  const orphanChildPath = path.join(
    sessionsDir,
    `rollout-${idOrphanChild}.jsonl`,
  );
  fs.writeFileSync(
    orphanChildPath,
    JSON.stringify({
      payload: {
        id: idOrphanChild,
        cwd: projectRoot,
        parent_id: idDeadParent,
      },
    }) + "\n",
  );

  // 将在 RPC 中失败并回退本地删除的普通会话
  const fallbackPath = path.join(
    sessionsDir,
    `rollout-${idFallbackActive}.jsonl`,
  );
  fs.writeFileSync(
    fallbackPath,
    JSON.stringify({
      payload: {
        id: idFallbackActive,
        cwd: projectRoot,
        timestamp: "not-a-valid-date",
      },
    }) + "\n",
  );

  // 2. 创建 visualizations 目录（含大小写混合的活跃目录 + missing 会话关联目录 + 真正孤儿目录）
  const activeVisDir = path.join(visRoot, "sub", idActiveRpc.toUpperCase());
  const missingVisDir = path.join(visRoot, idMissingWithVis);
  const orphanVisDir = path.join(visRoot, idOrphanVisOnly);
  for (const dir of [activeVisDir, missingVisDir, orphanVisDir]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "graph.html"), "<html>mock-vis-data</html>");
  }

  // 3. 初始化 session_index.jsonl（含非法时间，测试 M4 parseSafeDate）
  fs.writeFileSync(
    path.join(sandbox, "session_index.jsonl"),
    [
      JSON.stringify({
        id: idActiveRpc,
        thread_name: "RPC 活跃会话",
        updated_at: "2026-04-02T08:00:00Z",
      }),
      JSON.stringify({
        id: idFallbackActive,
        thread_name: "回退测试会话",
        updated_at: "invalid-date-string",
      }),
    ].join("\n") + "\n",
  );

  // 4. 初始化 state_5.sqlite
  const stateDb = await initCodexStateDb(stateDbPath);
  const insertThread = stateDb.prepare(
    `INSERT INTO threads (id, title, archived, updated_at_ms, rollout_path, thread_source, cwd)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  insertThread.run(
    idActiveRpc,
    "RPC 活跃会话",
    0,
    Date.parse("2026-04-02T08:00:00Z"),
    activeJsonl,
    "user",
    projectRoot,
  );
  // 故意填满 title 和 cwd 但 thread_source 为空，验证 H6 不漏判 guardian
  insertThread.run(
    idZstGuardian,
    "自动审阅任务",
    0,
    Date.parse("2026-04-01T08:00:00Z"),
    zstGuardianPath,
    null,
    projectRoot,
  );
  insertThread.run(
    idArchivedPlain,
    "普通归档会话",
    1,
    Date.parse("2026-03-01T08:00:00Z"),
    archivedPlainPath,
    "user",
    projectRoot,
  );
  insertThread.run(
    idArchivedProtected,
    "受分支保护的归档父会话",
    1,
    Date.parse("2026-03-02T08:00:00Z"),
    archivedProtectedPath,
    "user",
    projectRoot,
  );
  insertThread.run(
    idMissingWithVis,
    "丢失物理文件的会话",
    0,
    Date.parse("2026-03-03T08:00:00Z"),
    path.join(sessionsDir, "non-existent.jsonl"),
    "user",
    projectRoot,
  );
  insertThread.run(
    idOrphanChild,
    "孤儿子会话",
    0,
    Date.parse("2026-03-04T08:00:00Z"),
    orphanChildPath,
    "user",
    projectRoot,
  );
  insertThread.run(
    idFallbackActive,
    "回退测试会话",
    0,
    null,
    fallbackPath,
    "user",
    projectRoot,
  );

  // 边表：一条“父死子活”边（应保留以识别孤儿子会话）+ 一条“死子”孤儿边（应被孤儿库清理清除）
  stateDb
    .prepare(
      "INSERT INTO thread_spawn_edges (parent_thread_id, child_thread_id) VALUES (?, ?)",
    )
    .run(idDeadParent, idOrphanChild);
  stateDb
    .prepare(
      "INSERT INTO thread_spawn_edges (parent_thread_id, child_thread_id) VALUES (?, ?)",
    )
    .run(idActiveRpc, idOrphanDbOnly);
  stateDb
    .prepare(
      "INSERT INTO thread_read_receipts (thread_id, seq) VALUES (?, ?)",
    )
    .run(idOrphanDbOnly, 1);
  stateDb
    .prepare(
      "INSERT INTO thread_read_receipts (thread_id, seq) VALUES (?, ?)",
    )
    .run(idActiveRpc, 2);
  stateDb.close();

  // 5. 初始化 thread_history_1.sqlite（含大小写混合活跃记录 + 孤儿记录）与 logs_2.sqlite
  const histDb = await initThreadHistoryDb(historyDbPath);
  histDb
    .prepare("INSERT INTO thread_items (thread_id, body) VALUES (?, ?)")
    .run(idActiveRpc.toUpperCase(), "live-upper-uuid-must-stay");
  histDb
    .prepare("INSERT INTO thread_items (thread_id, body) VALUES (?, ?)")
    .run(idOrphanDbOnly, "orphan-history-must-go");
  histDb
    .prepare("INSERT INTO thread_turns (thread_id, body) VALUES (?, ?)")
    .run(idOrphanDbOnly, "orphan-turn");
  histDb.close();

  const logsDb = await initLogsDb(logsDbPath);
  logsDb
    .prepare("INSERT INTO logs (thread_id, msg) VALUES (?, ?)")
    .run(idOrphanDbOnly, "orphan-log");
  logsDb.close();

  // Mock App Server：模拟真实 App Server 删除（同步删 DB 与 session_index），对 idActiveRpc 故意留着 sibling .zst 验证残留清理，对 idFallbackActive 返回失败
  const rpcReceivedIds: string[] = [];
  let sessionOpenCount = 0;
  let sessionCloseCount = 0;
  let appServerAvailable = true;
  const fakeAppServer: CodexAppServer = {
    isAvailable: () => appServerAvailable,
    async openSession() {
      sessionOpenCount += 1;
      return {
        async listLoadedThreads() {
          return [];
        },
        async listDescendants() {
          return [];
        },
        async deleteThread(id: string) {
          rpcReceivedIds.push(id);
          if (id === idActiveRpc) {
            await simulateAppServerDelete(sandbox, id, activeJsonl);
            return { ok: true };
          }
          if (id === idArchivedPlain) {
            await simulateAppServerDelete(sandbox, id, archivedPlainPath);
            return { ok: true };
          }
          return { ok: false, error: "simulated rpc failure" };
        },
        close() {
          sessionCloseCount += 1;
        },
      };
    },
    async deleteThreads(ids: string[]) {
      rpcReceivedIds.push(...ids);
      return {
        deletedIds: [],
        failedIds: ids,
        error: "should prefer openSession",
      };
    },
  };

  const manager = createCodexManager({
    rootPath: sandbox,
    appServer: fakeAppServer,
  });

  // A. 可用性与项目扫描
  assert.deepEqual(await manager.isAvailable(), { ok: true });
  const projects = await manager.listProjects();
  assert.equal(projects.length, 1);
  assert.equal(projects[0].name, "workspace-alpha");
  assert.equal(projects[0].isVirtual, false);
  assert.equal(projects[0].conversationCount, 8);

  // B. 会话属性正交识别（zstd guardian、>8KB 长行子会话、父会话 hasLiveChildren、缺失文件、非法时间）
  const convos = await manager.listConversations(projects[0].id);
  const byId = new Map(convos.map((c) => [c.id, c]));

  const zstItem = byId.get(idZstGuardian)!;
  assert.equal(zstItem.integrity, "ok", ".jsonl.zst 不应被误判 missing-file");
  assert.equal(
    zstItem.origin,
    "guardian",
    "DB 缺 thread_source 时必须从 .jsonl.zst 头部识别 guardian",
  );

  const childItem = byId.get(idChildFromFileMeta)!;
  assert.equal(childItem.origin, "subagent");
  assert.equal(childItem.title, "超长首行后的子分支提示词内容");
  assert.equal(childItem.lineage?.parent?.id, idArchivedProtected);
  assert.equal(childItem.lineage?.parent?.isOrphan, false);

  const protectedParent = byId.get(idArchivedProtected)!;
  assert.equal(protectedParent.lifecycle, "archived");
  assert.equal(
    protectedParent.lineage?.hasLiveChildren,
    true,
    "由子文件 parent_id 关联的父会话必须标记 hasLiveChildren=true",
  );

  const missingItem = byId.get(idMissingWithVis)!;
  assert.equal(missingItem.integrity, "missing-file");
  assert.ok(
    (missingItem.sizeBytes ?? 0) > 0,
    "missing-file 会话应计入其关联 visualization 目录体积",
  );

  const fallbackItem = byId.get(idFallbackActive)!;
  assert.ok(
    fallbackItem.updatedAt === null || !Number.isNaN(fallbackItem.updatedAt.getTime()),
    "非法时间字符串不得产生 Invalid Date",
  );

  // C. planDelete 警告精确判定
  appServerAvailable = false;
  // 仅选 missing-file + hasLiveChildren 时，不需要 RPC，不应报 codex 二进制缺失！
  const localOnlyPlan = await manager.planDelete(projects[0].id, [
    idMissingWithVis,
    idArchivedProtected,
  ]);
  assert.equal(localOnlyPlan.warnings.length, 1);
  assert.ok(
    localOnlyPlan.warnings[0].message.includes("分支保护") ||
      localOnlyPlan.warnings[0].message.includes("live child branches"),
  );
  assert.equal(localOnlyPlan.warnings[0].requiresExplicitConfirm, true);

  // 选中普通活跃会话且无二进制时，应提示脱机降级确认
  const offlinePlan = await manager.planDelete(projects[0].id, [idActiveRpc]);
  assert.ok(
    offlinePlan.warnings.some(
      (w) =>
        w.requiresExplicitConfirm &&
        (w.message.includes("未检测到 codex") ||
          w.message.includes("codex binary not found")),
    ),
  );
  appServerAvailable = true;

  // D. 维护计划检查：H6 排除分支保护、真实体积、全局孤儿识别
  const plans = await manager.listMaintenancePlans();
  const planMap = new Map(plans.map((p) => [p.id, p]));

  assert.equal(planMap.get("cleanArchived")?.scope, "project");
  assert.equal(planMap.get("cleanGuardians")?.scope, "project");
  assert.equal(planMap.get("cleanMissingFiles")?.scope, "project");
  assert.equal(planMap.get("cleanOrphans")?.scope, "project");
  assert.equal(planMap.get("cleanOrphanVisualizations")?.scope, "global");
  assert.equal(planMap.get("cleanOrphanThreadData")?.scope, "global");

  // cleanOrphans 必须汇报真实字节数而非 0
  const orphanPlan = planMap.get("cleanOrphans")!;
  assert.equal(orphanPlan.impact.kind, "bytes");
  assert.ok(orphanPlan.impact.totalBytes > 0);

  // cleanOrphanVisualizations 仅含真正孤儿目录，不含大写 UUID 的活跃目录
  const visPlan = planMap.get("cleanOrphanVisualizations")!;
  assert.equal(visPlan.scope, "global");
  assert.equal(visPlan.previewItems?.length, 1);
  assert.equal(visPlan.previewItems?.[0].id, idOrphanVisOnly);

  // E. 执行 cleanArchived：只删普通归档，绝不删除受分支保护的归档父会话！
  const archivedCleanRes = await manager.runMaintenancePlan("cleanArchived", [
    projects[0].id,
  ]);
  assert.equal(archivedCleanRes.itemCount, 1);
  assert.equal(fs.existsSync(archivedPlainPath), false);
  assert.equal(
    fs.existsSync(archivedProtectedPath),
    true,
    "cleanArchived 绝不能绕过分支保护删掉带存活子分支的会话",
  );

  // F. 执行 cleanMissingFiles：同步删除关联可视化目录并汇报释放空间
  const missingCleanRes = await manager.runMaintenancePlan("cleanMissingFiles");
  assert.equal(missingCleanRes.itemCount, 1);
  assert.ok((missingCleanRes.totalFreedBytes ?? 0) > 0);
  assert.equal(fs.existsSync(missingVisDir), false);

  // G. 执行全局 cleanOrphanVisualizations 与 cleanOrphanThreadData（含 VACUUM + thread_spawn_edges）
  const visCleanRes = await manager.runMaintenancePlan(
    "cleanOrphanVisualizations",
  );
  assert.equal(visCleanRes.itemCount, 1);
  assert.equal(fs.existsSync(orphanVisDir), false);
  assert.equal(fs.existsSync(activeVisDir), true, "大小写混合活跃 vis 目录应保留");

  const dbCleanRes = await manager.runMaintenancePlan("cleanOrphanThreadData");
  assert.ok(dbCleanRes.itemCount >= 4, "应清理 history/logs/state 中的孤儿行与死边");

  // 验证 thread_history 大小写混合活跃行未被误删，孤儿行已清
  const verifyHist = await openSqlite(historyDbPath, { readonly: true });
  const histRows = verifyHist
    .prepare("SELECT thread_id FROM thread_items")
    .all() as Array<{ thread_id: string }>;
  verifyHist.close();
  assert.deepEqual(
    histRows.map((r) => r.thread_id),
    [idActiveRpc.toUpperCase()],
  );

  // 验证 state_5.sqlite 的死子边已清，但“父死子活”的边仍保留
  const verifyState = await openSqlite(stateDbPath, { readonly: true });
  const edges = verifyState
    .prepare("SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges")
    .all() as Array<{ parent_thread_id: string; child_thread_id: string }>;
  verifyState.close();
  assert.equal(edges.length, 1);
  assert.equal(edges[0].child_thread_id, idOrphanChild);

  // H. 执行 deleteConversations：RPC 部分成功 + 部分失败回退 + 清理残留 sibling .zst 与 vis
  const delPlan = await manager.planDelete(projects[0].id, [
    idActiveRpc,
    idFallbackActive,
  ]);
  const delRes = await manager.deleteConversations(delPlan);
  assert.equal(delRes.itemCount, 2);
  assert.deepEqual(rpcReceivedIds, [
    idArchivedPlain,
    idActiveRpc,
    idFallbackActive,
  ]);
  assert.equal(sessionOpenCount, sessionCloseCount, "每次打开的 session 都必须 close");
  assert.ok(sessionOpenCount >= 2);
  assert.equal(fs.existsSync(activeJsonl), false);
  assert.equal(
    fs.existsSync(activeSiblingZst),
    false,
    "RPC 成功后残留的 .jsonl.zst 副本也应被清干净",
  );
  assert.equal(
    fs.existsSync(activeVisDir),
    false,
    "RPC 成功后关联的 visualization 目录应被清干净",
  );
  assert.equal(fs.existsSync(fallbackPath), false, "RPC 失败项应自动回退本地清理");

  // 验证 session_index.jsonl 已同步移除已删 ID
  const indexContent = fs.readFileSync(
    path.join(sandbox, "session_index.jsonl"),
    "utf8",
  );
  assert.equal(indexContent.trim(), "");

  // I. listProjects({ forceRefresh: true }) 强制刷新缓存
  const beforeProjects = await manager.listProjects();
  const countBefore = beforeProjects[0].conversationCount ?? 0;

  const idExtra = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  fs.writeFileSync(
    path.join(sessionsDir, `rollout-${idExtra}.jsonl`),
    JSON.stringify({ payload: { id: idExtra, cwd: projectRoot } }) + "\n",
  );
  const cachedProjects = await manager.listProjects();
  assert.equal(cachedProjects[0].conversationCount, countBefore);
  const refreshedProjects = await manager.listProjects({ forceRefresh: true });
  assert.equal(refreshedProjects[0].conversationCount, countBefore + 1);
});

test("Codex manager blocks orphan database and visualization cleanup when state DB is corrupted", async (t) => {
  const sandbox = makeSandboxDir("test-codex-corrupt-db");
  t.after(() => cleanupDir(sandbox));

  const visRoot = path.join(sandbox, "visualizations");
  const liveLikeVis = path.join(
    visRoot,
    "12121212-1212-4121-8121-121212121212",
  );
  fs.mkdirSync(liveLikeVis, { recursive: true });
  fs.writeFileSync(path.join(liveLikeVis, "chart.svg"), "<svg/>");

  // 写入损坏的 state_5.sqlite
  fs.writeFileSync(
    path.join(sandbox, "state_5.sqlite"),
    "NOT A VALID SQLITE DATABASE FILE!!!",
  );

  // 写入正常的 thread_history_1.sqlite 数据
  const historyDbPath = path.join(sandbox, "thread_history_1.sqlite");
  const histDb = await initThreadHistoryDb(historyDbPath);
  histDb
    .prepare("INSERT INTO thread_items (thread_id, body) VALUES (?, ?)")
    .run("12121212-1212-4121-8121-121212121212", "important-user-data");
  histDb.close();

  const manager = createCodexManager({
    rootPath: sandbox,
    appServer: {
      isAvailable: () => false,
      async deleteThreads(ids) {
        return { deletedIds: [], failedIds: ids };
      },
    },
  });

  const plans = await manager.listMaintenancePlans();
  assert.equal(
    plans.some((p) => p.id === "cleanOrphanVisualizations"),
    false,
    "DB 损坏时不得暴露孤儿可视化清理计划",
  );
  assert.equal(
    plans.some((p) => p.id === "cleanOrphanThreadData"),
    false,
    "DB 损坏时不得暴露孤儿数据库清理计划",
  );

  // 即使绕过计划列表直接调用 runMaintenancePlan 也必须被阻断
  const dbRes = await manager.runMaintenancePlan("cleanOrphanThreadData");
  assert.equal(dbRes.itemCount, 0);
  const visRes = await manager.runMaintenancePlan("cleanOrphanVisualizations");
  assert.equal(visRes.itemCount, 0);

  // 核实磁盘可视化目录与历史库记录 100% 完好
  assert.equal(fs.existsSync(liveLikeVis), true);
  const verifyHist = await openSqlite(historyDbPath, { readonly: true });
  const rows = verifyHist.prepare("SELECT * FROM thread_items").all();
  verifyHist.close();
  assert.equal(rows.length, 1);
});

test("Codex App Server RPC handles .cmd launch, per-request timeout with partial success, and immediate crash recovery", async (t) => {
  const sandbox = makeSandboxDir("test-codex-rpc");
  t.after(() => cleanupDir(sandbox));

  // 在含空格子目录放置假 codex 脚本，测试路径带空格与 Windows .cmd 包装
  const binDir = path.join(sandbox, "bin with space");
  fs.mkdirSync(binDir, { recursive: true });

  const mockServerJs = path.join(binDir, "mock-server.mjs");
  fs.writeFileSync(
    mockServerJs,
    `
import readline from "node:readline";
const mode = process.env.MOCK_CODEX_MODE || "partial";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
    return;
  }
  if (msg.method === "thread/delete") {
    const tid = msg.params?.threadId;
    if (mode === "partial") {
      if (tid === "id-fail") {
        process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -1, message: "denied" } }) + "\\n");
      } else {
        process.stdout.write(JSON.stringify({ id: msg.id, result: { deleted: true } }) + "\\n");
      }
      return;
    }
    if (mode === "timeout-second") {
      if (tid === "id-1") {
        process.stdout.write(JSON.stringify({ id: msg.id, result: { deleted: true } }) + "\\n");
      }
      // id-2 故意不响应触发单次超时
      return;
    }
    if (mode === "crash-second") {
      if (tid === "id-1") {
        process.stdout.write(JSON.stringify({ id: msg.id, result: { deleted: true } }) + "\\n");
        return;
      }
      process.stderr.write("fatal: database locked\\n");
      process.exit(2);
    }
  }
});
`,
  );

  const isWin = process.platform === "win32";
  const wrapperPath = path.join(binDir, isWin ? "codex.cmd" : "codex");
  if (isWin) {
    fs.writeFileSync(
      wrapperPath,
      `@echo off\r\n"${process.execPath}" "${mockServerJs}" %*\r\n`,
    );
  } else {
    fs.writeFileSync(
      wrapperPath,
      `#!/bin/sh\nexec "${process.execPath}" "${mockServerJs}" "$@"\n`,
      { mode: 0o755 },
    );
  }

  const prevMode = process.env.MOCK_CODEX_MODE;
  t.after(() => {
    if (prevMode === undefined) delete process.env.MOCK_CODEX_MODE;
    else process.env.MOCK_CODEX_MODE = prevMode;
  });

  // 1. 正常 + 单个 RPC 错误
  process.env.MOCK_CODEX_MODE = "partial";
  const server = createCodexAppServer({
    binPath: wrapperPath,
    requestTimeoutMs: 5000,
  });
  assert.equal(server.isAvailable(), true);
  const partialRes = await server.deleteThreads(["id-1", "id-fail", "id-3"]);
  assert.deepEqual(partialRes.deletedIds, ["id-1", "id-3"]);
  assert.deepEqual(partialRes.failedIds, ["id-fail"]);
  assert.ok(partialRes.error?.includes("denied"));

  // 2. 中途单次请求超时：保留已成功 id-1，剩余归 failedIds
  process.env.MOCK_CODEX_MODE = "timeout-second";
  const timeoutServer = createCodexAppServer({
    binPath: wrapperPath,
    requestTimeoutMs: 800,
  });
  const timeoutRes = await timeoutServer.deleteThreads(["id-1", "id-2", "id-3"]);
  assert.deepEqual(timeoutRes.deletedIds, ["id-1"]);
  assert.deepEqual(timeoutRes.failedIds, ["id-2", "id-3"]);
  assert.ok(
    timeoutRes.error?.includes("超时") || timeoutRes.error?.includes("timed out"),
  );

  // 3. 进程中途崩溃：立刻结束不干等 5s 超时，保留 id-1，附带 stderr 摘要
  process.env.MOCK_CODEX_MODE = "crash-second";
  const crashServer = createCodexAppServer({
    binPath: wrapperPath,
    requestTimeoutMs: 5000,
  });
  const start = Date.now();
  const crashRes = await crashServer.deleteThreads(["id-1", "id-2", "id-3"]);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 3000, `进程崩溃后应立刻结束，实际耗时 ${elapsed}ms`);
  assert.deepEqual(crashRes.deletedIds, ["id-1"]);
  assert.deepEqual(crashRes.failedIds, ["id-2", "id-3"]);
  assert.ok(
    crashRes.error?.includes("提前退出") ||
      crashRes.error?.includes("exited early") ||
      crashRes.error?.includes("stderr"),
  );
});

test("resolveCodexRoot honors CODEX_HOME and findCodexBinary selects newest IDE extension binary", (t) => {
  const sandbox = makeSandboxDir("test-codex-env-discovery");
  t.after(() => cleanupDir(sandbox));

  const envKeys = [
    "CODEX_HOME",
    "CODEX_BIN",
    "CODEX_PATH",
    "PATH",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
  ] as const;
  const savedEnv = new Map<string, string | undefined>();
  for (const key of envKeys) {
    savedEnv.set(key, process.env[key]);
  }
  t.after(() => {
    for (const key of envKeys) {
      const value = savedEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const customCodexHome = path.join(sandbox, "custom-codex-home");
  process.env.CODEX_HOME = customCodexHome;
  assert.equal(resolveCodexRoot(), path.resolve(customCodexHome));
  assert.equal(
    resolveCodexRoot(path.join(sandbox, "override")),
    path.join(sandbox, "override"),
  );

  // verify manager reports the real missing CODEX_HOME path
  const managerFromEnv = createCodexManager({
    appServer: {
      isAvailable: () => false,
      async deleteThreads(ids) {
        return { deletedIds: [], failedIds: ids };
      },
    },
  });
  assert.equal(managerFromEnv.rootPath, path.resolve(customCodexHome));

  // IDE extension discovery picking newest mtimeMs
  const fakeHome = path.join(sandbox, "home");
  const isWin = process.platform === "win32";
  const binName = isWin ? "codex.exe" : "codex";
  const targetPlatform =
    process.platform === "darwin"
      ? "macos"
      : process.platform === "win32"
        ? "windows"
        : "linux";
  const targetArch =
    process.arch === "arm64" ? "aarch64" : "x86_64";
  const target = `${targetPlatform}-${targetArch}`;

  const oldBinDir = path.join(
    fakeHome,
    ".vscode",
    "extensions",
    "openai.chatgpt-0.1.0",
    "bin",
    target,
  );
  const newBinDir = path.join(
    fakeHome,
    ".vscode-insiders",
    "extensions",
    "openai.chatgpt-0.2.0",
    "bin",
    target,
  );
  fs.mkdirSync(oldBinDir, { recursive: true });
  fs.mkdirSync(newBinDir, { recursive: true });
  const oldBin = path.join(oldBinDir, binName);
  const newBin = path.join(newBinDir, binName);
  fs.writeFileSync(oldBin, "old");
  fs.writeFileSync(newBin, "new");
  fs.utimesSync(oldBin, new Date("2025-01-01T00:00:00Z"), new Date("2025-01-01T00:00:00Z"));
  fs.utimesSync(newBin, new Date("2026-06-01T00:00:00Z"), new Date("2026-06-01T00:00:00Z"));

  delete process.env.CODEX_BIN;
  delete process.env.CODEX_PATH;
  process.env.PATH = "";
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  delete process.env.APPDATA;
  delete process.env.LOCALAPPDATA;

  assert.equal(findCodexBinary(), newBin);
});

test("Codex manager parses source.subagent.thread_spawn.parent_thread_id and JSON-string/object guardian source", async (t) => {
  const sandbox = makeSandboxDir("test-codex-meta");
  t.after(() => cleanupDir(sandbox));

  const sessionsDir = path.join(sandbox, "sessions");
  fs.mkdirSync(sessionsDir, { recursive: true });
  const projectRoot = path.join(sandbox, "proj");

  const idParent = "10101010-1010-4010-8010-101010101010";
  const idSpawnObj = "20202020-2020-4020-8020-202020202020";
  const idSpawnJsonStr = "30303030-3030-4030-8030-303030303030";
  const idGuardianJsonStr = "40404040-4040-4040-8040-404040404040";
  const idGuardianObj = "50505050-5050-4050-8050-505050505050";

  fs.writeFileSync(
    path.join(sessionsDir, `rollout-${idParent}.jsonl`),
    JSON.stringify({ payload: { id: idParent, cwd: projectRoot } }) + "\n",
  );
  fs.writeFileSync(
    path.join(sessionsDir, `rollout-${idSpawnObj}.jsonl`),
    JSON.stringify({
      payload: {
        id: idSpawnObj,
        cwd: projectRoot,
        source: { subagent: { thread_spawn: { parent_thread_id: idParent } } },
      },
    }) + "\n",
  );
  fs.writeFileSync(
    path.join(sessionsDir, `rollout-${idSpawnJsonStr}.jsonl`),
    JSON.stringify({
      payload: {
        id: idSpawnJsonStr,
        cwd: projectRoot,
        source: JSON.stringify({
          subagent: { thread_spawn: { parent_thread_id: idParent } },
        }),
      },
    }) + "\n",
  );
  fs.writeFileSync(
    path.join(sessionsDir, `rollout-${idGuardianJsonStr}.jsonl`),
    JSON.stringify({
      payload: {
        id: idGuardianJsonStr,
        cwd: projectRoot,
        source: JSON.stringify({ subagent: { other: "guardian" } }),
      },
    }) + "\n",
  );
  fs.writeFileSync(
    path.join(sessionsDir, `rollout-${idGuardianObj}.jsonl`),
    JSON.stringify({
      payload: {
        id: idGuardianObj,
        cwd: projectRoot,
        source: { subagent: { other: "guardian" } },
      },
    }) + "\n",
  );

  const manager = createCodexManager({
    rootPath: sandbox,
    appServer: {
      isAvailable: () => false,
      async deleteThreads(ids) {
        return { deletedIds: [], failedIds: ids };
      },
    },
  });

  const projects = await manager.listProjects();
  const convos = await manager.listConversations(projects[0].id);
  const byId = new Map(convos.map((c) => [c.id, c]));

  assert.equal(byId.get(idParent)?.lineage?.hasLiveChildren, true);
  assert.equal(byId.get(idSpawnObj)?.lineage?.parent?.id, idParent);
  assert.equal(byId.get(idSpawnObj)?.origin, "subagent");
  assert.equal(byId.get(idSpawnJsonStr)?.lineage?.parent?.id, idParent);
  assert.equal(byId.get(idSpawnJsonStr)?.origin, "subagent");
  assert.equal(byId.get(idGuardianJsonStr)?.origin, "guardian");
  assert.equal(byId.get(idGuardianObj)?.origin, "guardian");
});

test("Codex manager skips loaded and writer-locked sessions in both deleteConversations and runMaintenancePlan", async (t) => {
  const sandbox = makeSandboxDir("test-codex-active-locks");
  t.after(() => cleanupDir(sandbox));

  const sessionsDir = path.join(sandbox, "sessions");
  const archivedDir = path.join(sandbox, "archived_sessions");
  const locksDir = path.join(sandbox, "thread-writer-locks");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(archivedDir, { recursive: true });
  fs.mkdirSync(locksDir, { recursive: true });

  const projectRoot = path.join(sandbox, "active-proj");
  const idLoaded = "61616161-6161-4161-8161-616161616161";
  const idLocked = "62626262-6262-4262-8262-626262626262";
  const idSafeArchived = "63636363-6363-4363-8363-636363636363";
  const idSafeActive = "64646464-6464-4464-8464-646464646464";

  const loadedPath = path.join(archivedDir, `rollout-${idLoaded}.jsonl`);
  const lockedPath = path.join(archivedDir, `rollout-${idLocked}.jsonl`);
  const safeArchivedPath = path.join(
    archivedDir,
    `rollout-${idSafeArchived}.jsonl`,
  );
  const safeActivePath = path.join(sessionsDir, `rollout-${idSafeActive}.jsonl`);

  for (const [id, filePath] of [
    [idLoaded, loadedPath],
    [idLocked, lockedPath],
    [idSafeArchived, safeArchivedPath],
    [idSafeActive, safeActivePath],
  ] as const) {
    fs.writeFileSync(
      filePath,
      JSON.stringify({ payload: { id, cwd: projectRoot } }) + "\n",
    );
  }

  const lockFilePath = path.join(locksDir, `${idLocked}.lock`);
  fs.writeFileSync(lockFilePath, "held-lock-content");
  const lockHolder = await acquireRealOsFileLock(lockFilePath);
  t.after(() => lockHolder.release());

  const rpcDeleted: string[] = [];
  const fakeAppServer: CodexAppServer = {
    isAvailable: () => true,
    async openSession() {
      return {
        async listLoadedThreads() {
          return [idLoaded.toUpperCase()];
        },
        async listDescendants() {
          return [];
        },
        async deleteThread(id: string) {
          rpcDeleted.push(id);
          const targetFile =
            id === idSafeArchived ? safeArchivedPath : safeActivePath;
          if (fs.existsSync(targetFile)) fs.rmSync(targetFile);
          return { ok: true };
        },
        close() {},
      };
    },
    async deleteThreads(ids) {
      return { deletedIds: [], failedIds: ids };
    },
  };

  const manager = createCodexManager({
    rootPath: sandbox,
    appServer: fakeAppServer,
  });

  // 1. Batch maintenance skips both loaded and locked archived sessions
  const maintRes = await manager.runMaintenancePlan("cleanArchived");
  assert.equal(maintRes.itemCount, 1);
  assert.deepEqual(rpcDeleted, [idSafeArchived]);
  assert.equal(fs.existsSync(safeArchivedPath), false);
  assert.equal(fs.existsSync(loadedPath), true);
  assert.equal(fs.existsSync(lockedPath), true);
  assert.equal(
    fs.statSync(lockFilePath).size,
    Buffer.byteLength("held-lock-content", "utf8"),
  );
  assert.ok(
    maintRes.details.some(
      (d) =>
        d.includes("loaded") ||
        d.includes("加载"),
    ),
  );
  assert.ok(
    maintRes.details.some(
      (d) =>
        d.includes("writer lock") ||
        d.includes("写入锁"),
    ),
  );

  // 2. deleteConversations also skips loaded and locked sessions and emits planDelete warning
  const projects = await manager.listProjects();
  const plan = await manager.planDelete(projects[0].id, [
    idLoaded,
    idLocked,
    idSafeActive,
  ]);
  assert.ok(
    plan.warnings.some(
      (w) => w.message.includes("writer lock") || w.message.includes("写入锁"),
    ),
  );
  const delRes = await manager.deleteConversations(plan);
  assert.equal(delRes.itemCount, 1);
  assert.deepEqual(rpcDeleted, [idSafeArchived, idSafeActive]);
  assert.equal(fs.existsSync(safeActivePath), false);
  assert.equal(fs.existsSync(loadedPath), true);
  assert.equal(fs.existsSync(lockedPath), true);

  // 3. Release lock and confirm lock file contents were never truncated or modified
  await lockHolder.release();
  assert.equal(fs.readFileSync(lockFilePath, "utf8"), "held-lock-content");
});

test("Codex maintenance routes cleanArchived, cleanGuardians, and cleanOrphans through RPC session with fallback", async (t) => {
  const sandbox = makeSandboxDir("test-codex-maint-rpc");
  t.after(() => cleanupDir(sandbox));

  const sessionsDir = path.join(sandbox, "sessions");
  const archivedDir = path.join(sandbox, "archived_sessions");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(archivedDir, { recursive: true });
  const projectRoot = path.join(sandbox, "rpc-maint-proj");

  const idArchOk = "71717171-7171-4171-8171-717171717171";
  const idArchFallback = "72727272-7272-4272-8272-727272727272";
  const idGuardian = "73737373-7373-4373-8373-737373737373";
  const idOrphan = "74747474-7474-4474-8474-747474747474";
  const idDeadParent = "75757575-7575-4575-8575-757575757575";

  const archOkPath = path.join(archivedDir, `rollout-${idArchOk}.jsonl`);
  const archFallbackPath = path.join(
    archivedDir,
    `rollout-${idArchFallback}.jsonl`,
  );
  const guardianPath = path.join(sessionsDir, `rollout-${idGuardian}.jsonl`);
  const orphanPath = path.join(sessionsDir, `rollout-${idOrphan}.jsonl`);

  fs.writeFileSync(
    archOkPath,
    JSON.stringify({ payload: { id: idArchOk, cwd: projectRoot } }) + "\n",
  );
  fs.writeFileSync(
    archFallbackPath,
    JSON.stringify({ payload: { id: idArchFallback, cwd: projectRoot } }) + "\n",
  );
  fs.writeFileSync(
    guardianPath,
    JSON.stringify({
      payload: {
        id: idGuardian,
        cwd: projectRoot,
        source: { subagent: { other: "guardian" } },
      },
    }) + "\n",
  );
  fs.writeFileSync(
    orphanPath,
    JSON.stringify({
      payload: { id: idOrphan, cwd: projectRoot, parent_id: idDeadParent },
    }) + "\n",
  );

  // Seed session_index.jsonl to verify RPC-deleted IDs are NOT silently rewritten by local fallback
  const indexPath = path.join(sandbox, "session_index.jsonl");
  fs.writeFileSync(
    indexPath,
    [
      JSON.stringify({ id: idArchOk, thread_name: "arch-ok" }),
      JSON.stringify({ id: idArchFallback, thread_name: "arch-fallback" }),
      JSON.stringify({ id: idGuardian, thread_name: "guardian" }),
      JSON.stringify({ id: idOrphan, thread_name: "orphan" }),
    ].join("\n") + "\n",
  );

  const calls: string[] = [];
  let opened = 0;
  let closed = 0;

  const fakeAppServer: CodexAppServer = {
    isAvailable: () => true,
    async openSession() {
      opened += 1;
      return {
        async listLoadedThreads() {
          return [];
        },
        async listDescendants() {
          return [];
        },
        async deleteThread(id: string) {
          calls.push(id);
          if (id === idArchFallback) {
            return { ok: false, error: "denied" };
          }
          await simulateAppServerDelete(
            sandbox,
            id,
            id === idArchOk
              ? archOkPath
              : id === idGuardian
                ? guardianPath
                : orphanPath,
          );
          return { ok: true };
        },
        close() {
          closed += 1;
        },
      };
    },
    async deleteThreads(ids) {
      return { deletedIds: [], failedIds: ids };
    },
  };

  const manager = createCodexManager({
    rootPath: sandbox,
    appServer: fakeAppServer,
  });

  const archRes = await manager.runMaintenancePlan("cleanArchived");
  assert.equal(archRes.itemCount, 2);
  assert.equal(fs.existsSync(archOkPath), false);
  assert.equal(fs.existsSync(archFallbackPath), false);

  const guardRes = await manager.runMaintenancePlan("cleanGuardians");
  assert.equal(guardRes.itemCount, 1);
  assert.equal(fs.existsSync(guardianPath), false);

  const orphanRes = await manager.runMaintenancePlan("cleanOrphans");
  assert.equal(orphanRes.itemCount, 1);
  assert.equal(fs.existsSync(orphanPath), false);

  assert.deepEqual(
    new Set(calls),
    new Set([idArchOk, idArchFallback, idGuardian, idOrphan]),
  );
  assert.equal(opened, 3);
  assert.equal(closed, 3);
  assert.equal(fs.readFileSync(indexPath, "utf8").trim(), "");
});

test("Codex manager reports post-delete residuals read-only without mutating DB or session_index.jsonl", async (t) => {
  const sandbox = makeSandboxDir("test-codex-residuals");
  t.after(() => cleanupDir(sandbox));

  const sessionsDir = path.join(sandbox, "sessions");
  fs.mkdirSync(sessionsDir, { recursive: true });
  const projectRoot = path.join(sandbox, "residual-proj");
  const idGhost = "81818181-8181-4181-8181-818181818181";
  const ghostPath = path.join(sessionsDir, `rollout-${idGhost}.jsonl`);
  fs.writeFileSync(
    ghostPath,
    JSON.stringify({ payload: { id: idGhost, cwd: projectRoot } }) + "\n",
  );

  const stateDbPath = path.join(sandbox, "state_5.sqlite");
  const stateDb = await initCodexStateDb(stateDbPath);
  stateDb
    .prepare(
      "INSERT INTO threads (id, title, archived, rollout_path, cwd) VALUES (?, ?, 0, ?, ?)",
    )
    .run(idGhost, "Ghost Thread", ghostPath, projectRoot);
  stateDb.close();

  const historyDbPath = path.join(sandbox, "thread_history_1.sqlite");
  const histDb = await initThreadHistoryDb(historyDbPath);
  histDb
    .prepare("INSERT INTO thread_items (thread_id, body) VALUES (?, ?)")
    .run(idGhost, "residual-item");
  histDb.close();

  const indexPath = path.join(sandbox, "session_index.jsonl");
  fs.writeFileSync(
    indexPath,
    JSON.stringify({ id: idGhost, thread_name: "Ghost Thread" }) + "\n",
  );

  // RPC claims success but leaves DB & session_index rows behind
  const fakeAppServer: CodexAppServer = {
    isAvailable: () => true,
    async openSession() {
      return {
        async listLoadedThreads() {
          return [];
        },
        async listDescendants() {
          return [];
        },
        async deleteThread() {
          if (fs.existsSync(ghostPath)) fs.rmSync(ghostPath);
          return { ok: true };
        },
        close() {},
      };
    },
    async deleteThreads(ids) {
      return { deletedIds: ids, failedIds: [] };
    },
  };

  const manager = createCodexManager({
    rootPath: sandbox,
    appServer: fakeAppServer,
  });

  const projects = await manager.listProjects();
  const plan = await manager.planDelete(projects[0].id, [idGhost]);
  const res = await manager.deleteConversations(plan);

  assert.equal(res.itemCount, 1);
  assert.ok(
    res.details.some(
      (d) => d.includes("residual") || d.includes("残留"),
    ),
    `expected residual warning in details, got: ${JSON.stringify(res.details)}`,
  );
  assert.ok(res.details.some((d) => d.includes("state_5.sqlite:threads")));
  assert.ok(res.details.some((d) => d.includes("session_index.jsonl")));
  assert.ok(
    res.details.some((d) => d.includes("thread_history_1.sqlite:thread_items")),
  );

  // Verify strictly read-only: DB rows and session_index.jsonl must remain intact
  const checkState = await openSqlite(stateDbPath, { readonly: true });
  const stateRows = checkState.prepare("SELECT id FROM threads").all();
  checkState.close();
  assert.equal(stateRows.length, 1);

  const checkHist = await openSqlite(historyDbPath, { readonly: true });
  const histRows = checkHist.prepare("SELECT thread_id FROM thread_items").all();
  checkHist.close();
  assert.equal(histRows.length, 1);

  assert.ok(fs.readFileSync(indexPath, "utf8").includes(idGhost));
});

test("Codex manager handles failing openSession without calling deleteThreads and breaks on mid-batch deleteThread throw", async (t) => {
  const sandbox = makeSandboxDir("test-codex-session-errors");
  t.after(() => cleanupDir(sandbox));

  const sessionsDir = path.join(sandbox, "sessions");
  fs.mkdirSync(sessionsDir, { recursive: true });
  const projectRoot = path.join(sandbox, "err-proj");

  // Case A: openSession() throws -> must NOT call legacy deleteThreads(), falls back locally
  const idOpenFail = "91919191-9191-4191-8191-919191919191";
  const openFailPath = path.join(sessionsDir, `rollout-${idOpenFail}.jsonl`);
  fs.writeFileSync(
    openFailPath,
    JSON.stringify({ payload: { id: idOpenFail, cwd: projectRoot } }) + "\n",
  );

  let legacyDeleteCalls = 0;
  const openFailManager = createCodexManager({
    rootPath: sandbox,
    appServer: {
      isAvailable: () => true,
      async openSession() {
        throw new Error("spawn failed");
      },
      async deleteThreads(ids) {
        legacyDeleteCalls += 1;
        return { deletedIds: ids, failedIds: [] };
      },
    },
  });

  const projectsA = await openFailManager.listProjects();
  const planA = await openFailManager.planDelete(projectsA[0].id, [idOpenFail]);
  const resA = await openFailManager.deleteConversations(planA);
  assert.equal(resA.itemCount, 1);
  assert.equal(legacyDeleteCalls, 0);
  assert.equal(fs.existsSync(openFailPath), false);
  assert.ok(resA.details.some((d) => d.includes("spawn failed")));

  // Case B: session.deleteThread() throws mid-batch -> stops calling deleteThread(), falls back remaining locally, closes session
  const idOk = "92929292-9292-4292-8292-929292929292";
  const idCrash = "93939393-9393-4393-8393-939393939393";
  const idAfter = "94949494-9494-4494-8494-949494949494";
  const okPath = path.join(sessionsDir, `rollout-${idOk}.jsonl`);
  const crashPath = path.join(sessionsDir, `rollout-${idCrash}.jsonl`);
  const afterPath = path.join(sessionsDir, `rollout-${idAfter}.jsonl`);

  for (const [id, filePath] of [
    [idOk, okPath],
    [idCrash, crashPath],
    [idAfter, afterPath],
  ] as const) {
    fs.writeFileSync(
      filePath,
      JSON.stringify({ payload: { id, cwd: projectRoot } }) + "\n",
    );
  }

  const calledIds: string[] = [];
  let closedCount = 0;
  const crashManager = createCodexManager({
    rootPath: sandbox,
    appServer: {
      isAvailable: () => true,
      async openSession() {
        return {
          async listLoadedThreads() {
            return [];
          },
          async listDescendants() {
            return [];
          },
          async deleteThread(id: string) {
            calledIds.push(id);
            if (id === idOk) {
              if (fs.existsSync(okPath)) fs.rmSync(okPath);
              return { ok: true };
            }
            throw new Error("transport crashed");
          },
          close() {
            closedCount += 1;
          },
        };
      },
      async deleteThreads(ids) {
        return { deletedIds: [], failedIds: ids };
      },
    },
  });

  const projectsB = await crashManager.listProjects({ forceRefresh: true });
  const planB = await crashManager.planDelete(projectsB[0].id, [
    idOk,
    idCrash,
    idAfter,
  ]);
  const resB = await crashManager.deleteConversations(planB);
  assert.equal(resB.itemCount, 3);
  assert.deepEqual(calledIds, [idOk, idCrash]);
  assert.equal(closedCount, 1);
  assert.equal(fs.existsSync(okPath), false);
  assert.equal(fs.existsSync(crashPath), false);
  assert.equal(fs.existsSync(afterPath), false);
  assert.equal(
    resB.details.filter((d) => d.includes("transport crashed")).length,
    1,
  );
});
