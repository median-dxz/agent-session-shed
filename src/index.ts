import { createClaudeManager } from "./managers/claude.ts";
import { createCodexManager } from "./managers/codex/index.ts";
import { createAntigravityManager } from "./managers/antigravity.ts";
import { createAntigravityCliManager } from "./managers/antigravity-cli.ts";
import { openDirectory } from "./fs.ts";
import { formatFreedSpace } from "./format.ts";
import { t } from "./i18n.ts";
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
  return impact.kind === "count"
    ? t().flow.impactCountLabel
    : t().flow.impactSpaceLabel;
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
  question = t().flow.confirmProceed,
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
    spinner.succeed(t().flow.spinnerDone(text));
    return result;
  } catch (error) {
    spinner.fail(t().flow.spinnerFail(text));
    throw error;
  }
}

function logMaintenanceResult(label: string, result: CleanupResult, isBatch = false) {
  const freedText =
    result.totalFreedBytes != null && result.totalFreedBytes > 0
      ? formatFreedSpace(result.totalFreedBytes)
      : null;
  logger.success(
    t().flow.maintenanceDone(label, result.itemCount, freedText, isBatch),
  );

  const maxDetails = 15;
  for (const detail of result.details.slice(0, maxDetails)) {
    logger.info(detail);
  }
  if (result.details.length > maxDetails) {
    logger.info(t().flow.moreResults(result.details.length - maxDetails));
  }
}

async function executeGlobalMaintenancePlan(
  manager: AgentManager,
  plan: GlobalMaintenancePlan,
): Promise<boolean> {
  clearScreen();

  if (!hasImpact(plan.impact) && (plan.previewItems?.length ?? 0) === 0) {
    logger.info(t().flow.nothingToClean(plan.label));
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
    t().flow.confirmShort,
  );

  if (!confirmed) {
    logger.info(t().flow.skippedMaintenance(plan.label));
    await pauseThenClear();
    return false;
  }

  const result = await runCleanupWithSpinner(
    t().flow.runningMaintenance(manager.label, plan.label),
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
    logger.info(t().flow.nothingToClean(plan.label));
    await pauseThenClear();
    return false;
  }

  let selectedEntries: ProjectMaintenanceEntry[];

  if (plan.targets.length === 1) {
    selectedEntries = [plan.targets[0]];
  } else {
    printProjectMaintenanceTargets(plan.label, plan.targets);
    const subInput = await ask(t().flow.promptSelectProjectForMaintenance);
    if (subInput === ASK_OPEN) {
      openDirectory(manager.rootPath);
      await pauseThenClear();
      return false;
    }
    if (subInput === ASK_BACK || !subInput.trim()) return false;

    const subIndices = parseSelection(subInput, plan.targets.length);
    if (subIndices.length === 0) {
      logger.warn(t().flow.noProjectSelected);
      await pauseThenClear();
      return false;
    }
    selectedEntries = subIndices.map((index) => plan.targets[index]);
  }

  if (selectedEntries.length === 1) {
    const entry = selectedEntries[0];
    clearScreen();
    if (!hasImpact(entry.impact)) {
      logger.info(t().flow.nothingToClean(plan.label));
      await pauseThenClear();
      return false;
    }

    const confirmed = await confirmCleanup(
      `${entry.projectName} -> ${plan.label}: ${plan.description}`,
      getImpactLabel(entry.impact),
      formatMaintenanceImpact(entry.impact),
      t().flow.confirmShort,
    );

    if (!confirmed) {
      logger.info(t().flow.skippedMaintenance(plan.label));
      await pauseThenClear();
      return false;
    }

    const result = await runCleanupWithSpinner(
      t().flow.runningMaintenance(manager.label, plan.label),
      () => manager.runMaintenancePlan(plan.id, [entry.projectId]),
    );

    logMaintenanceResult(plan.label, result);
    await pauseThenClear();
    return true;
  }

  const validEntries = selectedEntries.filter((entry) => hasImpact(entry.impact));
  if (validEntries.length === 0) {
    logger.info(t().flow.nothingToCleanInSelected(plan.label));
    await pauseThenClear();
    return false;
  }

  const batchImpact = aggregateEntryImpact(validEntries);
  const impactText = formatMaintenanceImpact(batchImpact);
  printBatchMaintenanceSummary(plan.label, validEntries.length, impactText);

  const confirmed = await confirmCleanup(
    t().flow.batchMaintenanceSummary(validEntries.length, plan.label),
    getImpactLabel(batchImpact),
    impactText,
    t().flow.confirmExecute,
  );

  if (!confirmed) {
    logger.info(t().flow.cancelledBatchMaintenance(plan.label));
    await pauseThenClear();
    return false;
  }

  const result = await runCleanupWithSpinner(
    t().flow.runningBatchMaintenance(validEntries.length, plan.label),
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
    logger.info(t().flow.noMaintenanceActions);
    await pauseThenClear();
    return;
  }

  printMaintenanceMenu(manager, initialPlans);
  const input = await ask(t().flow.promptSelectMaintenance);
  if (input === ASK_BACK || !input.trim()) return;

  const selectedIndices = parseSelection(input, initialPlans.length);
  if (selectedIndices.length === 0) {
    logger.warn(t().flow.noMaintenanceSelected);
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
      logger.info(t().flow.maintenanceAlreadyClean(ref.label));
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
    const spinner = createSpinner(
      t().flow.loadingProject(manager.label, project.name),
    ).start();
    let conversations: ConversationItem[];

    try {
      conversations = await manager.listConversations(project.id);
      spinner.succeed(
        t().flow.loadedProject(project.name, conversations.length),
      );
      await sleep(500);
    } catch (error) {
      spinner.fail(t().flow.failedProject(project.name));
      await sleep(500);
      throw error;
    }

    if (conversations.length === 0) {
      printEmptyProject(project);
    } else {
      printConversations(project, conversations);
    }

    const input = await ask(t().flow.promptDeleteItems);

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
      logger.warn(t().flow.noItemSelected);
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
      const rawPrompt = warning.confirmPrompt ?? t().flow.confirmContinue;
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
      logger.info(t().flow.cancelledDelete);
      await pauseThenClear();
      continue;
    }

    const totalAffected = plan.selectedIds.length + plan.cascadeCount;
    const summary =
      plan.cascadeCount > 0
        ? t().flow.deleteSummaryWithCascade(
            plan.selectedIds.length,
            plan.cascadeCount,
            totalAffected,
          )
        : t().flow.deleteSummary(plan.selectedIds.length);

    const confirmed = await confirmCleanup(
      summary,
      t().flow.impactSpaceLabel,
      formatFreedSpace(plan.estimatedFreedBytes),
      t().flow.confirmDelete(totalAffected),
    );

    if (!confirmed) {
      logger.info(t().flow.cancelledDelete);
      await pauseThenClear();
      continue;
    }

    const result = await runCleanupWithSpinner(
      t().flow.deletingItems(manager.label),
      () => manager.deleteConversations(plan),
    );

    logger.success(
      t().flow.deleteDone(
        result.itemCount,
        formatFreedSpace(result.totalFreedBytes),
      ),
    );
    for (const detail of result.details) {
      logger.info(detail);
    }
    await pauseThenClear();
  }
}

