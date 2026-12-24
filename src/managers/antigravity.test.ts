import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { t as i18n } from "../i18n.ts";
import { openSqlite } from "../sqlite-compat.ts";
import { createAntigravityManager } from "./antigravity.ts";

async function initSummariesDb(
  dbPath: string,
  options: { withExtraTables?: boolean; withAppDataDir?: boolean } = {},
) {
  const db = await openSqlite(dbPath, { readonly: false });
  const appDataDirCol = options.withAppDataDir
    ? ',\n      app_data_dir text NOT NULL DEFAULT ""'
    : "";
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT "",
      preview text NOT NULL DEFAULT "",
      step_count integer NOT NULL DEFAULT 0,
      last_modified_time datetime NOT NULL,
      workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT "",
      project_id text NOT NULL DEFAULT "",
      agent_name text NOT NULL DEFAULT "",
      parent_conversation_id text NOT NULL DEFAULT "",
      nesting_depth integer NOT NULL DEFAULT 0,
      killed numeric NOT NULL DEFAULT false${appDataDirCol}
    )
  `);
  if (options.withExtraTables) {
    db.exec(`
      CREATE TABLE conversations_fts (
        conversation_id text,
        content text
      );
      CREATE TABLE conversation_parents (
        conversation_id text,
        parent_id text
      );
    `);
  }
  return db;
}

function makeSandbox(prefix: string) {
  return path.join(
    os.tmpdir(),
    `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
}

