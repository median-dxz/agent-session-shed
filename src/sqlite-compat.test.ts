import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isSqliteSupported, openSqlite } from "./sqlite-compat.ts";

test("openSqlite sets PRAGMA busy_timeout to 5000 in writable mode", async (t) => {
  assert.equal(isSqliteSupported(), true);

  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "agentcli-sqlite-"));
  const dbPath = path.join(sandbox, "test.sqlite");

  t.after(() => {
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  const db = await openSqlite(dbPath, { readonly: false });
  try {
    const rows = db.prepare("PRAGMA busy_timeout;").all() as Array<Record<string, unknown>>;
    assert.equal(rows.length, 1);
    const timeoutValue = Object.values(rows[0])[0];
    assert.equal(Number(timeoutValue), 5000);
  } finally {
    db.close();
  }
});

test("SqliteDb.finalizeStatements releases cached statements before VACUUM", async (t) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "agentcli-vacuum-"));
  const dbPath = path.join(sandbox, "vacuum.sqlite");

  t.after(() => {
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  const db = await openSqlite(dbPath, { readonly: false });
  try {
    db.exec("CREATE TABLE items (id TEXT PRIMARY KEY, payload TEXT);");

    const insertStmt = db.prepare("INSERT INTO items (id, payload) VALUES (?, ?);");
    const bulkPayload = "x".repeat(2048);
    db.exec("BEGIN IMMEDIATE;");
    for (let i = 0; i < 100; i += 1) {
      insertStmt.run(`item-${i}`, bulkPayload);
    }
    db.exec("COMMIT;");

    db.exec("BEGIN IMMEDIATE;");
    const deleteStmt = db.prepare("DELETE FROM items WHERE id != ?;");
    const res = deleteStmt.run("item-0");
    assert.equal(res.changes, 99);
    db.exec("COMMIT;");

    // 关键验证：释放所有已缓存的 prepared statements 后再执行 VACUUM
    db.finalizeStatements();
    assert.doesNotThrow(() => db.exec("VACUUM;"));

    // VACUUM 之后仍可正常准备新语句查询
    const remaining = db.prepare("SELECT id FROM items;").all() as Array<{ id: string }>;
    assert.deepEqual(
      remaining.map((r) => r.id),
      ["item-0"],
    );

    // 幂等释放
    assert.doesNotThrow(() => db.finalizeStatements());
  } finally {
    db.close();
  }
});
