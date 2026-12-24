import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { getHomePath, pathExists } from "../../fs.ts";
import { t } from "../../i18n.ts";

export interface CodexAppServerDeleteResult {
  deletedIds: string[];
  failedIds: string[];
  error?: string;
}

export interface CodexAppServer {
  isAvailable(): boolean;
  deleteThreads(ids: string[]): Promise<CodexAppServerDeleteResult>;
}

export interface CodexAppServerOptions {
  /** 显式指定 codex 可执行文件路径；传 null 表示强制禁用 */
  binPath?: string | null;
  /** 单次 JSON-RPC 请求超时毫秒数，默认 10000ms */
  requestTimeoutMs?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MAX_STDERR_CHARS = 2048;

export function findCodexBinary(): string | null {
  if (process.env.CODEX_PATH && pathExists(process.env.CODEX_PATH)) {
    return process.env.CODEX_PATH;
  }

  const isWin = process.platform === "win32";
  const binNames = isWin ? ["codex.cmd", "codex.exe", "codex"] : ["codex"];

  const pathEnv = process.env.PATH || "";
  const pathDirs = pathEnv.split(path.delimiter);
  for (const dir of pathDirs) {
    if (!dir) continue;
    for (const binName of binNames) {
      const full = path.join(dir, binName);
      if (pathExists(full)) {
        return full;
      }
    }
  }

  const home = getHomePath();
  const commonCandidates = isWin
    ? [
        path.join(process.env.APPDATA || "", "npm", "codex.cmd"),
        path.join(
          process.env.LOCALAPPDATA || "",
          "Programs",
          "codex",
          "codex.exe",
        ),
        path.join(home, ".bun", "bin", "codex.exe"),
        path.join(home, ".cargo", "bin", "codex.exe"),
      ]
    : [
        "/usr/local/bin/codex",
        path.join(home, ".bun", "bin", "codex"),
        path.join(home, ".cargo", "bin", "codex"),
      ];

  for (const candidate of commonCandidates) {
    if (candidate && pathExists(candidate)) {
      return candidate;
    }
  }

  const vscodeExtDir = path.join(home, ".vscode", "extensions");
  if (pathExists(vscodeExtDir)) {
    try {
      const entries = fs.readdirSync(vscodeExtDir);
      const codexExts = entries.filter((e) => e.startsWith("openai.codex"));
      for (const ext of codexExts) {
        for (const binName of binNames) {
          const extBin = path.join(vscodeExtDir, ext, "bin", binName);
          if (pathExists(extBin)) {
            return extBin;
          }
        }
      }
    } catch {
      // ignore unreadable extension directory
    }
  }

  return null;
}

function quoteCmdArg(arg: string): string {
  return `"${arg.replace(/"/g, '""')}"`;
}

function spawnCodexAppServer(
  codexBin: string,
  args: string[],
): ChildProcessWithoutNullStreams {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(codexBin)) {
    const comspec = process.env.ComSpec || "cmd.exe";
    // cmd /d /s /c 会剥离最外层一对双引号，保留内部对含空格路径与参数的引号
    const commandLine = `"${[codexBin, ...args].map(quoteCmdArg).join(" ")}"`;
    return spawn(comspec, ["/d", "/s", "/c", commandLine], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
  }

  return spawn(codexBin, args, {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

interface PendingRequest {
  method: string;
  resolve: (msg: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export async function deleteViaCodexAppServer(
  codexBin: string,
  threadIds: string[],
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<CodexAppServerDeleteResult> {
  if (threadIds.length === 0) {
    return { deletedIds: [], failedIds: [] };
  }

  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawnCodexAppServer(codexBin, [
      "app-server",
      "--listen",
      "stdio://",
    ]);
  } catch (err) {
    return {
      deletedIds: [],
      failedIds: [...threadIds],
      error: t().codex.appServer.launchFailed(
        err instanceof Error ? err.message : String(err),
      ),
    };
  }

  const rl = readline.createInterface({
    input: child.stdout,
    crlfDelay: Infinity,
  });

  const deletedIds: string[] = [];
  const failedIds: string[] = [];
  const rpcErrors: string[] = [];
  const pending = new Map<number, PendingRequest>();

  let reqId = 1;
  let stderrText = "";
  let processEnded = false;
  let fatalError: Error | null = null;
  let cleanedUp = false;

  const formatWithStderr = (message: string) => {
    const trimmedStderr = stderrText.trim();
    return trimmedStderr ? `${message} (stderr: ${trimmedStderr})` : message;
  };

  const failAllPending = (err: Error) => {
    if (!fatalError) {
      fatalError = err;
    }
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(err);
    }
  };

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;

    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      pending.delete(id);
    }

    try {
      rl.close();
    } catch {
      // ignore
    }

    try {
      if (!child.stdin.destroyed) {
        child.stdin.end();
      }
    } catch {
      // ignore
    }

    if (!processEnded && !child.killed) {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
  };

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    if (stderrText.length >= MAX_STDERR_CHARS) return;
    const remaining = MAX_STDERR_CHARS - stderrText.length;
    stderrText += chunk.slice(0, remaining);
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    try {
      const msg = JSON.parse(trimmed);
      if (typeof msg.id === "number" && pending.has(msg.id)) {
        const entry = pending.get(msg.id)!;
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    } catch {
      // ignore non-JSON log lines on stdout
    }
  });

  child.on("error", (err) => {
    processEnded = true;
    failAllPending(
      new Error(formatWithStderr(t().codex.appServer.processError(err.message))),
    );
  });

  child.stdin.on("error", (err) => {
    failAllPending(
      new Error(formatWithStderr(t().codex.appServer.stdinError(err.message))),
    );
  });

  const handleProcessExit = (code: number | null, signal: NodeJS.Signals | null) => {
    processEnded = true;
    if (pending.size > 0) {
      const msg =
        signal != null
          ? t().codex.appServer.exitedEarlySignal(signal)
          : t().codex.appServer.exitedEarlyCode(code ?? "unknown");
      failAllPending(new Error(formatWithStderr(msg)));
    }
  };

  child.on("exit", handleProcessExit);
  child.on("close", handleProcessExit);

  const send = (method: string, params: Record<string, unknown>): Promise<any> => {
    return new Promise((resolve, reject) => {
      if (fatalError) {
        reject(fatalError);
        return;
      }
      if (processEnded) {
        reject(
          new Error(formatWithStderr(t().codex.appServer.processEnded)),
        );
        return;
      }

      const id = reqId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new Error(
            formatWithStderr(
              t().codex.appServer.timeout(requestTimeoutMs, method),
            ),
          ),
        );
      }, requestTimeoutMs);

      pending.set(id, { method, resolve, reject, timer });

      try {
        child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(
          new Error(
            formatWithStderr(
              t().codex.appServer.writeFailed(
                err instanceof Error ? err.message : String(err),
              ),
            ),
          ),
        );
      }
    });
  };

