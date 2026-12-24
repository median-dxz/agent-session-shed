import { consola } from "consola";
import { colorize, colors } from "consola/utils";
import ora from "ora";
import { padEndVisual, truncateVisual } from "./format.ts";

export const logger = consola.create({
  formatOptions: {
    date: false,
  },
});

export function createSpinner(text: string) {
  return ora({
    text,
    discardStdin: false,
    isSilent: !process.stdout.isTTY,
  });
}

export function printDivider(width = 96) {
  console.log(colors.gray("─".repeat(width)));
}

export function formatTitle(title: string, subtitle?: string, boxWidth = 92) {
  const innerWidth = boxWidth - 6;
  const lines = [title, subtitle].filter((s): s is string => Boolean(s));
  const borderCyan = (char: string) => colors.cyan(char);

  const brand = "agss";
  const topHorizontal = "─".repeat(Math.max(0, boxWidth - 5 - brand.length));
  const topBar = `  ${borderCyan("╭─ ")}${colors.bold(borderCyan(brand))} ${borderCyan(`${topHorizontal}╮`)}`;
  const emptyLine = `  ${borderCyan("│")}${" ".repeat(boxWidth - 2)}${borderCyan("│")}`;
  const bottomBar = `  ${borderCyan(`╰${"─".repeat(boxWidth - 2)}╯`)}`;

  const contentLines = lines.map(
    (line) =>
      `  ${borderCyan("│")}  ${padEndVisual(truncateVisual(line, innerWidth), innerWidth)}  ${borderCyan("│")}`,
  );

  return [topBar, emptyLine, ...contentLines, emptyLine, bottomBar].join("\n");
}

export function clearScreen() {
  if (process.stdout.isTTY) {
    console.clear();
  }
}

export function tint(color: Parameters<typeof colorize>[0], text: string | number) {
  return colorize(color, text);
}

export function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export async function pauseThenClear(delayMs = 900) {
  await sleep(delayMs);
  clearScreen();
}

export { colors };
