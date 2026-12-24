import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createClaudeManager, extractClaudePreview } from "./claude.ts";

function makeSandbox(prefix: string) {
  return path.join(
    os.tmpdir(),
    `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
}

test("Claude manager lists, plans, and deletes sessions cleanly", async (t) => {
  const sandboxDir = makeSandbox("test-claude");
  const projectA = path.join(sandboxDir, "project-alpha");
  fs.mkdirSync(projectA, { recursive: true });

  const session1 = "sess-1111-aaaa";
  const session2 = "sess-2222-bbbb";
  const longPrompt = "这是一条非常长的用户真实消息，不应在管理器层被截断。".repeat(15);

  const s1Path = path.join(projectA, `${session1}.jsonl`);
  const s1SubDir = path.join(projectA, session1);
  fs.mkdirSync(s1SubDir, { recursive: true });
  fs.writeFileSync(path.join(s1SubDir, "subagent.jsonl"), '{"type":"assistant"}\n');
  fs.writeFileSync(
    s1Path,
    [
      JSON.stringify({ type: "user", isMeta: true, message: { role: "user", content: "meta" } }),
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "<command-name>/clear</command-name>" },
      }),
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "/help" },
      }),
      JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "text", text: longPrompt }] },
      }),
    ].join("\n") + "\n",
  );

  const s2Path = path.join(projectA, `${session2}.jsonl`);
  fs.writeFileSync(
    s2Path,
    JSON.stringify({
      type: "user",
      message: { role: "user", content: "第二条会话" },
    }) + "\n",
  );
  // 确保 session2 mtime 晚于 session1
  const now = Date.now() / 1000;
  fs.utimesSync(s1Path, now - 60, now - 60);
  fs.utimesSync(s2Path, now, now);

  const manager = createClaudeManager(sandboxDir);
  t.after(() => {
    if (fs.existsSync(sandboxDir)) {
      fs.rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  assert.equal((await manager.isAvailable()).ok, true);

  const projects = await manager.listProjects();
  assert.equal(projects.length, 1);
  assert.equal(projects[0].name, "project-alpha");
  assert.equal(projects[0].isVirtual, false);
  assert.equal(projects[0].conversationCount, 2);

  const convos = await manager.listConversations(projects[0].id);
  assert.equal(convos.length, 2);
  assert.equal(convos[0].id, session2);
  assert.equal(convos[1].id, session1);
  assert.equal(convos[1].title, longPrompt, "不应截断原始消息文本");
  assert.equal(convos[1].preview, longPrompt);
  assert.equal(convos[1].lifecycle, "active");
  assert.equal(convos[1].origin, "user");
  assert.equal(convos[1].integrity, "ok");

  assert.deepEqual(await manager.listMaintenancePlans(), []);
  await assert.rejects(() => manager.runMaintenancePlan("anything"));

  const plan = await manager.planDelete(projects[0].id, [session1]);
  assert.equal(plan.cascadeCount, 0);
  assert.ok((plan.estimatedFreedBytes ?? 0) > 0);
  assert.deepEqual(plan.warnings, []);

  const res = await manager.deleteConversations(plan);
  assert.equal(res.itemCount, 1);
  assert.equal(res.totalFreedBytes, plan.estimatedFreedBytes);
  assert.equal(fs.existsSync(s1Path), false);
  assert.equal(fs.existsSync(s1SubDir), false);
  assert.equal(fs.existsSync(s2Path), true);
});

test("extractClaudePreview streams multi-byte UTF-8 across 16KB chunk boundaries and stops early", (t) => {
  const sandboxDir = makeSandbox("test-claude-stream");
  fs.mkdirSync(sandboxDir, { recursive: true });
  const jsonlPath = path.join(sandboxDir, "large.jsonl");

  t.after(() => {
    if (fs.existsSync(sandboxDir)) {
      fs.rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  // 构造一条接近 16KB 边界的中文前置 assistant 行，确保多字节字符跨越分块边界
  const paddingLine = JSON.stringify({
    type: "assistant",
    message: { role: "assistant", content: "中".repeat(5460) },
  });
  const targetMessage = "跨块边界后的真实中文用户消息 🎉";
  const targetLine = JSON.stringify({
    type: "user",
    message: { role: "user", content: targetMessage },
  });
  // 尾部追加大量无效垃圾行（约 2MB），若全量读取会浪费内存；流式读取应在命中 targetLine 后立即返回
  const hugeTail = '{"type":"assistant","content":"' + "x".repeat(65536) + '"}\n';
  const fd = fs.openSync(jsonlPath, "w");
  try {
    fs.writeSync(fd, paddingLine + "\n");
    fs.writeSync(fd, targetLine + "\n");
    for (let i = 0; i < 32; i++) {
      fs.writeSync(fd, hugeTail);
    }
  } finally {
    fs.closeSync(fd);
  }

  const preview = extractClaudePreview(jsonlPath);
  assert.equal(preview, targetMessage);
});