async function runManager(manager: AgentManager) {
  while (true) {
    const spinner = createSpinner(
      t().flow.scanningProjects(manager.label),
    ).start();
    let projects: AgentProject[];

    try {
      projects = await manager.listProjects({ forceRefresh: true });
      spinner.succeed(
        t().flow.scannedProjects(manager.label, projects.length),
      );
      await sleep(500);
    } catch (error) {
      spinner.fail(t().flow.scanFailed(manager.label));
      await sleep(500);
      throw error;
    }

    const maintenancePlans = await manager.listMaintenancePlans();
    const hasMaintenance = maintenancePlans.length > 0;

    clearScreen();

    if (projects.length === 0) {
      logger.warn(t().flow.noProjectsFound(manager.label));
    } else {
      printProjects(manager, projects);
    }

    const footer = formatTitle(
      t().flow.managerFooterTitle(manager.label),
      t().flow.managerFooterRoot(manager.rootPath),
    );
    const promptText =
      projects.length > 0
        ? t().flow.promptSelectProject(hasMaintenance)
        : t().flow.promptEmptyManager(hasMaintenance);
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
      logger.warn(t().flow.noProjectSelected);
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
      logger.info(t().flow.exited);
      return;
    }

    if (selected.action === "open") {
      openDirectory(selected.selection.manager.rootPath);
      await pauseThenClear();
      continue;
    }

    if (!selected.selection.availability.ok) {
      logger.warn(
        t().flow.managerUnavailable(
          selected.selection.manager.label,
          selected.selection.availability.reason ?? t().common.unknownReason,
        ),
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
