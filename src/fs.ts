import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { t } from "./i18n.ts";

export function getHomePath(...segments: string[]) {
  return path.join(os.homedir(), ...segments);
}

export function pathExists(targetPath: string) {
  return fs.existsSync(targetPath);
}

export function cleanDisplayPath(rawPath: string): string {
  if (!rawPath) return "";
  let p = rawPath.trim();

  if (process.platform === "win32") {
    if (p.startsWith("\\\\?\\UNC\\") || p.startsWith("//?/UNC/")) {
      p = "\\\\" + p.slice(8);
    } else if (
      p.startsWith("\\\\?\\") ||
      p.startsWith("\\\\.\\") ||
      p.startsWith("//?/") ||
      p.startsWith("//./")
    ) {
      p = p.slice(4);
    }

    if (/^[a-z]:/i.test(p)) {
      p = p[0].toUpperCase() + p.slice(1);
    }

    p = path.win32.normalize(p);
    if (p.length > 3 && (p.endsWith("\\") || p.endsWith("/"))) {
      p = p.slice(0, -1);
    }
  } else {
    p = path.normalize(p);
    if (p.length > 1 && p.endsWith("/")) {
      p = p.slice(0, -1);
    }
  }

  return p;
}

export function normalizePath(targetPath: string) {
  const cleaned = cleanDisplayPath(targetPath);
  const resolved = path.resolve(cleaned);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isStrictSubpath(target: string, root: string): boolean {
  if (target === root) return false;
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return target.startsWith(prefix);
}

function resolveRealPath(inputPath: string): string {
  const resolved = path.resolve(cleanDisplayPath(inputPath));
  const pendingSegments: string[] = [];
  let current = resolved;

  while (true) {
    try {
      const realCurrent = fs.realpathSync(current);
      const combined =
        pendingSegments.length > 0
          ? path.join(realCurrent, ...pendingSegments.reverse())
          : realCurrent;
      return normalizePath(combined);
    } catch (err: any) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
        throw err;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return normalizePath(resolved);
      }
      pendingSegments.push(path.basename(current));
      current = parent;
    }
  }
}

function pathOrSymlinkExists(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function assertPathAllowed(targetPath: string, allowedRoots: string[]) {
  if (!targetPath || !targetPath.trim()) {
    throw new Error(t().fs.unauthorizedPath(targetPath));
  }

  const realTarget = resolveRealPath(targetPath);
  const allowed = allowedRoots.some((root) => {
    if (!root || !root.trim()) return false;
    const realRoot = resolveRealPath(root);
    return isStrictSubpath(realTarget, realRoot);
  });

  if (!allowed) {
    throw new Error(t().fs.unauthorizedPath(targetPath));
  }
}

export function getPathSize(targetPath: string): number {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(targetPath);
  } catch {
    return 0;
  }

  if (stat.isSymbolicLink() || stat.isFile() || !stat.isDirectory()) {
    return stat.size;
  }

  let entries: string[];
  try {
    entries = fs.readdirSync(targetPath);
  } catch {
    return 0;
  }

  let total = 0;
  for (const name of entries) {
    total += getPathSize(path.join(targetPath, name));
  }
  return total;
}

