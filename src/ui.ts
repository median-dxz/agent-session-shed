import readline from "node:readline";
import {
  centerVisual,
  formatDate,
  formatFreedSpace,
  formatSize,
  padEndVisual,
  padPreview,
  padStartVisual,
  stringWidth,
  truncateVisual,
} from "./format.ts";
import type {
  AgentManager,
  AgentProject,
  AvailabilityResult,
  ConversationItem,
  DeletePlan,
  MaintenanceImpact,
  MaintenanceItemDetail,
  MaintenancePlan,
  ProjectMaintenanceEntry,
} from "./types.ts";
import { clearScreen, colors, printDivider, tint } from "./visuals.ts";

export interface TableColumn<T> {
  key?: string;
  header?: string;
  width?: number;
  align?: "left" | "right" | "center";
  render: (item: T, index: number) => string;
}

export interface ConversationColumn extends TableColumn<ConversationItem> {
  key: string;
  header: string;
}

export type MaintenanceTargetColumn = TableColumn<ProjectMaintenanceEntry>;

export interface ManagerSelection {
  manager: AgentManager;
  availability: AvailabilityResult;
}

export interface ConversationBadge {
  label: string;
  color: Parameters<typeof tint>[0];
}

export const ASK_OPEN = "__OPEN_DATA_DIR__";
export const ASK_BACK = "__GO_BACK__";

export class AgentCliInterruptedError extends Error {
  constructor() {
    super("AgentCLI interrupted");
    this.name = "AgentCliInterruptedError";
  }
}

export function formatMaintenanceImpact(impact: MaintenanceImpact): string {
  if (impact.kind === "count") {
    return `${impact.totalCount} 条记录`;
  }
  return formatFreedSpace(impact.totalBytes);
}

function readSingleKey(): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    const stdin = process.stdin;
    if (stdin.readableEnded || stdin.destroyed) {
      resolve(null);
      return;
    }

    const wasRaw = Boolean(stdin.isRaw);
    let settled = false;

    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      stdin.off("data", onData);
      stdin.off("end", onEof);
      stdin.off("close", onEof);
      if (stdin.isTTY) {
        stdin.setRawMode(wasRaw);
      }
      stdin.pause();
      resolve(value);
    };

    const onData = (buffer: Buffer | string) => {
      finish(typeof buffer === "string" ? buffer : buffer.toString("utf8"));
    };
    const onEof = () => finish(null);

    if (stdin.isTTY) {
      stdin.setRawMode(true);
    }

    stdin.once("data", onData);
    stdin.once("end", onEof);
    stdin.once("close", onEof);
    stdin.resume();
  });
}

export async function selectManager(managers: ManagerSelection[]) {
  if (managers.length === 0) return null;

  let selectedIndex = 0;

  const render = () => {
    clearScreen();
    console.log(`${colors.bold(colors.cyan("多 Agent 会话管理器"))}\n`);

    managers.forEach(({ manager, availability }, index) => {
      const pointer = index === selectedIndex ? colors.cyan("❯") : " ";
      const status = availability.ok
        ? colors.green("可用")
        : colors.red(`不可用: ${availability.reason ?? "未知原因"}`);
      const label =
        index === selectedIndex
          ? colors.bold(colors.bgCyan(colors.black(` ${manager.label} `)))
          : colors.bold(manager.label);

      console.log(`${pointer} ${label}`);
      console.log(`    状态: ${status}`);
      console.log(`    根目录: ${colors.gray(manager.rootPath)}`);
      console.log("");
    });

    console.log(
      `${colors.gray("Tab/Shift+Tab 切换，Enter 进入，Ctrl+O 打开，q 退出")}`,
    );
  };

  render();

  while (true) {
    const key = await readSingleKey();
    if (key === null) return null;

    if (key === "\t") {
      selectedIndex = (selectedIndex + 1) % managers.length;
      render();
      continue;
    }

    if (key === "\u001b[Z") {
      selectedIndex = (selectedIndex - 1 + managers.length) % managers.length;
      render();
      continue;
    }

    if (key === "\u000f") {
      return { action: "open", selection: managers[selectedIndex] } as const;
    }

    if (key === "\r" || key === "\n") {
      return { action: "enter", selection: managers[selectedIndex] } as const;
    }

    if (key === "\u0003") {
      throw new AgentCliInterruptedError();
    }

    if (key === "q" || key === "Q") {
      return null;
    }
  }
}

