import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import { stringWidth } from "./format.ts";
import { t } from "./i18n.ts";
import type { AgentProject, ConversationItem, DeletePlan } from "./types.ts";
import {
  formatMaintenanceImpact,
  getConversationBadge,
  parseSelection,
  printConversationPreview,
  printConversations,
  printMaintenancePreviewItems,
} from "./ui.ts";

function captureConsoleLog(fn: () => void): string[] {
  const lines: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    fn();
  } finally {
    console.log = origLog;
  }
  return lines;
}

function makeConversation(
  overrides: Partial<ConversationItem> = {},
): ConversationItem {
  return {
    id: "conv-1",
    title: "示例会话",
    preview: "示例会话预览",
    updatedAt: new Date("2026-01-01T12:00:00Z"),
    sizeBytes: 1024,
    lifecycle: "active",
    origin: "user",
    integrity: "ok",
    ...overrides,
  };
}

function evalInlineScript(script: string, input: string) {
  const isBun = Boolean((process.versions as Record<string, unknown>)?.bun);
  const args = isBun
    ? ["-e", script]
    : ["--experimental-strip-types", "--input-type=module", "-e", script];
  return spawnSync(process.execPath, args, {
    input,
    encoding: "utf8",
    timeout: 5000,
  });
}

describe("parseSelection", () => {
  test("parses valid single indices, commas, whitespace, and deduplicates/sorts", () => {
    assert.deepEqual(parseSelection("3, 1 2,1", 5), [0, 1, 2]);
    assert.deepEqual(parseSelection("  all  ", 3), [0, 1, 2]);
    assert.deepEqual(parseSelection("ALL", 0), []);
  });

  test("rejects non-strict numeric tokens like 1x, +1, -1, 1.5", () => {
    assert.deepEqual(parseSelection("1x", 5), []);
    assert.deepEqual(parseSelection("1x, 2y, +3, -1, 1.5, 4", 5), [3]);
    assert.deepEqual(parseSelection("0", 5), []);
    assert.deepEqual(parseSelection("6", 5), []);
  });

  test("clamps large ranges before iterating without hanging", () => {
    const start = Date.now();
    assert.deepEqual(parseSelection("1-999999999", 4), [0, 1, 2, 3]);
    assert.deepEqual(parseSelection("0-999999999999999999", 3), [0, 1, 2]);
    assert.deepEqual(parseSelection("3-999999999", 5), [2, 3, 4]);
    assert.ok(Date.now() - start < 200);
  });

  test("ignores empty, reversed, or out-of-range ranges", () => {
    assert.deepEqual(parseSelection("4-2", 5), []);
    assert.deepEqual(parseSelection("6-10", 5), []);
    assert.deepEqual(parseSelection("1-3", 0), []);
    assert.deepEqual(parseSelection("1-2-3", 5), []);
  });
});

describe("getConversationBadge", () => {
  test("maps orthogonal conversation fields to consistent display badges", () => {
    const badges = t().ui.badges;
    assert.deepEqual(getConversationBadge(makeConversation()), {
      label: badges.active,
      color: "green",
    });
    assert.deepEqual(
      getConversationBadge(makeConversation({ integrity: "missing-file" })),
      { label: badges.missingFile, color: "red" },
    );
    assert.deepEqual(
      getConversationBadge(
        makeConversation({ lineage: { hasLiveChildren: true } }),
      ),
      { label: badges.branchProtected, color: "yellow" },
    );
    assert.deepEqual(
      getConversationBadge(
        makeConversation({
          origin: "subagent",
          lineage: { parent: { id: "p-1", isOrphan: true } },
        }),
      ),
      { label: badges.orphanSubagent, color: "magenta" },
    );
    assert.deepEqual(
      getConversationBadge(makeConversation({ lifecycle: "archived" })),
      { label: badges.archived, color: "yellow" },
    );
    assert.deepEqual(
      getConversationBadge(
        makeConversation({ lifecycle: "archived", origin: "subagent" }),
      ),
      { label: badges.archivedSubagent, color: "yellow" },
    );
    assert.deepEqual(
      getConversationBadge(makeConversation({ origin: "guardian" })),
      { label: badges.guardian, color: "cyan" },
    );
    assert.deepEqual(
      getConversationBadge(makeConversation({ origin: "cli-exec" })),
      { label: badges.cliExec, color: "blue" },
    );
    assert.deepEqual(
      getConversationBadge(makeConversation({ origin: "subagent" })),
      { label: badges.subagent, color: "cyan" },
    );
  });
});