export function deletePaths(targetPaths: string[], allowedRoots: string[]) {
  const deduped = new Map<string, string>();
  for (const targetPath of targetPaths) {
    if (!targetPath || !targetPath.trim()) continue;
    const normalized = normalizePath(targetPath);
    if (!deduped.has(normalized)) {
      deduped.set(normalized, targetPath);
    }
  }

  const sorted = [...deduped.entries()].sort((a, b) => a[0].length - b[0].length);
  const pruned: Array<{ normalized: string; raw: string }> = [];
  for (const [normalized, raw] of sorted) {
    const coveredByParent = pruned.some((parent) =>
      isStrictSubpath(normalized, parent.normalized),
    );
    if (!coveredByParent) {
      pruned.push({ normalized, raw });
    }
  }

  const existingTargets = pruned.filter((entry) => pathOrSymlinkExists(entry.raw));
  for (const entry of existingTargets) {
    assertPathAllowed(entry.raw, allowedRoots);
  }

  let totalFreed = 0;
  const failures: Array<{ path: string; reason: string }> = [];

  for (const entry of existingTargets) {
    if (!pathOrSymlinkExists(entry.raw)) continue;
    const size = getPathSize(entry.raw);
    try {
      fs.rmSync(entry.raw, { recursive: true, force: true });
      totalFreed += size;
    } catch (error) {
      failures.push({
        path: entry.raw,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (failures.length > 0) {
    const summary = failures.map((f) => `${f.path} (${f.reason})`).join("; ");
    throw new Error(
      t().fs.partialDeleteFailed(totalFreed, failures.length, summary),
    );
  }

  return totalFreed;
}

export function listFilesRecursive(baseDir: string, predicate?: (file: string) => boolean) {
  if (!pathExists(baseDir)) return [];

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const files: string[] = [];

  for (const entry of entries) {
    const fullPath = path.join(baseDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFilesRecursive(fullPath, predicate));
      continue;
    }
    if (!predicate || predicate(fullPath)) {
      files.push(fullPath);
    }
  }

  return files;
}

export function readJsonLines<T = unknown>(filePath: string): T[] {
  if (!pathExists(filePath)) return [];
  const content = fs.readFileSync(filePath, "utf8");

  return content
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as T];
      } catch {
        return [];
      }
    });
}

export function writeJsonLines(filePath: string, rows: unknown[]) {
  const content = rows.map((row) => JSON.stringify(row)).join("\n");
  const payload = content ? `${content}\n` : "";
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tempPath = path.join(
    dir,
    `.${base}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`,
  );

  try {
    fs.writeFileSync(tempPath, payload, "utf8");
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw error;
  }
}

export function readTextFile(filePath: string) {
  return fs.readFileSync(filePath, "utf8");
}

function resolveWindowsCommand(command: string): string | null {
  if (path.isAbsolute(command) || command.includes("\\") || command.includes("/")) {
    return pathExists(command) ? command : null;
  }
  const result = spawnSync("where.exe", [command], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  if (result.status !== 0 || !result.stdout) return null;
  const lines = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return (
    lines.find((line) => /\.exe$/i.test(line)) ??
    lines.find((line) => /\.(cmd|bat)$/i.test(line)) ??
    lines[0] ??
    null
  );
}

function escapeCmdArg(arg: string): string {
  if (/[\r\n\0]/.test(arg)) {
    throw new Error(t().fs.invalidControlChars);
  }
  return `"${arg.replace(/"/g, '""')}"`;
}

export async function runCommand(
  command: string,
  args: string[],
  options: { cwd?: string } = {},
) {
  let execCommand = command;
  let execArgs = args;
  let windowsVerbatimArguments = false;

  if (process.platform === "win32") {
    const resolved = resolveWindowsCommand(command) ?? command;
    if (/\.(cmd|bat)$/i.test(resolved)) {
      const cmdLine = [escapeCmdArg(resolved), ...args.map(escapeCmdArg)].join(" ");
      execCommand = process.env.ComSpec || "cmd.exe";
      execArgs = ["/d", "/s", "/c", `"${cmdLine}"`];
      windowsVerbatimArguments = true;
    } else {
      execCommand = resolved;
    }
  }

  return await new Promise<{ code: number; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(execCommand, execArgs, {
        cwd: options.cwd,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments,
      });

      let stdout = "";
      let stderr = "";

      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });

      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });

      child.on("error", reject);
      child.on("close", (code) => {
        resolve({
          code: code ?? 0,
          stdout,
          stderr,
        });
      });
    },
  );
}

export function isCommandAvailable(command: string) {
  if (!command || !command.trim()) return false;
  const checker = process.platform === "win32" ? "where.exe" : "which";
  const result = spawnSync(checker, [command], {
    stdio: "ignore",
    windowsHide: true,
  });
  return result.status === 0;
}

export function openDirectory(targetPath: string) {
  const absolutePath = path.resolve(targetPath);

  const [command, args] =
    process.platform === "darwin"
      ? ["open", [path.posix.normalize(absolutePath)]]
      : process.platform === "win32"
        ? ["explorer.exe", [path.win32.normalize(absolutePath)]]
        : ["xdg-open", [path.posix.normalize(absolutePath)]];

  const child = spawn(command, args, {
    detached: true,
    stdio: "ignore",
  });

  child.unref();
}
