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

export interface CodexAppServerSession {
  listLoadedThreads(): Promise<string[]>;
  listDescendants(ancestorThreadId: string): Promise<string[]>;
  deleteThread(threadId: string): Promise<{ ok: boolean; error?: string }>;
  close(): void;
}

export interface CodexAppServer {
  isAvailable(): boolean;
  openSession?(): Promise<CodexAppServerSession>;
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

const IDE_EXTENSION_DIRS = [
  ".vscode-server",
  ".vscode-server-insiders",
  ".vscode",
  ".vscode-insiders",
] as const;

const ALL_THREAD_SOURCE_KINDS = [
  "cli",
  "vscode",
  "exec",
  "appServer",
  "subAgent",
  "subAgentReview",
  "subAgentCompact",
  "subAgentThreadSpawn",
  "subAgentOther",
  "unknown",
] as const;

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function getExecutableCandidates(commandName: string): string[] {
  if (process.platform !== "win32") {
    return [commandName];
  }
  if (/\.(exe|cmd|bat)$/i.test(commandName)) {
    return [commandName];
  }
  return [
    `${commandName}.exe`,
    `${commandName}.cmd`,
    `${commandName}.bat`,
    commandName,
  ];
}

function findInPath(commandName: string): string | null {
  const pathEnv = process.env.PATH || "";
  const pathDirs = pathEnv.split(path.delimiter);
  const candidates = getExecutableCandidates(commandName);

  for (const rawDir of pathDirs) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const candidate of candidates) {
      const full = path.join(dir, candidate);
      if (isExistingFile(full)) {
        return full;
      }
    }
  }

  return null;
}

function resolveEnvBinary(rawValue: string | undefined): string | null {
  const value = rawValue?.trim();
  if (!value) return null;

  const isBareCommand =
    !path.isAbsolute(value) && !value.includes("/") && !value.includes("\\");

  if (!isBareCommand) {
    return isExistingFile(value) ? value : null;
  }

  return findInPath(value) ?? (isExistingFile(value) ? value : null);
}

function getIdeBinaryTarget(
  platform: string = process.platform,
  arch: string = process.arch,
): string | null {
  let targetPlatform: string | null = null;
  if (platform === "darwin") {
    targetPlatform = "macos";
  } else if (platform === "win32") {
    targetPlatform = "windows";
  } else if (platform === "linux") {
    targetPlatform = "linux";
  }

  let targetArch: string | null = null;
  if (arch === "x64" || arch === "amd64") {
    targetArch = "x86_64";
  } else if (arch === "arm64" || arch === "aarch64") {
    targetArch = "aarch64";
  }

  if (!targetPlatform || !targetArch) {
    return null;
  }

  return `${targetPlatform}-${targetArch}`;
}

