#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "./index.ts";
import { t } from "./i18n.ts";
import { AgentCliInterruptedError } from "./ui.ts";

function readVersion(): string {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    for (const candidate of [
      path.resolve(dir, "../package.json"),
      path.resolve(dir, "../../package.json"),
    ]) {
      if (fs.existsSync(candidate)) {
        const pkg = JSON.parse(fs.readFileSync(candidate, "utf8")) as {
          version?: string;
        };
        if (pkg.version) return pkg.version;
      }
    }
  } catch {
    // ignore
  }
  return "1.0.0";
}

function printHelp() {
  console.log(t().cli.help(readVersion()));
}

const args = process.argv.slice(2);
if (args.includes("-h") || args.includes("--help")) {
  printHelp();
  process.exit(0);
}
if (args.includes("-v") || args.includes("--version")) {
  console.log(readVersion());
  process.exit(0);
}

main().catch((error) => {
  if (error instanceof AgentCliInterruptedError) {
    process.exitCode = 130;
    return;
  }

  console.error(t().cli.errorPrefix, error);
  process.exitCode = 1;
});