export async function ask(question: string, footer?: string) {
  const stdin = process.stdin;
  if (stdin.readableEnded || stdin.destroyed) {
    return "";
  }

  readline.emitKeypressEvents(stdin);

  return await new Promise<string>((resolve, reject) => {
    const wasRaw = Boolean(stdin.isRaw);
    let buffer = "";
    let settled = false;

    if (stdin.isTTY) {
      stdin.setRawMode(true);
    }

    process.stdout.write(question);

    if (footer) {
      process.stdout.write("\x1b[s");
      process.stdout.write("\n\n" + footer);
      process.stdout.write("\x1b[u");
    }

    const finish = (value: string, error?: Error) => {
      if (settled) return;
      settled = true;
      stdin.off("keypress", onKeypress);
      stdin.off("end", onEof);
      stdin.off("close", onEof);
      if (stdin.isTTY) {
        stdin.setRawMode(wasRaw);
      }
      stdin.pause();
      if (footer) {
        process.stdout.write("\n\n" + footer + "\n");
      } else {
        process.stdout.write("\n");
      }
      if (error) reject(error);
      else resolve(value);
    };

    const onEof = () => {
      finish(buffer);
    };

    const onKeypress = (chunk: string, key?: readline.Key) => {
      if (key?.ctrl && key.name === "c") {
        finish("", new AgentCliInterruptedError());
        return;
      }

      if (key?.ctrl && key.name === "o") {
        finish(ASK_OPEN);
        return;
      }

      if (key?.name === "return" || key?.name === "enter") {
        finish(buffer);
        return;
      }

      if (key?.name === "backspace") {
        if (buffer.length === 0) {
          finish(ASK_BACK);
          return;
        }

        const chars = Array.from(buffer);
        const removed = chars.pop() ?? "";
        buffer = chars.join("");
        const removedWidth = stringWidth(removed);
        if (removedWidth > 0) {
          process.stdout.write(
            "\b".repeat(removedWidth) +
              " ".repeat(removedWidth) +
              "\b".repeat(removedWidth),
          );
        }
        return;
      }

      if (key?.name === "escape") {
        finish(ASK_BACK);
        return;
      }

      if (chunk && !key?.ctrl && !key?.meta) {
        buffer += chunk;
        process.stdout.write(chunk);
      }
    };

    stdin.on("keypress", onKeypress);
    stdin.once("end", onEof);
    stdin.once("close", onEof);
    stdin.resume();
  });
}

export function parseSelection(input: string, total: number) {
  if (total <= 0) return [];

  const normalized = input.trim().toLowerCase();
  if (normalized === "all") {
    return Array.from({ length: total }, (_, index) => index);
  }

  const indices = new Set<number>();
  for (const part of input.split(/[\s,]+/)) {
    if (!part) continue;
    const range = part.match(/^(\d+)-(\d+)$/);
    if (range) {
      const rawStart = Number.parseInt(range[1], 10) - 1;
      const rawEnd = Number.parseInt(range[2], 10) - 1;
      if (rawStart > rawEnd || rawEnd < 0 || rawStart >= total) continue;
      const start = Math.max(0, rawStart);
      const end = Math.min(total - 1, rawEnd);
      for (let index = start; index <= end; index += 1) {
        indices.add(index);
      }
      continue;
    }

    if (!/^\d+$/.test(part)) continue;
    const index = Number.parseInt(part, 10) - 1;
    if (index >= 0 && index < total) {
      indices.add(index);
    }
  }

  return [...indices].sort((left, right) => left - right);
}

export interface TableOptions<T> {
  title?: string;
  subtitle?: string;
  clear?: boolean;
  minWidth?: number;
  columns: TableColumn<T>[];
}

