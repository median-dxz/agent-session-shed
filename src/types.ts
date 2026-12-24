export type AgentKind =
  | "claude"
  | "codex"
  | "antigravity"
  | "antigravity_cli"
  | "gemini";

export type ConversationLifecycle = "active" | "archived";

export type ConversationOrigin = "user" | "guardian" | "cli-exec" | "subagent";

export type ConversationIntegrity = "ok" | "missing-file";

export interface AvailabilityResult {
  ok: boolean;
  reason?: string;
}

export interface AgentProject {
  id: string;
  name: string;
  rootPath: string | null;
  isVirtual?: boolean;
  conversationCount: number | null;
  totalSizeBytes: number | null;
}

export interface ConversationParentRef {
  id: string;
  title?: string;
  isOrphan?: boolean;
}

export interface ConversationLineage {
  parent?: ConversationParentRef;
  hasLiveChildren?: boolean;
}

export interface ConversationItem {
  id: string;
  title: string;
  preview?: string;
  updatedAt: Date | null;
  sizeBytes: number | null;
  lifecycle: ConversationLifecycle;
  origin: ConversationOrigin;
  integrity: ConversationIntegrity;
  lineage?: ConversationLineage;
}

export interface DeleteWarning {
  severity: "info" | "warn";
  message: string;
  requiresExplicitConfirm?: boolean;
  confirmPrompt?: string;
}

export interface DeletePlan {
  projectId: string;
  selectedIds: string[];
  cascadeCount: number;
  estimatedFreedBytes: number | null;
  warnings: DeleteWarning[];
}

export interface MaintenanceItemDetail {
  id: string;
  sizeBytes: number;
  updatedAt?: Date | null;
}

export type MaintenanceImpact =
  | { kind: "bytes"; totalBytes: number }
  | { kind: "count"; totalCount: number };

export interface ProjectMaintenanceEntry {
  projectId: string;
  projectName: string;
  impact: MaintenanceImpact;
}

export interface GlobalMaintenancePlan {
  scope: "global";
  id: string;
  label: string;
  description: string;
  impact: MaintenanceImpact;
  previewItems?: MaintenanceItemDetail[];
}

export interface ProjectMaintenancePlan {
  scope: "project";
  id: string;
  label: string;
  description: string;
  impact: MaintenanceImpact;
  targets: ProjectMaintenanceEntry[];
}

export type MaintenancePlan = GlobalMaintenancePlan | ProjectMaintenancePlan;

export interface CleanupResult {
  itemCount: number;
  totalFreedBytes: number | null;
  details: string[];
}

export interface ListProjectsOptions {
  forceRefresh?: boolean;
}

export interface AgentManager {
  kind: AgentKind;
  label: string;
  rootPath: string;
  isAvailable(): Promise<AvailabilityResult>;
  listProjects(options?: ListProjectsOptions): Promise<AgentProject[]>;
  listConversations(projectId: string): Promise<ConversationItem[]>;
  planDelete(projectId: string, conversationIds: string[]): Promise<DeletePlan>;
  deleteConversations(plan: DeletePlan): Promise<CleanupResult>;
  listMaintenancePlans(): Promise<MaintenancePlan[]>;
  runMaintenancePlan(
    actionId: string,
    projectIds?: string[],
  ): Promise<CleanupResult>;
}
