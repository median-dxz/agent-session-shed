import stringWidth from "string-width";
import { getLocale, t } from "./i18n.ts";

export { stringWidth };

export function formatSize(bytes: number | null | undefined) {
  if (bytes == null) return "?";
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / 1024 / 1024).toFixed(1)}M`;
  }
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)}G`;
}

export function parseSafeDate(value: unknown): Date | null {
  if (value == null) return null;

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const date = new Date(trimmed);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  return null;
}

function formatIsoLocalDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function formatDate(date: Date | null | undefined) {
  if (!date || Number.isNaN(date.getTime())) return t().common.unknownTime;
  if (getLocale() === "zh") {
    return date.toLocaleString("zh-CN", { hour12: false });
  }
  return formatIsoLocalDate(date);
}

export function truncate(text: string, maxLength: number) {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 3))}...`;
}

export function truncateVisual(text: string, maxWidth: number): string {
  if (stringWidth(text) <= maxWidth) return text;

  let currentWidth = 0;
  let result = "";
  const target = Math.max(0, maxWidth - 3);

  for (const char of text) {
    const w = stringWidth(char);
    if (currentWidth + w > target) break;
    result += char;
    currentWidth += w;
  }

  return `${result}...`;
}

export function padEndVisual(text: string, targetWidth: number): string {
  const width = stringWidth(text);
  if (width >= targetWidth) return text;
  return text + " ".repeat(targetWidth - width);
}

export function padStartVisual(text: string, targetWidth: number): string {
  const width = stringWidth(text);
  if (width >= targetWidth) return text;
  return " ".repeat(targetWidth - width) + text;
}

export function centerVisual(text: string, width: number): string {
  const visualWidth = stringWidth(text);
  if (visualWidth >= width) return truncateVisual(text, width);
  const leftPadding = Math.floor((width - visualWidth) / 2);
  const rightPadding = width - visualWidth - leftPadding;
  return " ".repeat(leftPadding) + text + " ".repeat(rightPadding);
}

export function padPreview(text: string, maxLength: number) {
  return padEndVisual(truncateVisual(text, maxLength), maxLength);
}

export function cleanPreviewText(input: string) {
  return input.replace(/\s+/g, " ").trim();
}

export function formatFreedSpace(bytes: number | null | undefined) {
  if (bytes == null) return t().common.unknown;
  return formatSize(bytes);
}

export function parseRelativeTime(relativeText: string) {
  const normalized = relativeText.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "just now") return new Date();

  const match = normalized.match(
    /^(\d+)\s+(second|minute|hour|day|week|month|year)s?\s+ago$/,
  );
  if (!match) return null;

  const amount = Number.parseInt(match[1], 10);
  const unit = match[2];
  const now = Date.now();

  const multipliers: Record<string, number> = {
    second: 1000,
    minute: 60 * 1000,
    hour: 60 * 60 * 1000,
    day: 24 * 60 * 60 * 1000,
    week: 7 * 24 * 60 * 60 * 1000,
    month: 30 * 24 * 60 * 60 * 1000,
    year: 365 * 24 * 60 * 60 * 1000,
  };

  const multiplier = multipliers[unit];
  if (!multiplier) return null;
  return new Date(now - amount * multiplier);
}