function formatCell(
  text: string,
  width: number,
  align: "left" | "right" | "center" = "left",
): string {
  if (align === "right") return padStartVisual(text, width);
  if (align === "center") return centerVisual(text, width);
  return padEndVisual(text, width);
}

export function printTable<T>(items: T[], options: TableOptions<T>) {
  if (options.clear) {
    clearScreen();
  }

  if (options.title) {
    const subtitleText = options.subtitle ? `  ${options.subtitle}` : "";
    console.log(`\n${options.title}${subtitleText}`);
  }

  const columnsWithWidth = options.columns.map((col) => {
    const cells = items.map((item, index) => col.render(item, index));
    const headerWidth = col.header ? stringWidth(col.header) : 0;
    const maxContentWidth = cells.reduce(
      (max, cell) => Math.max(max, stringWidth(cell)),
      0,
    );
    const width = col.width ?? Math.max(headerWidth, maxContentWidth, 1);
    return { col, cells, width };
  });

  const totalColsWidth = columnsWithWidth.reduce((sum, c) => sum + c.width, 0);
  const gapWidth = Math.max(0, (columnsWithWidth.length - 1) * 2);
  const tableWidth = Math.max(options.minWidth ?? 0, totalColsWidth + gapWidth);

  printDivider(tableWidth);

  const hasHeader = options.columns.some((col) => Boolean(col.header));
  if (hasHeader) {
    const headerCells = columnsWithWidth.map(({ col, width }) => {
      const headerText = col.header ?? "";
      return formatCell(headerText, width, col.align ?? "left");
    });
    console.log(headerCells.map((h) => colors.gray(h)).join("  "));
    printDivider(tableWidth);
  }

  items.forEach((_, rowIndex) => {
    const rowCells = columnsWithWidth.map(({ col, cells, width }) => {
      const cellText = cells[rowIndex];
      return formatCell(cellText, width, col.align ?? "left");
    });
    console.log(rowCells.join("  "));
  });

  printDivider(tableWidth);
}

export function printProjects(manager: AgentManager, projects: AgentProject[]) {
  const indexDigits = Math.max(2, String(projects.length).length);

  const columns: TableColumn<AgentProject>[] = [
    {
      render: (p, index) =>
        `  ${tint("cyan", `[${String(index + 1).padStart(indexDigits)}]`)} ${colors.bold(padEndVisual(truncateVisual(p.name, 28), 28))}`,
    },
    {
      align: "right",
      render: (p) =>
        p.conversationCount == null
          ? colors.gray("未知条目")
          : `${String(p.conversationCount).padStart(4)} 个条目`,
    },
    {
      align: "right",
      render: (p) => tint("yellow", formatSize(p.totalSizeBytes).padStart(6)),
    },
    {
      render: (p) =>
        colors.gray(p.isVirtual || !p.rootPath ? "(虚拟分组)" : p.rootPath),
    },
  ];

  printTable(projects, {
    clear: false,
    title: `${colors.bold(colors.cyan(manager.label))} ${colors.bold("项目列表")}`,
    columns,
  });
}

export function getConversationBadge(item: ConversationItem): ConversationBadge {
  if (item.integrity === "missing-file") {
    return { label: "文件缺失", color: "red" };
  }
  if (item.lineage?.hasLiveChildren) {
    return { label: "子分支保护", color: "yellow" };
  }
  if (item.lineage?.parent?.isOrphan) {
    return { label: "孤儿子会话", color: "magenta" };
  }
  if (item.lifecycle === "archived") {
    return {
      label: item.origin === "subagent" ? "归档子会话" : "已归档",
      color: "yellow",
    };
  }
  if (item.origin === "guardian") {
    return { label: "Guardian", color: "cyan" };
  }
  if (item.origin === "cli-exec") {
    return { label: "CLI Exec", color: "blue" };
  }
  if (item.origin === "subagent") {
    return { label: "子会话", color: "cyan" };
  }
  return { label: "活跃", color: "green" };
}

