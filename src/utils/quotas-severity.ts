import type { QuotaDisplay } from "../config.js";
import type { MagpieQuotaCard, MagpieQuotaWindow } from "../types/magpie.js";

export type RiskSeverity = "none" | "warning" | "high" | "critical";
const ORDER: RiskSeverity[] = ["none", "warning", "high", "critical"];
const DAY = 86_400_000;

export function quotaColor(remaining: number): "success" | "warning" | "error" {
  if (remaining <= 25) return "error";
  if (remaining <= 50) return "warning";
  return "success";
}

export function displayedPercent(remaining: number, display: QuotaDisplay = "remaining"): number {
  const clamped = Math.max(0, Math.min(100, remaining));
  return display === "used" ? 100 - clamped : clamped;
}

export function parseIsoMs(value: string | number | null | undefined): number | null {
  if (value == null) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (!value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function isExtraUsageWindow(card: Pick<MagpieQuotaCard, "provider">, window: Pick<MagpieQuotaWindow, "name">): boolean {
  const leaf = card.provider.split("/").at(-1)?.toLowerCase() ?? "";
  return leaf === "claude" && /usage credits|extra usage/i.test(window.name);
}

export function isUnreadSinceReset(window: Pick<MagpieQuotaWindow, "notReadSince">): boolean {
  return Boolean(window.notReadSince && window.notReadSince.trim());
}

export function isPercentWindow(
  card: Pick<MagpieQuotaCard, "provider">,
  window: MagpieQuotaWindow,
): boolean {
  return !window.unlimited &&
    !window.text &&
    window.balance === undefined &&
    !isExtraUsageWindow(card, window) &&
    !isUnreadSinceReset(window) &&
    typeof window.remaining === "number" &&
    Number.isFinite(window.remaining);
}

export function remainingPercent(
  card: Pick<MagpieQuotaCard, "provider">,
  window: MagpieQuotaWindow,
): number | null {
  if (!isPercentWindow(card, window)) return null;
  return Math.max(0, Math.min(100, window.remaining!));
}

export function windowLabel(window: Pick<MagpieQuotaWindow, "name" | "pool">): string {
  const raw = window.name.trim();
  const lower = raw.toLowerCase();
  let label = raw;
  if (/^(rolling|5\s*h|5\s*hours?)$/.test(lower)) label = "5h";
  else if (/^(weekly|7\s*d|7\s*days?|1\s*w|1\s*week)$/.test(lower)) label = "weekly";
  else if (/^(daily|24\s*h|1\s*d|1\s*day)$/.test(lower)) label = "daily";
  if (window.pool && !label.toLowerCase().includes(window.pool.toLowerCase())) {
    return `${label} (${window.pool})`;
  }
  return label || "quota";
}

function durationMs(window: Pick<MagpieQuotaWindow, "name">): number | undefined {
  const lower = window.name.toLowerCase();
  if (/\b(weekly|7\s*d|7\s*days?|1\s*week)\b/.test(lower)) return 7 * DAY;
  if (/\b(rolling|5\s*h|5\s*hours?)\b/.test(lower)) return 5 * 3_600_000;
  if (/\b(daily|1\s*d|24\s*h|1\s*day)\b/.test(lower)) return DAY;
  return undefined;
}

function interpolate(start: number, end: number, progress: number): number {
  return start + (end - start) * Math.max(0, Math.min(1, progress));
}

/** Adaptive pace thresholds with absolute 80/90/100%-used safety floors. */
export function assessWindow(
  card: Pick<MagpieQuotaCard, "provider">,
  window: MagpieQuotaWindow,
  now = Date.now(),
): {
  severity: RiskSeverity;
  usedPercent: number | null;
  projectedPercent: number | null;
} {
  const remaining = remainingPercent(card, window);
  if (remaining === null) return { severity: "none", usedPercent: null, projectedPercent: null };
  const used = 100 - remaining;
  const absolute: RiskSeverity = used >= 100 ? "critical" : used >= 90 ? "high" : used >= 80 ? "warning" : "none";
  const duration = durationMs(window);
  const reset = parseIsoMs(window.resetsAt);
  if (!duration || reset === null || reset <= now || reset - now > duration) {
    return { severity: absolute, usedPercent: used, projectedPercent: null };
  }
  const progress = Math.max(0, Math.min(1, (duration - (reset - now)) / duration));
  const projected = (used / Math.max(5, progress * 100)) * 100;
  let severity: RiskSeverity = "none";
  if (used >= interpolate(33, 8, progress)) {
    if (projected >= interpolate(400, 170, progress)) severity = "critical";
    else if (projected >= interpolate(320, 145, progress)) severity = "high";
    else if (projected >= interpolate(260, 120, progress)) severity = "warning";
  }
  return {
    usedPercent: used,
    projectedPercent: projected,
    severity: ORDER[Math.max(ORDER.indexOf(severity), ORDER.indexOf(absolute))],
  };
}

export function formatTimeRemaining(timestampMs: number, now = Date.now()): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= now) return "now";
  const minutes = Math.ceil((timestampMs - now) / 60_000);
  if (minutes >= 1440) {
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor((minutes % 1440) / 60);
    return `${days}d ${hours}h`;
  }
  if (minutes >= 60) {
    return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  }
  return `${minutes}m`;
}

export function formatTimestamp(value: string | number | null | undefined): string {
  const ms = parseIsoMs(value);
  return ms !== null ? new Date(ms).toISOString() : "unknown";
}

export function severityRank(severity: RiskSeverity): number {
  return ORDER.indexOf(severity);
}
