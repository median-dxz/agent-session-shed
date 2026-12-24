import { createClaudeManager } from "./managers/claude.ts";
import { createCodexManager } from "./managers/codex/index.ts";
import { createAntigravityManager } from "./managers/antigravity.ts";
import { createAntigravityCliManager } from "./managers/antigravity-cli.ts";
import { openDirectory } from "./fs.ts";
import { formatFreedSpace } from "./format.ts";
import type {
  AgentManager,
  AgentProject,
  CleanupResult,
  ConversationItem,
  GlobalMaintenancePlan,
  MaintenanceImpact,
  MaintenancePlan,
  ProjectMaintenanceEntry,
  ProjectMaintenancePlan,
} from "./types.ts";
import {
  ASK_BACK,
  ASK_OPEN,
  AgentCliInterruptedError,
  ask,
  formatMaintenanceImpact,
  parseSelection,
  printBatchMaintenanceSummary,
  printConversationPreview,
  printConversations,
  printEmptyProject,
  printMaintenanceMenu,
  printMaintenancePreviewItems,
  printProjectMaintenanceTargets,
  printProjects,
  selectManager,
} from "./ui.ts";
import {
  clearScreen,
  createSpinner,
  formatTitle,
  logger,
  pauseThenClear,
  sleep,
} from "./visuals.ts";

function createManagers(): AgentManager[] {
  return [
    createClaudeManager(),
    createAntigravityManager(),
    createAntigravityCliManager(),
    createCodexManager(),
  ];
}

function getImpactLabel(impact: MaintenanceImpact): string {
  return impact.kind === "count" ? "预计处理条目" : "预计释放空间";
}

function hasImpact(impact: MaintenanceImpact): boolean {
  return impact.kind === "bytes" ? impact.totalBytes > 0 : impact.totalCount > 0;
}

function aggregateEntryImpact(
  entries: ProjectMaintenanceEntry[],
): MaintenanceImpact {
  if (entries.every((entry) => entry.impact.kind === "count")) {
    return {
      kind: "count",
      totalCount: entries.reduce(
        (sum, entry) =>
          sum + (entry.impact.kind === "count" ? entry.impact.totalCount : 0),
        0,
      ),
    };
  }

  return {
    kind: "bytes",
    totalBytes: entries.reduce(
      (sum, entry) =>
        sum + (entry.impact.kind === "bytes" ? entry.impact.totalBytes : 0),
      0,
    ),
  };
}

async function confirmCleanup(
  summary: string,
  impactLabel: string,
  impactValue: string,
  question = "确认继续？(y/N): ",
) {
  logger.warn(summary);
  logger.info(`${impactLabel}: ${impactValue}`);
  const answer = await ask(`  ${question}`);
  if (answer === ASK_OPEN || answer === ASK_BACK) return false;
  return answer.trim().toLowerCase() === "y";
}

async function runCleanupWithSpinner(
  text: string,
  cleanup: () => Promise<CleanupResult>,
) {
  const spinner = createSpinner(text).start();

  try {
    const result = await cleanup();
    spinner.succeed(`${text} 完成`);
    return result;
  } catch (error) {
    spinner.fail(`${text} 失败`);
    throw error;
  }
}

function logMaintenanceResult(label: string, result: CleanupResult, isBatch = false) {
  const freedDesc =
    result.totalFreedBytes != null && result.totalFreedBytes > 0
      ? `，释放 ${formatFreedSpace(result.totalFreedBytes)}`
      : "";
  const prefix = isBatch ? `批量 ${label} 完成！共处理` : `${label} 完成，处理`;
  logger.success(`${prefix} ${result.itemCount} 个条目${freedDesc}`);

  const maxDetails = 15;
  for (const detail of result.details.slice(0, maxDetails)) {
    logger.info(detail);
  }
  if (result.details.length > maxDetails) {
    logger.info(`... 以及另外 ${result.details.length - maxDetails} 条结果`);
  }
}