export const DEFAULT_PARENT_COLUMN: ConversationColumn = {
  key: "parent",
  header: "父会话",
  width: 18,
  render: (item) => {
    const parent = item.lineage?.parent;
    if (!parent) return colors.gray(centerVisual("-", 18));
    const titleText = parent.title || parent.id.slice(0, 8);
    const text = parent.isOrphan ? `${parent.id.slice(0, 8)} (已删除)` : titleText;
    const truncated = padEndVisual(truncateVisual(text, 18), 18);
    return parent.isOrphan ? tint("magenta", truncated) : tint("gray", truncated);
  },
};

export function printConversations(
  project: AgentProject,
  items: ConversationItem[],
  extraColumns?: ConversationColumn[],
) {
  const activeExtraColumns =
    extraColumns ??
    (items.some((item) => item.lineage?.parent) ? [DEFAULT_PARENT_COLUMN] : []);

  const indexDigits = Math.max(2, String(items.length).length);
  const indexColWidth = Math.max(6, indexDigits + 4);

  const maxBadgeWidth = items.reduce(
    (max, item) =>
      Math.max(max, stringWidth(`[${getConversationBadge(item).label}]`)),
    8,
  );
  const statusWidth = Math.max(10, maxBadgeWidth + 2);
  const titleWidth = activeExtraColumns.length > 0 ? 38 : 48;

  const columns: TableColumn<ConversationItem>[] = [
    {
      header: "  序号",
      width: indexColWidth,
      render: (_, index) =>
        `  ${tint("cyan", `[${String(index + 1).padStart(indexDigits)}]`)}`,
    },
    {
      header: "状态",
      width: statusWidth,
      render: (item) => {
        const badge = getConversationBadge(item);
        return tint(badge.color, padEndVisual(`[${badge.label}]`, statusWidth));
      },
    },
    {
      header: "更新时间",
      width: 19,
      render: (item) => colors.gray(padEndVisual(formatDate(item.updatedAt), 19)),
    },
    {
      header: "  大小",
      width: 6,
      align: "right",
      render: (item) => tint("yellow", formatSize(item.sizeBytes).padStart(6)),
    },
    {
      header: "会话标题 / 预览",
      width: titleWidth,
      render: (item) => padPreview(item.preview || item.title, titleWidth),
    },
    ...activeExtraColumns.map((col) => ({
      key: col.key,
      header: col.header,
      width: col.width ?? 18,
      align: col.align,
      render: (item: ConversationItem, index: number) => col.render(item, index),
    })),
  ];

  printTable(items, {
    clear: true,
    title: `${colors.bold(colors.cyan("项目"))}: ${colors.bold(project.name)}`,
    subtitle: colors.gray(`(共 ${items.length} 个条目)`),
    minWidth: 96,
    columns,
  });
}

export function printEmptyProject(project: AgentProject) {
  clearScreen();
  console.log(
    `\n${colors.bold(colors.cyan("项目"))}: ${colors.bold(project.name)}  ${colors.gray("(共 0 个条目)")}`,
  );
  printDivider();
  console.log(`  ${colors.gray("当前没有可管理条目")}`);
  printDivider();
}

export function printConversationPreview(
  items: ConversationItem[],
  plan: DeletePlan,
) {
  clearScreen();
  console.log("\n将删除以下条目:");
  const indexDigits = Math.max(1, String(items.length).length);

  items.forEach((item, index) => {
    const badge = getConversationBadge(item);
    const parent = item.lineage?.parent;

    let parentNote = "";
    if (parent) {
      const parentTitle = parent.isOrphan
        ? `${parent.id.slice(0, 8)} (已删除)`
        : parent.title || parent.id.slice(0, 8);
      parentNote = ` ${colors.gray(`(父会话: ${parentTitle})`)}`;
    }
    const displayText = truncateVisual(item.title || item.preview || item.id, 70);
    console.log(
      `  ${tint("cyan", String(index + 1).padStart(indexDigits))}. ${tint(badge.color, `[${badge.label}]`)} ${displayText}${parentNote}`,
    );
  });

  printDivider();
  console.log(`  选中条目:     ${plan.selectedIds.length} 个`);
  if (plan.cascadeCount > 0) {
    console.log(`  级联子会话:   ${tint("yellow", `+${plan.cascadeCount} 个`)}`);
  }
  console.log(
    `  预计释放空间: ${tint("yellow", formatFreedSpace(plan.estimatedFreedBytes))}`,
  );

  if (plan.warnings.length > 0) {
    console.log("");
    for (const warning of plan.warnings) {
      if (warning.severity === "warn") {
        console.log(`  ${tint("yellow", `⚠️  ${warning.message}`)}`);
      } else {
        console.log(`  ${tint("cyan", `ℹ️  ${warning.message}`)}`);
      }
    }
  }
  printDivider();
}

