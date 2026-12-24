import { t } from "./i18n.ts";

export interface SqliteStatement {
  all(...params: unknown[]): any[];
  run(...params: unknown[]): { changes?: number };
}

export interface SqliteDb {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
  finalizeStatements(): void;
  close(): void;
}

export function isSqliteSupported(): boolean {
  try {
    if (typeof process !== "undefined" && (process.versions as any)?.bun) {
      return true;
    }
    // Node.js 22.5+ 内置 node:sqlite
    const nodeSqlite = (process as any).getBuiltinModule?.("node:sqlite") ?? null;
    if (nodeSqlite?.DatabaseSync) {
      return true;
    }
    // 兜底尝试动态 require
    const req = typeof require !== "undefined" ? require : null;
    if (req) {
      try {
        const mod = req("node:sqlite");
        if (mod?.DatabaseSync) return true;
      } catch {
        // ignore
      }
    }
    return false;
  } catch {
    return false;
  }
}

export async function openSqlite(
  filePath: string,
  options: { readonly?: boolean } = {},
): Promise<SqliteDb> {
  const isBun = typeof process !== "undefined" && Boolean((process.versions as any)?.bun);
  const readonly = options.readonly ?? false;

  if (isBun) {
    // 优先使用 Bun 原生 bun:sqlite（仅捕获模块加载失败，不吞掉真实建库/打开错误）
    type BunSqliteModule = {
      Database: new (path: string, opts?: Record<string, unknown>) => any;
    };
    let bunSqlite: BunSqliteModule | null = null;
    try {
      const bunSqliteSpecifier = "bun:sqlite";
      bunSqlite = (await import(bunSqliteSpecifier)) as BunSqliteModule;
    } catch {
      bunSqlite = null;
    }

    if (bunSqlite) {
      const db = new bunSqlite.Database(
        filePath,
        readonly ? { readonly: true } : { create: true },
      );

      if (!readonly) {
        db.exec("PRAGMA busy_timeout = 5000;");
      }

      const statements: any[] = [];
      const finalizeStatements = () => {
        for (const s of statements) {
          try {
            s.finalize?.();
          } catch {
            // ignore
          }
        }
        statements.length = 0;
      };

      return {
        prepare(sql: string) {
          const stmt = db.prepare(sql);
          statements.push(stmt);
          return {
            all(...params: unknown[]) {
              return stmt.all(...(params as any[]));
            },
            run(...params: unknown[]) {
              return stmt.run(...(params as any[]));
            },
          };
        },
        exec(sql: string) {
          db.exec(sql);
        },
        finalizeStatements,
        close() {
          finalizeStatements();
          try {
            db.close(true);
          } catch {
            db.close();
          }
        },
      };
    }
  }

  // Node.js 22.5+ 路径
  let nodeSqlite: typeof import("node:sqlite");
  try {
    nodeSqlite = await import("node:sqlite");
  } catch (error) {
    throw new Error(
      t().sqlite.loadFailed(
        error instanceof Error ? error.message : String(error),
      ),
    );
  }

  const db = new nodeSqlite.DatabaseSync(filePath, {
    readOnly: readonly,
  });

  if (!readonly) {
    db.exec("PRAGMA busy_timeout = 5000;");
  }

  const statements: any[] = [];
  const finalizeStatements = () => {
    for (const s of statements) {
      try {
        s.finalize?.();
        s.close?.();
      } catch {
        // ignore
      }
    }
    statements.length = 0;
  };

  return {
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      statements.push(stmt);
      return {
        all(...params: unknown[]) {
          return stmt.all(...(params as any[]));
        },
        run(...params: unknown[]) {
          const res = stmt.run(...(params as any[]));
          return {
            changes:
              typeof res?.changes === "bigint"
                ? Number(res.changes)
                : res?.changes,
          };
        },
      };
    },
    exec(sql: string) {
      db.exec(sql);
    },
    finalizeStatements,
    close() {
      finalizeStatements();
      try {
        db.close();
      } catch {
        // ignore
      }
    },
  };
}
