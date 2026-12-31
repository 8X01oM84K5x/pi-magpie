import { creditExpiry } from "../../providers/codex-resets.js";
import type { MagpieQuotaCard, MagpieQuotaWindow, MagpieSessionRoute } from "../../types/magpie.js";
import { maskEmails } from "../../utils/privacy.js";
import {
  assessWindow,
  formatTimeRemaining,
  formatTimestamp,
  isExtraUsageWindow,
  isPercentWindow,
  isUnreadSinceReset,
  parseIsoMs,
  remainingPercent,
  windowLabel,
} from "../../utils/quotas-severity.js";

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
}

export function toToolWindow(card: MagpieQuotaCard, window: MagpieQuotaWindow, now = Date.now()) {
  const assessment = assessWindow(card, window, now);
  return {
    label: windowLabel(window),
    usedPercent: assessment.usedPercent,
    remainingPercent: remainingPercent(card, window),
    resetsAt: formatTimestamp(window.resetsAt),
    projectedPercent: assessment.projectedPercent,
    severity: assessment.severity,
    unreadSinceReset: isUnreadSinceReset(window) || undefined,
    amount: window.amount,
    limit: window.limit,
    unit: window.unit,
    balance: window.balance,
    display: window.display,
  };
}

export function toProviderEntry(card: MagpieQuotaCard, active: boolean, now = Date.now()) {
  return {
    provider: card.provider,
    pin: card.pin,
    kind: card.kind,
    label: maskEmails(card.alias || card.name),
    account: card.user ? maskEmails(card.user) : undefined,
    plan: card.plan,
    from: card.from,
    active,
    ok: !card.error,
    error: card.error,
    readAt: formatTimestamp(card.readAt ?? card.asOf),
    windows: card.windows.map(window => toToolWindow(card, window, now)),
    balance: card.balance,
    balanceSplit: card.balanceSplit,
    resets: card.resets ? {
      count: card.resets.count,
      until: card.resets.until,
      byWindow: card.resets.byWindow,
      fiveHour: card.resets.fiveHour,
      weekly: card.resets.weekly,
      each: card.resets.each,
    } : undefined,
  };
}

export function formatWindowLine(card: MagpieQuotaCard, window: MagpieQuotaWindow, now = Date.now()): string {
  const label = windowLabel(window);
  if (isUnreadSinceReset(window)) {
    const since = formatTimestamp(window.notReadSince);
    return `  ${label}: reset passed (${since}); usage unread until next request/refresh`;
  }
  if (window.unlimited) {
    return `  ${label}: unlimited`;
  }
  if (isExtraUsageWindow(card, window)) {
    const value = window.amount !== undefined && window.limit !== undefined
      ? `${formatNumber(window.amount)} / ${formatNumber(window.limit)}${window.unit ? ` ${window.unit}` : ""} used`
      : window.display || "unknown";
    const reset = window.resetsAt ? `, resets ${formatTimestamp(window.resetsAt)}` : "";
    return `  ${label}: ${value}${reset}`;
  }
  if (window.balance !== undefined) {
    const value = window.balanceText || `${formatNumber(window.balance)}${window.unit ? ` ${window.unit}` : ""} balance`;
    const expires = window.runsOutAt ? `, expires ${formatTimestamp(window.runsOutAt)}` : "";
    return `  ${label}: ${value}${expires}`;
  }
  if (window.text) {
    return `  ${label}: ${window.display || "unknown"}`;
  }
  if (typeof window.limit === "number" && window.limit > 0 && typeof window.amount === "number") {
    const unit = window.unit ? ` ${window.unit}` : "";
    const left = Math.max(0, window.limit - window.amount);
    const resetMs = parseIsoMs(window.resetsAt);
    const reset = resetMs !== null ? `, resets ${formatTimestamp(resetMs)} (${formatTimeRemaining(resetMs, now)})` : "";
    const expiresMs = parseIsoMs(window.runsOutAt);
    const expires = expiresMs !== null ? ` [expires ${formatTimestamp(expiresMs)}]` : "";
    return `  ${label}: ${formatNumber(left)} / ${formatNumber(window.limit)}${unit} left (${formatNumber(window.amount)} used)${reset}${expires}`;
  }
  if (!isPercentWindow(card, window)) {
    return `  ${label}: ${window.display || "usage unknown"}`;
  }
  const remaining = remainingPercent(card, window)!;
  const used = Math.round(100 - remaining);
  const assessment = assessWindow(card, window, now);
  const resetMs = parseIsoMs(window.resetsAt);
  const reset = resetMs === null
    ? "reset unknown"
    : `resets ${formatTimestamp(resetMs)} (${formatTimeRemaining(resetMs, now)})`;
  const projection = assessment.projectedPercent === null
    ? ""
    : `, projected ${Math.round(assessment.projectedPercent)}% at reset`;
  const risk = assessment.severity === "none" ? "" : `, risk: ${assessment.severity}`;
  const creditNote = window.credits ? " (credits active after limit)" : "";
  return `  ${label}: ${Math.round(remaining)}% left (${used}% used), ${reset}${projection}${risk}${creditNote}`;
}

