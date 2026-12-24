import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { openSqlite } from "../sqlite-compat.ts";
import { createAntigravityCliManager } from "./antigravity-cli.ts";

function makeSandbox(prefix: string) {
  return path.join(
    os.tmpdir(),
    `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
}

async function initCliSummariesDb(dbPath: string) {
  const db = await openSqlite(dbPath, { readonly: false });
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT "",
      preview text NOT NULL DEFAULT "",
      last_modified_time datetime NOT NULL DEFAULT "",
      workspace_uris text NOT NULL DEFAULT "[]",
      parent_conversation_id text NOT NULL DEFAULT "",
      nesting_depth integer NOT NULL DEFAULT 0,
      app_data_dir text NOT NULL DEFAULT "antigravity-cli"
    );
    CREATE TABLE conversations_fts (
      conversation_id text,
      content text
    );
    CREATE TABLE conversation_parents (
      conversation_id text,
      parent_id text
    );
  `);
  return db;
}

test("Antigravity CLI manager handles lifecycle, .db sessions, and orphan maintenance", async (t) => {
  const sandboxDir = makeSandbox("test-antigravity-cli");
  const conversationsDir = path.join(sandboxDir, "conversations");
  const brainDir = path.join(sandboxDir, "brain");
  const annotationsDir = path.join(sandboxDir, "annotations");
  const chapterTitlesDir = path.join(sandboxDir, "chapter_titles");
  const historyPath = path.join(sandboxDir, "history.jsonl");

  for (const dir of [
    conversationsDir,
    brainDir,
    annotationsDir,
    chapterTitlesDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const mockWorkspace = path.join(sandboxDir, "mock-project-workspace");
  const session1 = "11111111-2222-3333-4444-555555555555";
  const session2 = "66666666-7777-8888-9999-000000000000";
  const unindexedPbSession = "33333333-3333-3333-3333-333333333333";
  const unindexedDbSession = "44444444-4444-4444-4444-444444444444";
  const orphanBrainId = "99999999-9999-9999-9999-999999999999";
  const orphanAnnId = "88888888-8888-8888-8888-888888888888";
  const systemDirName = "cli_cache";

  // session1 (.pb + transcript + annotation + chapter_titles)
  const session1Pb = path.join(conversationsDir, `${session1}.pb`);
  const session1Brain = path.join(brainDir, session1);
  const session1Ann = path.join(annotationsDir, `${session1}.pbtxt`);
  const session1Chapter = path.join(chapterTitlesDir, `${session1}.pb`);
  fs.writeFileSync(session1Pb, "mock-protobuf-binary-1");
  fs.writeFileSync(session1Ann, 'title:"s1"');
  fs.writeFileSync(session1Chapter, "chapter");
  const session1Logs = path.join(session1Brain, ".system_generated", "logs");
  fs.mkdirSync(session1Logs, { recursive: true });
  fs.writeFileSync(
    path.join(session1Logs, "transcript.jsonl"),
    JSON.stringify({
      type: "USER_INPUT",
      content: "<USER_REQUEST>\n请帮我优化代码性能并重构\n</USER_REQUEST>",
    }) + "\n",
  );

  // session2 (.db + wal + shm)
  const session2Db = path.join(conversationsDir, `${session2}.db`);
  const session2Wal = path.join(conversationsDir, `${session2}.db-wal`);
  const session2Brain = path.join(brainDir, session2);
  fs.writeFileSync(session2Db, "mock-db-2");
  fs.writeFileSync(session2Wal, "mock-wal-2");
  fs.mkdirSync(session2Brain, { recursive: true });

  // 未出现在 history.jsonl 但磁盘有 .pb 和 .db 的合法会话（不得被误判孤儿）
  fs.writeFileSync(
    path.join(conversationsDir, `${unindexedPbSession}.pb`),
    "pb-data",
  );
  const unindexedPbBrain = path.join(brainDir, unindexedPbSession);
  fs.mkdirSync(unindexedPbBrain, { recursive: true });
  fs.writeFileSync(path.join(unindexedPbBrain, "data.bin"), "valuable");

  fs.writeFileSync(
    path.join(conversationsDir, `${unindexedDbSession}.db`),
    "db-data",
  );
  const unindexedDbBrain = path.join(brainDir, unindexedDbSession.toUpperCase());
  fs.mkdirSync(unindexedDbBrain, { recursive: true });
  fs.writeFileSync(path.join(unindexedDbBrain, "data.bin"), "valuable-db");
  const unindexedDbAnn = path.join(
    annotationsDir,
    `${unindexedDbSession.toUpperCase()}.pbtxt`,
  );
  fs.writeFileSync(unindexedDbAnn, "keep");

  // 真正的孤儿 brain 与孤儿 annotation
  const orphanBrain = path.join(brainDir, orphanBrainId);
  fs.mkdirSync(orphanBrain, { recursive: true });
  fs.writeFileSync(path.join(orphanBrain, "temp.txt"), "orphan");

  const orphanAnn = path.join(annotationsDir, `${orphanAnnId}.pbtxt`);
  fs.writeFileSync(orphanAnn, "orphan-ann");

  // 系统目录
  const systemDir = path.join(brainDir, systemDirName);
  fs.mkdirSync(systemDir, { recursive: true });
  fs.writeFileSync(path.join(systemDir, "cache.tmp"), "cache");

  fs.writeFileSync(
    historyPath,
    [
      { display: "agy plugin import", timestamp: 1000, workspace: mockWorkspace },
      {
        display: "请帮我优化代码性能并重构",
        timestamp: 2000,
        workspace: mockWorkspace,
        conversationId: session1,
      },
      {
        display: "第二条会话的指令",
        timestamp: 3000,
        workspace: mockWorkspace,
        conversationId: session2,
      },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n") + "\n",
  );

  const manager = createAntigravityCliManager(sandboxDir);
  t.after(() => {
    if (fs.existsSync(sandboxDir)) {
      fs.rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  assert.equal((await manager.isAvailable()).ok, true);

  const projects = await manager.listProjects();
  assert.equal(projects.length, 1);
  assert.equal(projects[0].isVirtual, false);
  assert.equal(projects[0].conversationCount, 2);

  const convos = await manager.listConversations(projects[0].id);
  assert.equal(convos.length, 2);
  assert.equal(convos[0].id, session2);
  assert.equal(convos[0].title, "第二条会话的指令");
  assert.equal(convos[0].lifecycle, "active");
  assert.equal(convos[0].origin, "user");
  assert.equal(convos[1].id, session1);
  assert.equal(convos[1].title, "请帮我优化代码性能并重构");

  // 孤儿清理：涵盖 brain 与 annotations，且保护 .pb / .db / 系统目录
  const maintPlans = await manager.listMaintenancePlans();
  assert.equal(maintPlans.length, 2);
  assert.ok(maintPlans.every((p) => p.scope === "global"));

  const brainClean = await manager.runMaintenancePlan("cleanOrphanBrains");
  assert.equal(brainClean.itemCount, 1);
  assert.equal(fs.existsSync(orphanBrain), false);
  assert.equal(fs.existsSync(unindexedPbBrain), true);
  assert.equal(fs.existsSync(unindexedDbBrain), true, "有 .db 的会话 brain 绝不能被误删");
  assert.equal(fs.existsSync(systemDir), true);

  const annClean = await manager.runMaintenancePlan("cleanOrphanAnnotations");
  assert.equal(annClean.itemCount, 1);
  assert.equal(fs.existsSync(orphanAnn), false);
  assert.equal(fs.existsSync(unindexedDbAnn), true, "有 .db 的会话 annotation 绝不能被误删");
  assert.equal((await manager.listMaintenancePlans()).length, 0);

  // planDelete & deleteConversations
  const plan = await manager.planDelete(projects[0].id, [session1]);
  assert.equal(plan.cascadeCount, 0);
  assert.ok((plan.estimatedFreedBytes ?? 0) > 0);
  const delRes = await manager.deleteConversations(plan);
  assert.equal(delRes.itemCount, 1);
  assert.equal(delRes.totalFreedBytes, plan.estimatedFreedBytes);
  for (const p of [session1Pb, session1Brain, session1Ann, session1Chapter]) {
    assert.equal(fs.existsSync(p), false);
  }

  const remainingHistory = fs.readFileSync(historyPath, "utf8");
  assert.equal(remainingHistory.includes(session1), false);
  assert.equal(remainingHistory.includes(session2), true);
});

test("Antigravity CLI manager deduplicates history across workspaces and cascades multi-level DB deletes", async (t) => {
  const sandboxDir = makeSandbox("test-antigravity-cli-cascade");
  const conversationsDir = path.join(sandboxDir, "conversations");
  const brainDir = path.join(sandboxDir, "brain");
  const historyPath = path.join(sandboxDir, "history.jsonl");
  const dbPath = path.join(sandboxDir, "conversation_summaries.db");

  fs.mkdirSync(conversationsDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });

  const wsOld = path.join(sandboxDir, "ws-old");
  const wsNew = path.join(sandboxDir, "ws-new");
  const parentId = "aaaa1111-1111-1111-1111-111111111111";
  const childId = "bbbb2222-2222-2222-2222-222222222222";
  const grandChildId = "cccc3333-3333-3333-3333-333333333333";

  for (const id of [parentId, childId, grandChildId]) {
    fs.writeFileSync(path.join(conversationsDir, `${id}.db`), `db-${id}`);
    fs.mkdirSync(path.join(brainDir, id), { recursive: true });
    fs.writeFileSync(path.join(brainDir, id, "log.txt"), `log-${id}`);
  }

  // 同一个 parentId 在 history.jsonl 中跨两个 workspace 多次出现，应只归属最新 wsNew
  const historyRows = [
    { display: "old prompt", timestamp: 1000, workspace: wsOld, conversationId: parentId },
    { display: "new prompt 1", timestamp: 2000, workspace: wsNew, conversationId: parentId },
    { display: "new prompt 2", timestamp: 3000, workspace: wsNew, conversationId: parentId },
    { display: "child prompt", timestamp: 3100, workspace: wsNew, conversationId: childId },
  ];
  fs.writeFileSync(
    historyPath,
    historyRows.map((r) => JSON.stringify(r)).join("\n") + "\n",
  );

  const db = await initCliSummariesDb(dbPath);
  const wsNewUri = pathToFileURL(wsNew).href;
  const ins = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, app_data_dir
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  ins.run(parentId, "主任务", "p", "2026-09-20 10:00:00", JSON.stringify([wsNewUri]), "", 0, "antigravity-cli");
  ins.run(childId, "子任务", "c", "2026-09-20 10:01:00", JSON.stringify([wsNewUri]), parentId, 1, "antigravity-cli");
  ins.run(grandChildId, "孙任务", "g", "2026-09-20 10:02:00", JSON.stringify([wsNewUri]), childId, 2, "antigravity-cli");
  db.prepare("INSERT INTO conversations_fts VALUES (?, ?)").run(grandChildId, "fts");
  db.prepare("INSERT INTO conversation_parents VALUES (?, ?)").run(grandChildId, childId);
  db.close();

  const manager = createAntigravityCliManager(sandboxDir);
  t.after(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (fs.existsSync(sandboxDir)) {
      fs.rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  const projects = await manager.listProjects();
  assert.equal(projects.length, 1, "去重后 parentId 仅应归属最新工作区 ws-new");
  assert.equal(projects[0].name, "ws-new");
  assert.equal(projects[0].conversationCount, 3);

  const plan = await manager.planDelete(projects[0].id, [parentId]);
  assert.equal(plan.cascadeCount, 2, "应递归预告子+孙共 2 个后代");
  const res = await manager.deleteConversations(plan);
  assert.equal(res.itemCount, 3);
  assert.equal(res.totalFreedBytes, plan.estimatedFreedBytes);

  for (const id of [parentId, childId, grandChildId]) {
    assert.equal(fs.existsSync(path.join(conversationsDir, `${id}.db`)), false);
    assert.equal(fs.existsSync(path.join(brainDir, id)), false);
  }

  const verifyDb = await openSqlite(dbPath, { readonly: true });
  try {
    assert.equal(
      verifyDb.prepare("SELECT conversation_id FROM conversation_summaries").all().length,
      0,
    );
    assert.equal(
      verifyDb.prepare("SELECT conversation_id FROM conversations_fts").all().length,
      0,
    );
    assert.equal(
      verifyDb.prepare("SELECT conversation_id FROM conversation_parents").all().length,
      0,
    );
  } finally {
    verifyDb.close();
  }

  assert.equal(fs.readFileSync(historyPath, "utf8").trim(), "");
});

test("Antigravity CLI manager blocks orphan cleanup and stays resilient when conversation_summaries.db is corrupted", async (t) => {
  const sandboxDir = makeSandbox("test-antigravity-cli-corrupt-db");
  const conversationsDir = path.join(sandboxDir, "conversations");
  const brainDir = path.join(sandboxDir, "brain");
  const historyPath = path.join(sandboxDir, "history.jsonl");
  const dbPath = path.join(sandboxDir, "conversation_summaries.db");

  fs.mkdirSync(conversationsDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.writeFileSync(dbPath, "corrupted-sqlite-bytes");

  const ws = path.join(sandboxDir, "ws");
  const s1 = "55555555-5555-5555-5555-555555555555";
  const dbOnlyBrainId = "66666666-6666-6666-6666-666666666666";

  fs.writeFileSync(path.join(conversationsDir, `${s1}.pb`), "pb");
  fs.mkdirSync(path.join(brainDir, dbOnlyBrainId), { recursive: true });
  fs.writeFileSync(path.join(brainDir, dbOnlyBrainId, "keep.txt"), "keep");
  fs.writeFileSync(
    historyPath,
    JSON.stringify({ display: "hello", timestamp: 1000, workspace: ws, conversationId: s1 }) + "\n",
  );

  const manager = createAntigravityCliManager(sandboxDir);
  t.after(() => {
    if (fs.existsSync(sandboxDir)) {
      fs.rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  // 不应崩溃，能继续读取 history.jsonl
  const projects = await manager.listProjects();
  assert.equal(projects.length, 1);
  assert.equal(projects[0].conversationCount, 1);

  // DB 存在但不可读，必须阻断孤儿清理
  assert.equal((await manager.listMaintenancePlans()).length, 0);
  const maint = await manager.runMaintenancePlan("cleanOrphanBrains");
  assert.equal(maint.itemCount, 0);
  assert.equal(fs.existsSync(path.join(brainDir, dbOnlyBrainId)), true);

  // 损坏 DB 时 planDelete 应预告跳过 DB，deleteConversations 应顺利清理物理文件与 history.jsonl 并刷新缓存
  const plan = await manager.planDelete(projects[0].id, [s1]);
  assert.equal(plan.selectedIds.length, 1);
  assert.ok(
    plan.warnings.some((w) => w.message.includes("conversation_summaries.db")),
    "planDelete 应提示无法读取 conversation_summaries.db",
  );

  const delRes = await manager.deleteConversations(plan);
  assert.equal(delRes.itemCount, 1);
  assert.ok(
    delRes.details.some(
      (d) =>
        d.includes("已跳过数据库索引清理") ||
        d.includes("skipped database index cleanup"),
    ),
    "deleteConversations details 应包含跳过数据库索引清理说明",
  );
  assert.equal(fs.existsSync(path.join(conversationsDir, `${s1}.pb`)), false);
  assert.equal(fs.readFileSync(historyPath, "utf8").includes(s1), false);
  assert.equal((await manager.listProjects()).length, 0, "删除后缓存应已失效");
});