test("Antigravity manager handles lifecycle and multi-level descendant cascade deletes", async (t) => {
  const sandboxDir = makeSandbox("test-antigravity-gui");
  const conversationsDir = path.join(sandboxDir, "conversations");
  const brainDir = path.join(sandboxDir, "brain");
  const annotationsDir = path.join(sandboxDir, "annotations");
  const chapterTitlesDir = path.join(sandboxDir, "chapter_titles");
  const dbPath = path.join(sandboxDir, "conversation_summaries.db");

  for (const dir of [
    conversationsDir,
    brainDir,
    annotationsDir,
    chapterTitlesDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const mockProjectDir = path.join(sandboxDir, "mock-gui-project");
  const session1 = "aaaaaaa1-1111-2222-3333-444444444444";
  const childSession = "ccccccc1-1111-2222-3333-444444444444";
  const grandChildSession = "ddddddd1-1111-2222-3333-444444444444";
  const greatGrandChildSession = "eeeeeee1-1111-2222-3333-444444444444";
  const session2 = "aaaaaaa2-1111-2222-3333-444444444444";
  const orphanSubagent = "bbbbbbb1-1111-2222-3333-444444444444";
  const deadParentId = "deadbeef-1111-2222-3333-444444444444";
  const orphanBrainId = "deadbeef-9999-9999-9999-999999999999";
  const orphanAnnId = "deadbeef-8888-8888-8888-888888888888";
  const unindexedDbSession = "ffffffff-1111-2222-3333-444444444444";
  const systemDirName = "tempmediaStorage";

  const longTitle = "超长标题测试".repeat(20);

  const db = await initSummariesDb(dbPath, { withExtraTables: true });
  const projectUri = pathToFileURL(mockProjectDir).href;
  const insertStmt = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, killed
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertFts = db.prepare(
    "INSERT INTO conversations_fts (conversation_id, content) VALUES (?, ?)",
  );
  const insertParentRel = db.prepare(
    "INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)",
  );

  insertStmt.run(
    session1,
    longTitle,
    "预览摘要 1",
    10,
    "2026-09-20 10:00:00",
    JSON.stringify([projectUri]),
    "",
    0,
    0,
  );
  insertStmt.run(
    childSession,
    "子 Agent 会话",
    "子任务预览",
    2,
    "2026-09-20 10:05:00",
    JSON.stringify([projectUri]),
    session1,
    1,
    0,
  );
  insertStmt.run(
    grandChildSession,
    "孙子 Agent 会话",
    "孙任务预览",
    1,
    "2026-09-20 10:06:00",
    JSON.stringify([projectUri]),
    childSession,
    2,
    0,
  );
  // 仅通过 conversation_parents 表关联的曾孙会话
  insertStmt.run(
    greatGrandChildSession,
    "曾孙 Agent 会话",
    "曾孙任务预览",
    1,
    "2026-09-20 10:07:00",
    JSON.stringify([projectUri]),
    "",
    3,
    0,
  );
  insertParentRel.run(greatGrandChildSession, grandChildSession);
  insertParentRel.run(childSession, session1);

  insertStmt.run(
    orphanSubagent,
    "孤儿子代理会话",
    "孤儿任务预览",
    1,
    "not-a-valid-date",
    JSON.stringify([projectUri]),
    deadParentId,
    1,
    0,
  );
  insertStmt.run(
    session2,
    "",
    "仅有预览的第二会话",
    5,
    "2026-09-21 12:00:00",
    JSON.stringify([projectUri]),
    "",
    0,
    0,
  );

  for (const id of [
    session1,
    childSession,
    grandChildSession,
    greatGrandChildSession,
    session2,
  ]) {
    insertFts.run(id, `fts-${id}`);
  }
  db.close();

  // 创建物理文件
  const session1Annotation = path.join(annotationsDir, `${session1}.pbtxt`);
  fs.writeFileSync(session1Annotation, 'title:"s1" archived:true');
  // 大写 UUID annotation，验证大小写无关保护
  const session2UpperAnn = path.join(
    annotationsDir,
    `${session2.toUpperCase()}.pbtxt`,
  );
  fs.writeFileSync(session2UpperAnn, 'title:"s2"');

  const session1Db = path.join(conversationsDir, `${session1}.db`);
  const session1Wal = path.join(conversationsDir, `${session1}.db-wal`);
  const session1Shm = path.join(conversationsDir, `${session1}.db-shm`);
  const session1Brain = path.join(brainDir, session1);
  const session1Chapter = path.join(chapterTitlesDir, `${session1}.pb`);
  fs.writeFileSync(session1Db, "mock-sqlite-session-1-content");
  fs.writeFileSync(session1Wal, "mock-wal");
  fs.writeFileSync(session1Shm, "mock-shm");
  fs.writeFileSync(session1Chapter, "chapter-1");
  fs.mkdirSync(session1Brain, { recursive: true });
  fs.writeFileSync(path.join(session1Brain, "plan.md"), "# Plan 1");

  const descendantPaths: string[] = [];
  for (const id of [childSession, grandChildSession, greatGrandChildSession]) {
    const dbF = path.join(conversationsDir, `${id}.db`);
    const brD = path.join(brainDir, id);
    const annF = path.join(annotationsDir, `${id}.pbtxt`);
    fs.writeFileSync(dbF, `db-${id}`);
    fs.mkdirSync(brD, { recursive: true });
    fs.writeFileSync(path.join(brD, "note.txt"), `note-${id}`);
    fs.writeFileSync(annF, `title:"${id}"`);
    descendantPaths.push(dbF, brD, annF);
  }

  const session2Db = path.join(conversationsDir, `${session2}.db`);
  const session2Brain = path.join(brainDir, session2);
  fs.writeFileSync(session2Db, "mock-sqlite-session-2-content");
  fs.mkdirSync(session2Brain, { recursive: true });

  // 未入 DB 但磁盘存在 .db 文件的会话，brain 不得被误判孤儿
  const unindexedDb = path.join(conversationsDir, `${unindexedDbSession}.db`);
  const unindexedBrain = path.join(brainDir, unindexedDbSession);
  fs.writeFileSync(unindexedDb, "unindexed-db");
  fs.mkdirSync(unindexedBrain, { recursive: true });
  fs.writeFileSync(path.join(unindexedBrain, "keep.txt"), "keep");

  // 真正的孤儿 brain 与孤儿 annotation
  const orphanBrain = path.join(brainDir, orphanBrainId);
  fs.mkdirSync(orphanBrain, { recursive: true });
  fs.writeFileSync(path.join(orphanBrain, "junk.tmp"), "orphan junk");

  const orphanAnn = path.join(annotationsDir, `${orphanAnnId}.pbtxt`);
  fs.writeFileSync(orphanAnn, "orphan annotation");

  // 系统保留目录
  const systemDir = path.join(brainDir, systemDirName);
  fs.mkdirSync(systemDir, { recursive: true });
  fs.writeFileSync(path.join(systemDir, "media.bin"), "system media");

  const manager = createAntigravityManager(sandboxDir);

  t.after(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (fs.existsSync(sandboxDir)) {
      fs.rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  // 1. 可用性与项目列表
  assert.equal((await manager.isAvailable()).ok, true);
  const projects = await manager.listProjects();
  assert.equal(projects.length, 1);
  assert.equal(projects[0].isVirtual, false);
  assert.equal(projects[0].conversationCount, 6);
  assert.ok((projects[0].totalSizeBytes ?? 0) > 0);

  // 2. 会话列表与正交字段断言
  const convos = await manager.listConversations(projects[0].id);
  assert.equal(convos.length, 6);
  assert.equal(convos[0].id, session2);
  assert.equal(convos[0].title, "仅有预览的第二会话");
  assert.equal(convos[0].lifecycle, "active");
  assert.equal(convos[0].origin, "user");
  assert.equal(convos[0].integrity, "ok");

  const c1 = convos.find((c) => c.id === session1)!;
  assert.equal(c1.title, longTitle, "不应截断原始标题");
  assert.equal(c1.lifecycle, "archived");
  assert.equal(c1.origin, "user");
  assert.equal(c1.lineage, undefined);

  const cChild = convos.find((c) => c.id === childSession)!;
  assert.equal(cChild.origin, "subagent");
  assert.equal(cChild.lineage?.parent?.id, session1);
  assert.equal(cChild.lineage?.parent?.title, longTitle);
  assert.equal(cChild.lineage?.parent?.isOrphan, false);

  const cOrphan = convos.find((c) => c.id === orphanSubagent)!;
  assert.equal(cOrphan.origin, "subagent");
  assert.equal(cOrphan.lineage?.parent?.isOrphan, true);
  assert.equal(cOrphan.updatedAt, null, "非法时间字符串应解析为 null 而非 Invalid Date");

  // 3. 全局维护计划（孤儿 brain + 孤儿 annotation）
  const plans = await manager.listMaintenancePlans();
  assert.equal(plans.length, 2);
  assert.ok(plans.every((p) => p.scope === "global"));

  const brainRes = await manager.runMaintenancePlan("cleanOrphanBrains");
  assert.equal(brainRes.itemCount, 1);
  assert.equal(fs.existsSync(orphanBrain), false);
  assert.equal(fs.existsSync(unindexedBrain), true, "有 .db 的会话 brain 绝不能被误删");
  assert.equal(fs.existsSync(systemDir), true, "非 UUID 系统目录绝不能被误删");

  const annRes = await manager.runMaintenancePlan("cleanOrphanAnnotations");
  assert.equal(annRes.itemCount, 1);
  assert.equal(fs.existsSync(orphanAnn), false);
  assert.equal(fs.existsSync(session2UpperAnn), true, "大小写不同但活跃的 UUID annotation 应受保护");

  // 清理完毕后不再返回空维护计划
  assert.equal((await manager.listMaintenancePlans()).length, 0);

  // 4. H4 多层递归级联 planDelete & deleteConversations
  const delPlan = await manager.planDelete(projects[0].id, [session1, session2]);
  assert.deepEqual(delPlan.selectedIds, [session1, session2]);
  assert.equal(delPlan.cascadeCount, 3, "应递归收集子、孙、曾孙共 3 个后代");
  assert.ok((delPlan.estimatedFreedBytes ?? 0) > 0);
  assert.equal(delPlan.warnings.length, 1);
  assert.ok(delPlan.warnings[0].message.includes("3"));

  const delRes = await manager.deleteConversations(delPlan);
  assert.equal(delRes.itemCount, 5, "选中 2 个 + 级联 3 个 = 5 个");
  assert.equal(
    delRes.totalFreedBytes,
    delPlan.estimatedFreedBytes,
    "planDelete 预告字节数应与实际释放一致",
  );
  // details 中全局级联说明只应单独出现一次，不能拼到每条会话记录后
  const cascadeMsg = i18n().antigravity.cascadedCleaned(3);
  assert.equal(delRes.details.length, 3);
  assert.equal(delRes.details[0].includes(cascadeMsg), false);
  assert.equal(delRes.details[1].includes(cascadeMsg), false);
  assert.equal(delRes.details[2], cascadeMsg);

  for (const p of [
    session1Db,
    session1Wal,
    session1Shm,
    session1Brain,
    session1Annotation,
    session1Chapter,
    session2Db,
    session2Brain,
    ...descendantPaths,
  ]) {
    assert.equal(fs.existsSync(p), false, `物理文件应被删除: ${path.basename(p)}`);
  }

  const verifyDb = await openSqlite(dbPath, { readonly: true });
  try {
    const remainingSummaries = verifyDb
      .prepare("SELECT conversation_id FROM conversation_summaries")
      .all() as Array<{ conversation_id: string }>;
    assert.deepEqual(
      remainingSummaries.map((r) => r.conversation_id),
      [orphanSubagent],
    );
    const remainingFts = verifyDb
      .prepare("SELECT conversation_id FROM conversations_fts")
      .all();
    assert.equal(remainingFts.length, 0);
    const remainingParents = verifyDb
      .prepare("SELECT conversation_id FROM conversation_parents")
      .all();
    assert.equal(remainingParents.length, 0);
  } finally {
    verifyDb.close();
  }

  // 5. 删光最后一条会话后，即便 projects 为空，仍可执行全局维护清理新孤儿
  const lastPlan = await manager.planDelete(projects[0].id, [orphanSubagent]);
  await manager.deleteConversations(lastPlan);
  assert.equal((await manager.listProjects()).length, 0);

  const lateOrphanId = "12345678-1234-1234-1234-1234567890ab";
  const lateOrphanDir = path.join(brainDir, lateOrphanId);
  fs.mkdirSync(lateOrphanDir, { recursive: true });
  fs.writeFileSync(path.join(lateOrphanDir, "leftover.txt"), "leftover");

  await manager.listProjects({ forceRefresh: true });
  const latePlans = await manager.listMaintenancePlans();
  assert.equal(latePlans.length, 1);
  assert.equal(latePlans[0].id, "cleanOrphanBrains");
  const lateClean = await manager.runMaintenancePlan("cleanOrphanBrains");
  assert.equal(lateClean.itemCount, 1);
  assert.equal(fs.existsSync(lateOrphanDir), false);
});

test("Antigravity manager handles outside-of-project assignment, malformed percent-encoded URIs, and app_data_dir filtering", async (t) => {
  const sandboxDir = makeSandbox("test-antigravity-h5-m4");
  const dbPath = path.join(sandboxDir, "conversation_summaries.db");
  fs.mkdirSync(sandboxDir, { recursive: true });

  const workspaceDir = path.join(sandboxDir, "workspace-a");
  const workspaceUri = pathToFileURL(workspaceDir).href;

  const db = await initSummariesDb(dbPath, { withAppDataDir: true });
  const insert = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time, workspace_uris, project_id, app_data_dir
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // 正常项目会话
  insert.run(
    "normal-session",
    "正常项目会话",
    "normal",
    1,
    "2026-09-20 10:00:00",
    JSON.stringify([workspaceUri]),
    "",
    "antigravity",
  );
  // 带 workspace_uris 但 project_id 为带空格的 outside-of-project -> 只能出现在 __GLOBAL__
  insert.run(
    "outside-session",
    "项目外会话",
    "outside",
    1,
    "2026-09-20 11:00:00",
    JSON.stringify([workspaceUri]),
    " outside-of-project ",
    "",
  );
  // 非法 % 编码 URI，不能抛 URIError
  insert.run(
    "bad-uri-session",
    "非法 URI 会话",
    "bad-uri",
    1,
    "2026-09-20 12:00:00",
    JSON.stringify(["file:///E:/projects/100%ZZ/demo"]),
    "",
    "",
  );
  // CLI 会话（app_data_dir = antigravity-cli）不应出现在桌面端
  insert.run(
    "cli-only-session",
    "CLI 专属会话",
    "cli",
    1,
    "2026-09-20 13:00:00",
    JSON.stringify([workspaceUri]),
    "",
    "antigravity-cli",
  );
  db.close();

  const manager = createAntigravityManager(sandboxDir);
  t.after(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (fs.existsSync(sandboxDir)) {
      fs.rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  const projects = await manager.listProjects();
  assert.equal(projects.length, 3, "应有 workspace-a、demo 和 __GLOBAL__ 三个项目");

  const globalProj = projects.find((p) => p.id === "__GLOBAL__")!;
  assert.ok(globalProj);
  assert.equal(globalProj.isVirtual, true);
  assert.equal(globalProj.rootPath, null);

  const globalConvos = await manager.listConversations(globalProj.id);
  assert.deepEqual(
    globalConvos.map((c) => c.id),
    ["outside-session"],
  );

  const wsProj = projects.find((p) => p.name === "workspace-a")!;
  assert.ok(wsProj);
  assert.equal(wsProj.isVirtual, false);
  const wsConvos = await manager.listConversations(wsProj.id);
  assert.deepEqual(
    wsConvos.map((c) => c.id),
    ["normal-session"],
    "outside-of-project 与 cli-only-session 绝不能出现在 workspace-a 中",
  );

  const badUriProj = projects.find((p) => p.name === "demo")!;
  assert.ok(badUriProj);
  const badUriConvos = await manager.listConversations(badUriProj.id);
  assert.deepEqual(
    badUriConvos.map((c) => c.id),
    ["bad-uri-session"],
  );
});

test("Antigravity manager isolates distinct projects sharing the same directory name", async (t) => {
  const sandboxDir = makeSandbox("test-antigravity-multi");
  const dbPath = path.join(sandboxDir, "conversation_summaries.db");
  fs.mkdirSync(sandboxDir, { recursive: true });

  const db = await initSummariesDb(dbPath);
  const insertStmt = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time, workspace_uris, project_id, parent_conversation_id, nesting_depth, killed
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const p1Dir = path.join(sandboxDir, "temp");
  const p2Dir = path.join(sandboxDir, "projects", "temp");
  const p1Id = "proj-uuid-1111";
  const p2Id = "proj-uuid-2222";

  insertStmt.run(
    "convo-1",
    "Temp 1 Convo",
    "Preview 1",
    1,
    "2026-09-20 10:00:00",
    JSON.stringify([pathToFileURL(p1Dir).href]),
    p1Id,
    "",
    0,
    0,
  );

  const configDir = path.join(sandboxDir, "config", "projects");
  fs.mkdirSync(configDir, { recursive: true });
  const p2SubDir = path.join(p2Dir, "inv");
  fs.writeFileSync(
    path.join(configDir, `${p2Id}.json`),
    JSON.stringify({
      id: p2Id,
      name: "temp",
      projectResources: {
        resources: [{ folderUri: pathToFileURL(p2SubDir).href }],
      },
    }),
  );

  insertStmt.run(
    "convo-2",
    "Temp 2 Convo",
    "Preview 2",
    1,
    "2026-09-21 10:00:00",
    JSON.stringify([pathToFileURL(p2SubDir).href]),
    p2Id,
    "",
    0,
    0,
  );
  db.close();

  const manager = createAntigravityManager(sandboxDir, configDir);
  t.after(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (fs.existsSync(sandboxDir)) {
      fs.rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  const projects = await manager.listProjects();
  assert.equal(projects.length, 2);
  assert.equal(projects[0].name, "temp");
  assert.equal(projects[1].name, "temp");

  const c1List = await manager.listConversations(p1Id);
  const c2List = await manager.listConversations(p2Id);
  assert.deepEqual(
    c1List.map((c) => c.id),
    ["convo-1"],
  );
  assert.deepEqual(
    c2List.map((c) => c.id),
    ["convo-2"],
  );
});

test("Antigravity manager blocks orphan cleanup when conversation_summaries.db is corrupted", async (t) => {
  const sandboxDir = makeSandbox("test-antigravity-corrupt-db");
  const brainDir = path.join(sandboxDir, "brain");
  const annotationsDir = path.join(sandboxDir, "annotations");
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(annotationsDir, { recursive: true });

  // 写入损坏的 SQLite 文件
  fs.writeFileSync(
    path.join(sandboxDir, "conversation_summaries.db"),
    "this is not a valid sqlite database",
  );

  const valuableBrain = path.join(
    brainDir,
    "11111111-1111-1111-1111-111111111111",
  );
  fs.mkdirSync(valuableBrain, { recursive: true });
  fs.writeFileSync(path.join(valuableBrain, "plan.md"), "important");

  const valuableAnn = path.join(
    annotationsDir,
    "11111111-1111-1111-1111-111111111111.pbtxt",
  );
  fs.writeFileSync(valuableAnn, "important");

  const manager = createAntigravityManager(sandboxDir);
  t.after(() => {
    if (fs.existsSync(sandboxDir)) {
      fs.rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  assert.equal((await manager.listMaintenancePlans()).length, 0);
  const res = await manager.runMaintenancePlan("cleanOrphanBrains");
  assert.equal(res.itemCount, 0);
  assert.equal(fs.existsSync(valuableBrain), true, "DB 损坏时绝不能误删 brain");
  assert.equal(fs.existsSync(valuableAnn), true, "DB 损坏时绝不能误删 annotations");
});