export function findCodexBinary(): string | null {
  const fromEnv =
    resolveEnvBinary(process.env.CODEX_BIN) ??
    resolveEnvBinary(process.env.CODEX_PATH);
  if (fromEnv) {
    return fromEnv;
  }

  const fromPath = findInPath("codex");
  if (fromPath) {
    return fromPath;
  }

  const isWin = process.platform === "win32";
  const binNames = isWin
    ? ["codex.exe", "codex.cmd", "codex.bat", "codex"]
    : ["codex"];

  const home = getHomePath();
  const commonCandidates = isWin
    ? [
        process.env.APPDATA
          ? path.join(process.env.APPDATA, "npm", "codex.cmd")
          : "",
        process.env.LOCALAPPDATA
          ? path.join(
              process.env.LOCALAPPDATA,
              "Programs",
              "codex",
              "codex.exe",
            )
          : "",
        path.join(home, ".bun", "bin", "codex.exe"),
        path.join(home, ".cargo", "bin", "codex.exe"),
      ]
    : [
        "/usr/local/bin/codex",
        path.join(home, ".bun", "bin", "codex"),
        path.join(home, ".cargo", "bin", "codex"),
      ];

  for (const candidate of commonCandidates) {
    if (candidate && isExistingFile(candidate)) {
      return candidate;
    }
  }

  const ideTarget = getIdeBinaryTarget();
  let newestIdeCandidate: { filePath: string; mtimeMs: number } | null = null;

  for (const ideDir of IDE_EXTENSION_DIRS) {
    const extBaseDir = path.join(home, ideDir, "extensions");
    if (!pathExists(extBaseDir)) continue;

    let entries: string[];
    try {
      entries = fs.readdirSync(extBaseDir);
    } catch {
      continue;
    }

    const codexExts = entries.filter(
      (entry) =>
        entry.startsWith("openai.chatgpt-") || entry.startsWith("openai.codex"),
    );

    for (const ext of codexExts) {
      const candidatePaths: string[] = [];
      for (const binName of binNames) {
        if (ideTarget) {
          candidatePaths.push(
            path.join(extBaseDir, ext, "bin", ideTarget, binName),
          );
        }
        candidatePaths.push(path.join(extBaseDir, ext, "bin", binName));
      }

      for (const candidatePath of candidatePaths) {
        try {
          const stat = fs.statSync(candidatePath);
          if (
            stat.isFile() &&
            (!newestIdeCandidate || stat.mtimeMs > newestIdeCandidate.mtimeMs)
          ) {
            newestIdeCandidate = {
              filePath: candidatePath,
              mtimeMs: stat.mtimeMs,
            };
          }
        } catch {
          // ignore missing or unreadable extension binary
        }
      }
    }
  }

  return newestIdeCandidate?.filePath ?? null;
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

function formatRpcError(error: unknown): string {
  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string" &&
    (error as { message: string }).message.trim().length > 0
  ) {
    return (error as { message: string }).message;
  }
  return JSON.stringify(error);
}