async function executeGlobalMaintenancePlan(
  manager: AgentManager,
  plan: GlobalMaintenancePlan,
): Promise<boolean> {
  clearScreen();

  if (!hasImpact(plan.impact) && (plan.previewItems?.length ?? 0) === 0) {
    logger.info(`当前没有需要清理的 ${plan.label}。`);
    await pauseThenClear();
    return false;
  }

  if (plan.previewItems && plan.previewItems.length > 0) {
    printMaintenancePreviewItems(plan.label, plan.previewItems);
  }

  const confirmed = await confirmCleanup(
    `${manager.label} -> ${plan.label}: ${plan.description}`,
    getImpactLabel(plan.impact),
    formatMaintenanceImpact(plan.impact),
    "确认？(y/N): ",
  );

  if (!confirmed) {
    logger.info(`已跳过维护动作: ${plan.label}`);
    await pauseThenClear();
    return false;
  }

  const result = await runCleanupWithSpinner(
    `执行 ${manager.label} - ${plan.label}`,
    () => manager.runMaintenancePlan(plan.id),
  );

  logMaintenanceResult(plan.label, result);
  await pauseThenClear();
  return true;
}

async function executeProjectMaintenancePlan(
  manager: AgentManager,
  plan: ProjectMaintenancePlan,
): Promise<boolean> {
  if (plan.targets.length === 0) {
    logger.info(`当前没有需要清理的 ${plan.label}。`);
    await pauseThenClear();
    return false;
  }

  let selectedEntries: ProjectMaintenanceEntry[];

  if (plan.targets.length === 1) {
    selectedEntries = [plan.targets[0]];
  } else {
    printProjectMaintenanceTargets(plan.label, plan.targets);
    const subInput = await ask(
      "\n  选择项目 (序号 / all / Enter 返回 / Ctrl+O 打开): ",
    );
    if (subInput === ASK_OPEN) {
      openDirectory(manager.rootPath);
      await pauseThenClear();
      return false;
    }
    if (subInput === ASK_BACK || !subInput.trim()) return false;

    const subIndices = parseSelection(subInput, plan.targets.length);
    if (subIndices.length === 0) {
      logger.warn("未选中任何项目。");
      await pauseThenClear();
      return false;
    }
    selectedEntries = subIndices.map((index) => plan.targets[index]);
  }

  if (selectedEntries.length === 1) {
    const entry = selectedEntries[0];
    clearScreen();
    if (!hasImpact(entry.impact)) {
      logger.info(`当前没有需要清理的 ${plan.label}。`);
      await pauseThenClear();
      return false;
    }

    const confirmed = await confirmCleanup(
      `${entry.projectName} -> ${plan.label}: ${plan.description}`,
      getImpactLabel(entry.impact),
      formatMaintenanceImpact(entry.impact),
      "确认？(y/N): ",
    );

    if (!confirmed) {
      logger.info(`已跳过维护动作: ${plan.label}`);
      await pauseThenClear();
      return false;
    }

    const result = await runCleanupWithSpinner(
      `执行 ${manager.label} - ${plan.label}`,
      () => manager.runMaintenancePlan(plan.id, [entry.projectId]),
    );

    logMaintenanceResult(plan.label, result);
    await pauseThenClear();
    return true;
  }

  const validEntries = selectedEntries.filter((entry) => hasImpact(entry.impact));
  if (validEntries.length === 0) {
    logger.info(`所选项目中没有需要清理的 ${plan.label}。`);
    await pauseThenClear();
    return false;
  }

  const batchImpact = aggregateEntryImpact(validEntries);
  const impactText = formatMaintenanceImpact(batchImpact);
  printBatchMaintenanceSummary(plan.label, validEntries.length, impactText);

  const confirmed = await confirmCleanup(
    `在 ${validEntries.length} 个项目中批量执行 [${plan.label}]`,
    getImpactLabel(batchImpact),
    impactText,
    "确认执行？(y/N): ",
  );

  if (!confirmed) {
    logger.info(`已取消批量执行 ${plan.label}`);
    await pauseThenClear();
    return false;
  }

  const result = await runCleanupWithSpinner(
    `正在对 ${validEntries.length} 个项目执行 ${plan.label}`,
    () =>
      manager.runMaintenancePlan(
        plan.id,
        validEntries.map((entry) => entry.projectId),
      ),
  );

  logMaintenanceResult(plan.label, result, true);
  await pauseThenClear();
  return true;
}

