import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assertPathAllowed,
  deletePaths,
  getPathSize,
  readJsonLines,
  runCommand,
  writeJsonLines,
} from "./fs.ts";
import { openSqlite } from "./sqlite-compat.ts";

function createSandbox(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `agentcli-${prefix}-`));
}

test("assertPathAllowed rejects allowed root itself and prefix-colliding sibling paths", (t) => {
  const sandbox = createSandbox("fs-root");
  const allowedRoot = path.join(sandbox, "allowed");
  const siblingRoot = path.join(sandbox, "allowed-sibling");
  const childFile = path.join(allowedRoot, "session.jsonl");

  fs.mkdirSync(allowedRoot, { recursive: true });
  fs.mkdirSync(siblingRoot, { recursive: true });
  fs.writeFileSync(childFile, "hello", "utf8");
  fs.writeFileSync(path.join(siblingRoot, "other.txt"), "world", "utf8");

  t.after(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  // 严格拒绝根目录自身及其规范化等价路径
  const unauthRe = /拒绝删除未授权路径|Refused to delete unauthorized path/;
  assert.throws(() => assertPathAllowed(allowedRoot, [allowedRoot]), unauthRe);
  assert.throws(
    () => assertPathAllowed(path.join(allowedRoot, "sub", ".."), [allowedRoot]),
    unauthRe,
  );

  // 拒绝前缀相似的兄弟目录与父目录
  assert.throws(
    () => assertPathAllowed(path.join(siblingRoot, "other.txt"), [allowedRoot]),
    unauthRe,
  );
  assert.throws(() => assertPathAllowed(sandbox, [allowedRoot]), unauthRe);

  // 拒绝通过 deletePaths 删除白名单根目录自身，确保目录完好无损
  assert.throws(() => deletePaths([allowedRoot], [allowedRoot]), unauthRe);
  assert.equal(fs.existsSync(allowedRoot), true);
  assert.equal(fs.existsSync(childFile), true);

  // 允许严格子路径（已存在与尚未存在的子路径）
  assert.doesNotThrow(() => assertPathAllowed(childFile, [allowedRoot]));
  assert.doesNotThrow(() =>
    assertPathAllowed(path.join(allowedRoot, "nested", "future.jsonl"), [allowedRoot]),
  );
});

test("assertPathAllowed blocks symlinks escaping allowed root via realpath", (t) => {
  const sandbox = createSandbox("fs-symlink");
  const allowedRoot = path.join(sandbox, "allowed");
  const outsideDir = path.join(sandbox, "outside");
  const outsideFile = path.join(outsideDir, "secret.txt");
  const linkInAllowed = path.join(allowedRoot, "escape-link");

  fs.mkdirSync(allowedRoot, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(outsideFile, "secret", "utf8");

  t.after(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  // Windows 下 junction 无需管理员权限，POSIX 下使用 dir 符号链接
  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(outsideDir, linkInAllowed, linkType);

  const unauthRe = /拒绝删除未授权路径|Refused to delete unauthorized path/;
  assert.throws(() => assertPathAllowed(linkInAllowed, [allowedRoot]), unauthRe);
  assert.throws(
    () => assertPathAllowed(path.join(linkInAllowed, "secret.txt"), [allowedRoot]),
    unauthRe,
  );
  assert.throws(
    () => assertPathAllowed(path.join(linkInAllowed, "nonexistent.txt"), [allowedRoot]),
    unauthRe,
  );
});

test("deletePaths deduplicates paths and omits children covered by parent directories", (t) => {
  const sandbox = createSandbox("fs-dedupe");
  const allowedRoot = path.join(sandbox, "root");
  const sessionDir = path.join(allowedRoot, "session-1");
  const nestedFile = path.join(sessionDir, "nested.txt");
  const standaloneFile = path.join(allowedRoot, "standalone.txt");

  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(nestedFile, "1234567890", "utf8"); // 10 bytes
  fs.writeFileSync(standaloneFile, "abcde", "utf8"); // 5 bytes

  t.after(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  const freed = deletePaths(
    [
      nestedFile,
      sessionDir,
      `${sessionDir}${path.sep}`,
      standaloneFile,
      standaloneFile,
      path.join(allowedRoot, "does-not-exist.txt"),
    ],
    [allowedRoot],
  );

  assert.equal(freed, 15);
  assert.equal(fs.existsSync(sessionDir), false);
  assert.equal(fs.existsSync(standaloneFile), false);
});

test("deletePaths reports accurate freed bytes and throws on partial deletion failure", async (t) => {
  if (process.platform !== "win32") {
    // 仅在 Windows 上可通过占用目录句柄稳定触发 EBUSY，避免跨平台权限差异
    return;
  }

  const sandbox = createSandbox("fs-partial-fail");
  const allowedRoot = path.join(sandbox, "root");
  const removableFile = path.join(allowedRoot, "ok.txt");
  const lockedDir = path.join(allowedRoot, "locked-session");
  const lockedDbPath = path.join(lockedDir, "state.sqlite");

  fs.mkdirSync(lockedDir, { recursive: true });
  fs.writeFileSync(removableFile, "12345", "utf8"); // 5 bytes

  const db = await openSqlite(lockedDbPath, { readonly: false });
  db.exec("CREATE TABLE t (x INT); INSERT INTO t VALUES (1);");

  t.after(() => {
    try {
      db.close();
    } catch {}
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  assert.throws(
    () => deletePaths([removableFile, lockedDir], [allowedRoot]),
    /部分路径删除失败（已释放 5 字节，失败 1 项）|Partial deletion failed \(freed 5 bytes, 1 failed\)/,
  );

  assert.equal(fs.existsSync(removableFile), false);
  assert.equal(fs.existsSync(lockedDbPath), true);
});

test("getPathSize returns 0 for missing paths and sums nested directory sizes", (t) => {
  const sandbox = createSandbox("fs-size");
  const subDir = path.join(sandbox, "a", "b");
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(sandbox, "a", "f1.bin"), Buffer.alloc(12));
  fs.writeFileSync(path.join(subDir, "f2.bin"), Buffer.alloc(30));

  t.after(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  assert.equal(getPathSize(path.join(sandbox, "missing")), 0);
  assert.equal(getPathSize(path.join(sandbox, "a")), 42);
});

test("writeJsonLines atomically replaces target file without leaving temporary files", (t) => {
  const sandbox = createSandbox("fs-jsonl");
  const indexPath = path.join(sandbox, "history.jsonl");

  t.after(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  writeJsonLines(indexPath, [
    { id: "1", text: "first" },
    { id: "2", text: "second" },
  ]);
  assert.deepEqual(readJsonLines(indexPath), [
    { id: "1", text: "first" },
    { id: "2", text: "second" },
  ]);

  writeJsonLines(indexPath, [{ id: "3", text: "replaced" }]);
  assert.deepEqual(readJsonLines(indexPath), [{ id: "3", text: "replaced" }]);

  const filesInDir = fs.readdirSync(sandbox);
  assert.deepEqual(filesInDir, ["history.jsonl"]);

  writeJsonLines(indexPath, []);
  assert.equal(fs.readFileSync(indexPath, "utf8"), "");
});

test("runCommand executes Windows .cmd paths with spaces and ampersands without command injection", async (t) => {
  if (process.platform !== "win32") {
    return;
  }

  const sandbox = createSandbox("fs-cmd");
  const scriptDir = path.join(sandbox, "a & b (test)");
  const cmdFile = path.join(scriptDir, "echo-args.cmd");
  const injectedMarker = path.join(sandbox, "injected.txt");

  fs.mkdirSync(scriptDir, { recursive: true });
  fs.writeFileSync(
    cmdFile,
    [
      "@echo off",
      "setlocal enabledelayedexpansion",
      'set "A1=%~1"',
      'set "A2=%~2"',
      "echo ARG1=!A1!",
      "echo ARG2=!A2!",
      "",
    ].join("\r\n"),
    "utf8",
  );

  t.after(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  const result = await runCommand(cmdFile, [
    "--list-sessions",
    `safe & echo hacked > ${injectedMarker}`,
  ]);

  assert.equal(result.code, 0, `期望退出码为 0，stderr: ${result.stderr}`);
  assert.ok(result.stdout.includes("ARG1=--list-sessions"), `stdout: ${result.stdout}`);
  assert.ok(
    result.stdout.includes(`ARG2=safe & echo hacked > ${injectedMarker}`),
    `stdout: ${result.stdout}`,
  );
  assert.equal(fs.existsSync(injectedMarker), false, "参数中的 & 不应触发命令注入");

  await assert.rejects(
    () => runCommand(cmdFile, ["bad\narg"]),
    /命令参数包含非法控制字符|Command argument contains invalid control characters/,
  );
});