interface PendingRequest {
  method: string;
  resolve: (msg: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export async function openCodexAppServerSession(
  codexBin: string,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<CodexAppServerSession> {
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawnCodexAppServer(codexBin, [
      "app-server",
      "--listen",
      "stdio://",
    ]);
  } catch (err) {
    throw new Error(
      t().codex.appServer.launchFailed(
        err instanceof Error ? err.message : String(err),
      ),
    );
  }

  const rl = readline.createInterface({
    input: child.stdout,
    crlfDelay: Infinity,
  });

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

    if (pending.size > 0) {
      failAllPending(
        new Error(formatWithStderr(t().codex.appServer.processEnded)),
      );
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

  const handleProcessExit = (
    code: number | null,
    signal: NodeJS.Signals | null,
  ) => {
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

  const send = (
    method: string,
    params: Record<string, unknown>,
  ): Promise<any> => {
    return new Promise((resolve, reject) => {
      if (fatalError) {
        reject(fatalError);
        return;
      }
      if (cleanedUp || processEnded) {
        reject(new Error(formatWithStderr(t().codex.appServer.processEnded)));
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

  try {
    const initRes = await send("initialize", {
      clientInfo: { name: "agent-session-shed", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    });

    if (initRes?.error) {
      throw new Error(
        formatWithStderr(
          t().codex.appServer.initFailed(JSON.stringify(initRes.error)),
        ),
      );
    }

    try {
      child.stdin.write(
        JSON.stringify({ method: "initialized", params: {} }) + "\n",
      );
    } catch (err) {
      throw new Error(
        formatWithStderr(
          t().codex.appServer.writeFailed(
            err instanceof Error ? err.message : String(err),
          ),
        ),
      );
    }
  } catch (err) {
    cleanup();
    throw err;
  }

  return {
    async listLoadedThreads(): Promise<string[]> {
      const seenIds = new Set<string>();
      const ids: string[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | null = null;

      while (true) {
        const params: Record<string, unknown> = cursor ? { cursor } : {};
        const res = await send("thread/loaded/list", params);
        if (res?.error) {
          throw new Error(
            formatWithStderr(
              `thread/loaded/list: ${formatRpcError(res.error)}`,
            ),
          );
        }

        const data = res?.result?.data;
        if (Array.isArray(data)) {
          for (const item of data) {
            if (typeof item === "string" && item.length > 0) {
              const key = item.toLowerCase();
              if (!seenIds.has(key)) {
                seenIds.add(key);
                ids.push(item);
              }
            }
          }
        }

        const nextCursor =
          typeof res?.result?.nextCursor === "string" &&
          res.result.nextCursor.length > 0
            ? res.result.nextCursor
            : null;
        if (!nextCursor || seenCursors.has(nextCursor)) {
          break;
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }

      return ids;
    },

    async listDescendants(ancestorThreadId: string): Promise<string[]> {
      const seenIds = new Set<string>();
      const ids: string[] = [];

      for (const archived of [false, true]) {
        const seenCursors = new Set<string>();
        let cursor: string | null = null;

        while (true) {
          const res = await send("thread/list", {
            ancestorThreadId,
            archived,
            sourceKinds: [...ALL_THREAD_SOURCE_KINDS],
            useStateDbOnly: true,
            limit: 100,
            cursor,
          });

          if (res?.error) {
            throw new Error(
              formatWithStderr(`thread/list: ${formatRpcError(res.error)}`),
            );
          }

          const data = res?.result?.data;
          if (Array.isArray(data)) {
            for (const entry of data) {
              const id =
                typeof entry === "string"
                  ? entry
                  : entry &&
                      typeof entry === "object" &&
                      typeof (entry as { id?: unknown }).id === "string"
                    ? (entry as { id: string }).id
                    : null;
              if (id && id.length > 0) {
                const key = id.toLowerCase();
                if (!seenIds.has(key)) {
                  seenIds.add(key);
                  ids.push(id);
                }
              }
            }
          }

          const nextCursor =
            typeof res?.result?.nextCursor === "string" &&
            res.result.nextCursor.length > 0
              ? res.result.nextCursor
              : null;
          if (!nextCursor || seenCursors.has(nextCursor)) {
            break;
          }
          seenCursors.add(nextCursor);
          cursor = nextCursor;
        }
      }

      return ids;
    },

    async deleteThread(
      threadId: string,
    ): Promise<{ ok: boolean; error?: string }> {
      const res = await send("thread/delete", { threadId });
      if (res?.error) {
        return {
          ok: false,
          error: formatRpcError(res.error),
        };
      }
      return { ok: true };
    },

    close(): void {
      cleanup();
    },
  };
}

export async function deleteViaCodexAppServer(
  codexBin: string,
  threadIds: string[],
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<CodexAppServerDeleteResult> {
  if (threadIds.length === 0) {
    return { deletedIds: [], failedIds: [] };
  }

  const deletedIds: string[] = [];
  const failedIds: string[] = [];
  const rpcErrors: string[] = [];
  let abortError: string | undefined;
  let session: CodexAppServerSession | null = null;

  try {
    session = await openCodexAppServerSession(codexBin, requestTimeoutMs);

    for (const id of threadIds) {
      const delRes = await session.deleteThread(id);
      if (delRes.ok) {
        deletedIds.push(id);
      } else {
        failedIds.push(id);
        rpcErrors.push(`${id}: ${delRes.error ?? t().common.unknownError}`);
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
    session?.close();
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
  const requestTimeoutMs =
    options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  const resolveBin = (): string | null => {
    if (options.binPath !== undefined) {
      return options.binPath && isExistingFile(options.binPath)
        ? options.binPath
        : null;
    }
    return findCodexBinary();
  };

  return {
    isAvailable(): boolean {
      return resolveBin() !== null;
    },
    async openSession(): Promise<CodexAppServerSession> {
      const bin = resolveBin();
      if (!bin) {
        throw new Error(t().codex.appServer.binNotFound);
      }
      return openCodexAppServerSession(bin, requestTimeoutMs);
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