describe("display formatting & alignment", () => {
  test("formatMaintenanceImpact formats bytes and counts", () => {
    assert.equal(formatMaintenanceImpact({ kind: "bytes", totalBytes: 2048 }), "2.0K");
    assert.equal(
      formatMaintenanceImpact({ kind: "count", totalCount: 7 }),
      t().ui.recordCount(7),
    );
  });

  test("printConversations aligns index column cleanly for >= 100 items", () => {
    const project: AgentProject = {
      id: "p1",
      name: "LargeProject",
      rootPath: "/tmp/large",
      conversationCount: 105,
      totalSizeBytes: 105 * 1024,
    };
    const items = Array.from({ length: 105 }, (_, i) =>
      makeConversation({ id: `id-${i + 1}`, title: `会话 ${i + 1}`, preview: `会话 ${i + 1}` }),
    );

    const lines = captureConsoleLog(() => {
      printConversations(project, items);
    });

    const row1 = lines.find((line) => line.includes("[  1]"));
    const row100 = lines.find((line) => line.includes("[100]"));
    const row105 = lines.find((line) => line.includes("[105]"));
    assert.ok(row1);
    assert.ok(row100);
    assert.ok(row105);
    assert.equal(stringWidth(row1), stringWidth(row100));
    assert.equal(stringWidth(row100), stringWidth(row105));
  });

  test("printConversationPreview renders DeletePlan cascadeCount and warnings", () => {
    const items = [makeConversation({ id: "c1", title: "父会话" })];
    const plan: DeletePlan = {
      projectId: "p1",
      selectedIds: ["c1"],
      cascadeCount: 3,
      estimatedFreedBytes: 4096,
      warnings: [
        { severity: "warn", message: "包含子分支依赖", requiresExplicitConfirm: true },
        { severity: "info", message: "将降级为本地删除" },
      ],
    };

    const lines = captureConsoleLog(() => {
      printConversationPreview(items, plan);
    });
    const output = lines.join("\n");
    assert.ok(output.includes(t().ui.cascadedRowPrefix.trim()));
    assert.ok(output.includes(t().ui.cascadedSubagentsLabel(3)));
    assert.ok(output.includes("4.0K"));
    assert.ok(output.includes("包含子分支依赖"));
    assert.ok(output.includes("将降级为本地删除"));
  });

  test("printMaintenancePreviewItems uses neutral item overflow wording", () => {
    const items = Array.from({ length: 12 }, (_, i) => ({
      id: `item-${i}.pbtxt`,
      sizeBytes: 512,
    }));
    const output = captureConsoleLog(() => {
      printMaintenancePreviewItems("清理残留 Annotations", items, 10);
    }).join("\n");

    assert.ok(output.includes(t().ui.moreItems(2)));
    assert.ok(!output.includes("个目录"));
  });
});

describe("stdin EOF & unicode backspace", () => {
  const uiUrl = new URL("./ui.ts", import.meta.url).href;

  test("ask resolves immediately on non-TTY EOF without hanging", () => {
    const res = evalInlineScript(
      `import { ask } from ${JSON.stringify(uiUrl)};
       const answer = await ask("prompt: ");
       process.stdout.write("RESULT=" + JSON.stringify(answer));`,
      "",
    );

    assert.equal(res.error, undefined);
    assert.equal(res.status, 0);
    assert.ok(res.stdout.includes('RESULT=""'));
  });

  test("ask returns buffered input on non-TTY EOF without trailing newline", () => {
    const res = evalInlineScript(
      `import { ask } from ${JSON.stringify(uiUrl)};
       const answer = await ask("prompt: ");
       process.stdout.write("RESULT=" + JSON.stringify(answer));`,
      "y",
    );

    assert.equal(res.error, undefined);
    assert.equal(res.status, 0);
    assert.ok(res.stdout.includes('RESULT="y"'));
  });

  test("ask erases CJK and emoji by Unicode code point and visual width on backspace", () => {
    const res = evalInlineScript(
      `import { ask } from ${JSON.stringify(uiUrl)};
       const answer = await ask("p: ");
       process.stdout.write("RESULT=" + JSON.stringify(answer));`,
      "a中😀\x7f\x7f\r",
    );

    assert.equal(res.error, undefined);
    assert.equal(res.status, 0);
    assert.ok(res.stdout.includes('RESULT="a"'));
    assert.ok(res.stdout.includes("\b\b  \b\b"));
  });

  test("selectManager exits cleanly with null on non-TTY EOF", () => {
    const res = evalInlineScript(
      `import { selectManager } from ${JSON.stringify(uiUrl)};
       const result = await selectManager([
         {
           manager: { kind: "codex", label: "Codex", rootPath: "/tmp" },
           availability: { ok: true },
         },
       ]);
       process.stdout.write("RESULT=" + JSON.stringify(result));`,
      "",
    );

    assert.equal(res.error, undefined);
    assert.equal(res.status, 0);
    assert.ok(res.stdout.includes("RESULT=null"));
  });
});