async function runManagerMaintenanceMenu(
  manager: AgentManager,
  initialPlans: MaintenancePlan[],
) {
  if (initialPlans.length === 0) {
    logger.info("当前管理器没有可执行的快捷维护动作。");
    await pauseThenClear();
    return;
  }

  printMaintenanceMenu(manager, initialPlans);
  const input = await ask("\n  选择清理动作 (序号 / all / Enter 返回): ");
  if (input === ASK_BACK || !input.trim()) return;

  const selectedIndices = parseSelection(input, initialPlans.length);
  if (selectedIndices.length === 0) {
    logger.warn("未选中任何维护动作。");
    await pauseThenClear();
    return;
  }

  const selectedPlanRefs = selectedIndices.map((index) => ({
    id: initialPlans[index].id,
    label: initialPlans[index].label,
  }));

  let currentPlans = initialPlans;
  for (let i = 0; i < selectedPlanRefs.length; i += 1) {
    const ref = selectedPlanRefs[i];
    const plan = currentPlans.find((item) => item.id === ref.id);

    if (!plan) {
      logger.info(`${ref.label} 已无需清理，已跳过。`);
      await pauseThenClear();
      continue;
    }

    const executed =
      plan.scope === "global"
        ? await executeGlobalMaintenancePlan(manager, plan)
        : await executeProjectMaintenancePlan(manager, plan);

    if (executed && i + 1 < selectedPlanRefs.length) {
      currentPlans = await manager.listMaintenancePlans();
    }
  }
}

async function handleProject(manager: AgentManager, project: AgentProject) {
  while (true) {
    const spinner = createSpinner(`读取 ${manager.label} 项目会话: ${project.name}`).start();
    let conversations: ConversationItem[];

    try {
      conversations = await manager.listConversations(project.id);
      spinner.succeed(`已读取 ${project.name} 的 ${conversations.length} 个条目`);
      await sleep(500);
    } catch (error) {
      spinner.fail(`读取 ${project.name} 失败`);
      await sleep(500);
      throw error;
    }

    if (conversations.length === 0) {
      printEmptyProject(project);
    } else {
      printConversations(project, conversations);
    }

    const input = await ask(
      "\n  删除条目 (序号 / all / Enter 返回 / Ctrl+O 打开): ",
    );

    if (input === ASK_OPEN) {
      const openTarget =
        project.isVirtual || !project.rootPath
          ? manager.rootPath
          : project.rootPath;
      openDirectory(openTarget);
      await pauseThenClear();
      continue;
    }
    if (input === ASK_BACK || !input.trim()) return "manager" as const;

    const selectedIndices = parseSelection(input, conversations.length);
    if (selectedIndices.length === 0) {
      logger.warn("未选中任何条目。");
      await pauseThenClear();
      continue;
    }

    const selectedItems = selectedIndices.map((index) => conversations[index]);
    const plan = await manager.planDelete(
      project.id,
      selectedItems.map((item) => item.id),
    );
    printConversationPreview(selectedItems, plan);

    let cancelled = false;
    for (const warning of plan.warnings) {
      if (!warning.requiresExplicitConfirm) continue;
      const rawPrompt = warning.confirmPrompt ?? "仍要继续？(y/N): ";
      const promptText = rawPrompt.endsWith(" ") ? rawPrompt : `${rawPrompt} `;
      const answer = await ask(`  ${promptText}`);
      if (
        answer === ASK_OPEN ||
        answer === ASK_BACK ||
        answer.trim().toLowerCase() !== "y"
      ) {
        cancelled = true;
        break;
      }
    }

    if (cancelled) {
      logger.info("已取消删除。");
      await pauseThenClear();
      continue;
    }

    const totalAffected = plan.selectedIds.length + plan.cascadeCount;
    const summary =
      plan.cascadeCount > 0
        ? `将删除 ${plan.selectedIds.length} 个选中条目（含级联 ${plan.cascadeCount} 个子会话，共 ${totalAffected} 个）`
        : `将删除 ${plan.selectedIds.length} 个条目`;

    const confirmed = await confirmCleanup(
      summary,
      "预计释放空间",
      formatFreedSpace(plan.estimatedFreedBytes),
      `确认删除 ${totalAffected} 个条目？(y/N): `,
    );

    if (!confirmed) {
      logger.info("已取消删除。");
      await pauseThenClear();
      continue;
    }

    const result = await runCleanupWithSpinner(
      `删除 ${manager.label} 条目`,
      () => manager.deleteConversations(plan),
    );

    logger.success(
      `删除完成，处理 ${result.itemCount} 个条目，释放 ${formatFreedSpace(result.totalFreedBytes)}`,
    );
    for (const detail of result.details) {
      logger.info(detail);
    }
    await pauseThenClear();
  }
}