export function printMaintenanceMenu(
  manager: AgentManager,
  plans: MaintenancePlan[],
) {
  clearScreen();
  console.log(
    `\n${colors.bold(colors.cyan(manager.label))} ${colors.bold("快捷清理动作列表")}`,
  );
  printDivider();

  const indexDigits = Math.max(1, String(plans.length).length);
  const maxLabelWidth = Math.max(
    18,
    ...plans.map((plan) => stringWidth(truncateVisual(plan.label, 30))),
  );

  plans.forEach((plan, index) => {
    const labelText = padEndVisual(truncateVisual(plan.label, 30), maxLabelWidth);
    const impactText = tint(
      "yellow",
      padStartVisual(formatMaintenanceImpact(plan.impact), 10),
    );
    console.log(
      `  ${tint("cyan", `[${String(index + 1).padStart(indexDigits)}]`)} ${colors.bold(labelText)}    ${impactText}`,
    );
    if (plan.description) {
      console.log(`       ${colors.gray(truncateVisual(plan.description, 72))}`);
    }
  });

  printDivider();
}

export function printMaintenancePreviewItems(
  title: string,
  items: MaintenanceItemDetail[],
  maxShow = 10,
) {
  console.log(`\n${colors.bold(colors.cyan(title))} — 将清理以下 ${items.length} 个条目:`);
  printDivider();
  const showCount = Math.min(items.length, maxShow);
  const indexDigits = Math.max(1, String(showCount).length);
  for (let i = 0; i < showCount; i += 1) {
    const item = items[i];
    const dateStr = item.updatedAt ? `  ${colors.gray(formatDate(item.updatedAt))}` : "";
    console.log(
      `  ${tint("cyan", `[${String(i + 1).padStart(indexDigits)}]`)} ${colors.bold(truncateVisual(item.id, 48))}  ${tint("yellow", padStartVisual(formatSize(item.sizeBytes), 8))}${dateStr}`,
    );
  }
  if (items.length > showCount) {
    console.log(
      `  ${colors.gray(`... 以及另外 ${items.length - showCount} 个条目`)}`,
    );
  }
  printDivider();
}

export function printProjectMaintenanceTargets(
  title: string,
  targets: ProjectMaintenanceEntry[],
  customColumns?: MaintenanceTargetColumn[],
) {
  const indexDigits = Math.max(1, String(targets.length).length);

  const columns: TableColumn<ProjectMaintenanceEntry>[] = [
    {
      render: (t, index) =>
        `  ${tint("cyan", `[${String(index + 1).padStart(indexDigits)}]`)} ${colors.bold(truncateVisual(t.projectName, 36))}`,
    },
    ...(customColumns ?? [
      {
        align: "right" as const,
        render: (t: ProjectMaintenanceEntry) =>
          tint("yellow", formatMaintenanceImpact(t.impact)),
      },
    ]),
  ];

  printTable(targets, {
    clear: true,
    title: colors.bold(colors.cyan(title)),
    columns,
  });
}

export function printBatchMaintenanceSummary(
  label: string,
  projectCount: number,
  impactText: string,
) {
  clearScreen();
  console.log(`\n${colors.bold(colors.cyan(`批量 ${label}`))}`);
  printDivider();
  console.log(`  选定项目数: ${projectCount} 个`);
  console.log(`  预计处理:   ${impactText}`);
  printDivider();
}