export function formatRouteSummary(route?: MagpieSessionRoute): string {
  if (!route) return "route unknown";
  const arrow = route.model ? `${route.asked || "unknown"} → ${route.model}` : route.asked || "unknown";
  const state = !route.done ? " (trying)" : route.status >= 400 ? ` (HTTP ${route.status})` : "";
  const served = route.served && route.served !== route.model ? ` (served ${route.served})` : "";
  const tries = route.tries.length > 1 ? ` · tried ${route.tries.map(t => t.model).join(" → ")}` : "";
  const account = route.accountPin || route.account || "unknown";
  return maskEmails(`${arrow}${state}${served}${tries} · account ${account}`);
}

export function formatCard(card: MagpieQuotaCard, active = false, now = Date.now()): string {
  const titleParts = [
    card.alias || card.name,
    `(${[card.provider, card.kind, card.plan].filter(Boolean).join(", ")})`,
    card.from ? `via ${card.from}` : "",
    active ? "[current model]" : "",
  ].filter(Boolean);
  const lines = [titleParts.join(" ")];
  if (card.user) lines.push(`  Account: ${card.user}`);
  if (card.error) lines.push(`  Status: error — ${card.error}`);
  else if (card.readError) lines.push(`  Last read error: ${card.readError}`);
  lines.push(`  Read: ${formatTimestamp(card.readAt ?? card.asOf)}`);
  for (const window of card.windows) {
    lines.push(formatWindowLine(card, window, now));
  }
  if (card.balance) {
    lines.push(`  Balance: ${card.balance}`);
  }
  if (card.balanceSplit?.length) {
    for (const part of card.balanceSplit) {
      const label = part.label || part.name || "Part";
      const val = part.balance !== undefined
        ? `${part.balance}${part.unit ? ` ${part.unit}` : ""}`
        : part.amount !== undefined
          ? `${formatNumber(part.amount)}${part.unit ? ` ${part.unit}` : ""}`
          : "unknown";
      const exp = part.expiresAt ? `; expires ${formatTimestamp(part.expiresAt)}` : "";
      lines.push(`  ${label}: ${val}${exp}`);
    }
  }
  if (!card.windows.length && !card.balance) {
    lines.push("  no quota windows reported");
  }
  if (card.resets && card.resets.count > 0) {
    if (card.resets.byWindow) {
      lines.push(`  Usage limit resets: ${card.resets.fiveHour ?? 0} 5h, ${card.resets.weekly ?? 0} weekly (redeem on vendor page)`);
    } else {
      lines.push(`  Usage limit resets: ${card.resets.count} available (redeem from /magpie quota reset)`);
      for (const credit of card.resets.each ?? []) {
        const idLabel = credit.id ? `Reset ${credit.id}` : "Reset";
        lines.push(`  ${idLabel}: expires ${creditExpiry(credit, now)}`);
      }
    }
  }
  return maskEmails(lines.join("\n"));
}