async function runManager(manager: AgentManager) {
  while (true) {
    const spinner = createSpinner(`扫描 ${manager.label} 项目`).start();
    let projects: AgentProject[];

    try {
      projects = await manager.listProjects({ forceRefresh: true });
      spinner.succeed(`已扫描 ${manager.label}，找到 ${projects.length} 个项目`);
      await sleep(500);
    } catch (error) {
      spinner.fail(`扫描 ${manager.label} 项目失败`);
      await sleep(500);
      throw error;
    }

    const maintenancePlans = await manager.listMaintenancePlans();
    const hasMaintenance = maintenancePlans.length > 0;

    clearScreen();

    if (projects.length === 0) {
      logger.warn(`没有发现 ${manager.label} 项目。`);
    } else {
      printProjects(manager, projects);
    }

    const quickText = hasMaintenance ? " / c 快捷清理" : "";
    const footer = formatTitle(`${manager.label} 管理器`, `根目录: ${manager.rootPath}`);
    const promptText =
      projects.length > 0
        ? `\n  选择项目 (序号 / all${quickText} / Enter 返回 / Ctrl+O 打开): `
        : `\n  选择操作 (${hasMaintenance ? "c 快捷清理 / " : ""}Enter 返回 / Ctrl+O 打开): `;
    const input = await ask(promptText, footer);

    if (input === ASK_OPEN) {
      openDirectory(manager.rootPath);
      await pauseThenClear();
      continue;
    }
    if (input === ASK_BACK || !input.trim()) return "home" as const;

    const trimmedLower = input.trim().toLowerCase();
    if ((trimmedLower === "m" || trimmedLower === "c") && hasMaintenance) {
      await runManagerMaintenanceMenu(manager, maintenancePlans);
      continue;
    }

    const selectedIndices = parseSelection(input, projects.length);
    if (selectedIndices.length === 0) {
      logger.warn("未选中任何项目。");
      await pauseThenClear();
      continue;
    }

    for (const index of selectedIndices) {
      await handleProject(manager, projects[index]);
    }
  }
}

export async function main() {
  const managers = createManagers();

  while (true) {
    const selections = await Promise.all(
      managers.map(async (manager) => ({
        manager,
        availability: await manager.isAvailable(),
      })),
    );

    const selected = await selectManager(selections);
    if (!selected) {
      logger.info("已退出会话管理器。");
      return;
    }

    if (selected.action === "open") {
      openDirectory(selected.selection.manager.rootPath);
      await pauseThenClear();
      continue;
    }

    if (!selected.selection.availability.ok) {
      logger.warn(
        `${selected.selection.manager.label} 当前不可用: ${selected.selection.availability.reason ?? "未知原因"}`,
      );
      await pauseThenClear();
      continue;
    }

    try {
      await runManager(selected.selection.manager);
    } catch (error) {
      if (error instanceof AgentCliInterruptedError) throw error;
      logger.error(error instanceof Error ? error.message : String(error));
      await pauseThenClear();
    }
  }
}