  let abortError: string | undefined;

  try {
    const initRes = await send("initialize", {
      clientInfo: { name: "agentcli-cleaner", version: "1.0.0" },
    });

    if (initRes?.error) {
      throw new Error(
        formatWithStderr(
          t().codex.appServer.initFailed(JSON.stringify(initRes.error)),
        ),
      );
    }

    child.stdin.write(
      JSON.stringify({ method: "initialized", params: {} }) + "\n",
    );

    for (const id of threadIds) {
      const delRes = await send("thread/delete", { threadId: id });
      if (delRes?.error) {
        failedIds.push(id);
        rpcErrors.push(
          `${id}: ${typeof delRes.error?.message === "string" ? delRes.error.message : JSON.stringify(delRes.error)}`,
        );
      } else {
        deletedIds.push(id);
      }
    }
  } catch (err) {
    abortError = err instanceof Error ? err.message : String(err);
    const handled = new Set([...deletedIds, ...failedIds]);
    for (const id of threadIds) {
      if (!handled.has(id)) {
        failedIds.push(id);
      }
    }
  } finally {
    cleanup();
  }

  const error =
    abortError ??
    (rpcErrors.length > 0 ? rpcErrors.slice(0, 3).join("; ") : undefined);

  return {
    deletedIds,
    failedIds,
    ...(error ? { error } : {}),
  };
}

export function createCodexAppServer(
  options: CodexAppServerOptions = {},
): CodexAppServer {
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  const resolveBin = (): string | null => {
    if (options.binPath !== undefined) {
      return options.binPath && pathExists(options.binPath)
        ? options.binPath
        : null;
    }
    return findCodexBinary();
  };

  return {
    isAvailable(): boolean {
      return resolveBin() !== null;
    },
    async deleteThreads(ids: string[]): Promise<CodexAppServerDeleteResult> {
      if (ids.length === 0) {
        return { deletedIds: [], failedIds: [] };
      }
      const bin = resolveBin();
      if (!bin) {
        return {
          deletedIds: [],
          failedIds: [...ids],
          error: t().codex.appServer.binNotFound,
        };
      }
      return deleteViaCodexAppServer(bin, ids, requestTimeoutMs);
    },
  };
}
