import type { Theme } from "@earendil-works/pi-coding-agent";
import type { QuotaDisplay, StatusMode } from "../../config.js";
import { formatGroupOff, isGroup, type GroupOff } from "../../lib/groups.js";
import { cardKey } from "../../lib/usage.js";
import type { MagpieQuotaCard, MagpieQuotaWindow, MagpieSessionRoute } from "../../types/magpie.js";
import { maskEmails } from "../../utils/privacy.js";
import {
  assessWindow,
  displayedPercent,
  formatTimeRemaining,
  isPercentWindow,
  isUnreadSinceReset,
  parseIsoMs,
  quotaColor,
  remainingPercent,
  windowLabel,
} from "../../utils/quotas-severity.js";

const LOW_ELSEWHERE_THRESHOLD = 20;
const STALE_AFTER_MS = 15 * 60_000;
const BAR_WIDTH = 4;

type ColorName = "dim" | "warning" | "error" | "success" | "accent";
type Colorize = (color: ColorName, text: string) => string;
type CompactMode = Exclude<StatusMode, "classic">;

interface LowElsewhere {
  card: MagpieQuotaCard;
  label: string;
  remaining: number;
}

function isFreshCard(card: MagpieQuotaCard, now: number): boolean {
  if (card.error) return false;
  const readMs = parseIsoMs(card.readAt ?? card.asOf);
  if (readMs === null) return true;
  return readMs <= now && now - readMs < STALE_AFTER_MS;
}

function lowElsewhereEntries(
  allCards: MagpieQuotaCard[],
  activeCards: MagpieQuotaCard[],
  now: number,
): LowElsewhere[] {
  const activeKeys = new Set(activeCards.map(cardKey));
  const lows: LowElsewhere[] = [];
  const seen = new Set<string>();
  for (const card of allCards) {
    const key = cardKey(card);
    if (activeKeys.has(key) || !isFreshCard(card, now)) continue;
    for (const window of card.windows) {
      if (!isPercentWindow(card, window)) continue;
      const remaining = remainingPercent(card, window);
      if (remaining === null || remaining >= LOW_ELSEWHERE_THRESHOLD) continue;
      const label = windowLabel(window);
      const dedupe = `${key}::${label}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      lows.push({ card, label, remaining });
    }
  }
  lows.sort((a, b) => a.remaining - b.remaining);
  return lows;
}

function lowElsewhereSummary(lows: LowElsewhere[], display: QuotaDisplay): string {
  if (!lows.length) return "";
  const first = lows[0]!;
  const who = first.card.alias || first.card.provider;
  const more = lows.length > 1 ? ` +${lows.length - 1}` : "";
  return `low: ${who} ${first.label} ${percentText(first.remaining, display)}${more}`;
}

function compactWindowLabel(window: Pick<MagpieQuotaWindow, "name" | "pool">): string {
  return windowLabel(window)
    .replace(/^weekly(?= \(|$)/, "7d")
    .replace(/^daily(?= \(|$)/, "1d");
}

function percentText(remaining: number, display: QuotaDisplay): string {
  const percent = displayedPercent(remaining, display);
  const text = percent > 0 && percent < 1 ? "<1%" : `${Math.round(percent)}%`;
  return display === "used" ? `${text} used` : text;
}

function countedValue(window: Pick<MagpieQuotaWindow, "amount" | "limit">, display: QuotaDisplay): number {
  const value = display === "used" ? window.amount! : window.limit! - window.amount!;
  return Math.max(0, Math.round(value));
}

function remainingCircle(percent: number): string {
  if (percent <= 0) return "○";
  if (percent <= 25) return "◔";
  if (percent <= 50) return "◑";
  if (percent < 90) return "◕";
  return "●";
}

function renderBar(percent: number): string {
  const filled = Math.max(0, Math.min(BAR_WIDTH, Math.round((percent / 100) * BAR_WIDTH)));
  return `${"█".repeat(filled)}${"░".repeat(BAR_WIDTH - filled)}`;
}

function formatClassicCard(
  card: MagpieQuotaCard,
  showProvider: boolean,
  now: number,
  colorize: Colorize,
  display: QuotaDisplay,
): string {
  const title = showProvider ? card.alias || card.name : "";
  if (card.error) return colorize("warning", title ? `${title}: error` : "error");
  const parts: string[] = [];
  for (const window of card.windows) {
    const label = windowLabel(window);
    if (isUnreadSinceReset(window)) {
      parts.push(colorize("dim", `${label}:?`));
      continue;
    }
    if (typeof window.limit === "number" && window.limit > 0 && typeof window.amount === "number") {
      const value = countedValue(window, display);
      const suffix = display === "used" ? " used" : "";
      parts.push(`${label}:${value}/${Math.round(window.limit)}${suffix}`);
      continue;
    }
    if (window.balance !== undefined) {
      const unit = window.unit ? ` ${window.unit}` : "";
      parts.push(`${label}:${window.balance}${unit}`);
      continue;
    }
    const remaining = remainingPercent(card, window);
    if (remaining === null) continue;
    parts.push(colorize(quotaColor(remaining), `${label}:${percentText(remaining, display)}`));
  }
  if (card.balance) parts.push(`bal:${card.balance}`);
  if (card.resets && card.resets.count > 0) parts.push(`resets:${card.resets.count}`);
  const body = parts.join(" ") || "no usage data";
  return title ? `${title} ${body}` : body;
}

function formatCompactWindow(
  card: MagpieQuotaCard,
  window: MagpieQuotaWindow,
  mode: CompactMode,
  now: number,
  colorize: Colorize,
  display: QuotaDisplay,
): string {
  const label = compactWindowLabel(window);
  if (isUnreadSinceReset(window)) return colorize("dim", `${label} ?`);
  if (typeof window.limit === "number" && window.limit > 0 && typeof window.amount === "number") {
    const value = countedValue(window, display);
    const unit = window.unit ? ` ${window.unit}` : "";
    const suffix = display === "used" ? " used" : "";
    return `${colorize("dim", label)} ${value}/${Math.round(window.limit)}${unit}${suffix}`;
  }
  if (window.balance !== undefined) {
    const unit = window.unit ? ` ${window.unit}` : "";
    return `${colorize("dim", label)} ${window.balance}${unit}`;
  }
  if (window.unlimited) return `${colorize("dim", label)} ${colorize("dim", "∞")}`;

  const remaining = remainingPercent(card, window);
  if (remaining === null) return colorize("dim", `${label} ?`);

  const severity = assessWindow(card, window, now).severity;
  const shown = displayedPercent(remaining, display);
  const pct = percentText(remaining, display);
  let value: string;
  if (mode === "minimal") value = remainingCircle(shown);
  else if (mode === "bar") value = `${renderBar(shown)} ${pct}`;
  else if (mode === "compact") value = `${remainingCircle(shown)} ${pct}`;
  else {
    const showPct = severity !== "none" || remaining <= 25;
    value = showPct ? `${remainingCircle(shown)} ${pct}` : remainingCircle(shown);
  }

  const resetMs = parseIsoMs(window.resetsAt);
  const reset = mode !== "minimal" &&
    (severity === "high" || severity === "critical") &&
    resetMs !== null && resetMs > now
    ? ` ${colorize("dim", `↻ ${formatTimeRemaining(resetMs, now)}`)}`
    : "";
  return `${colorize("dim", label)} ${colorize(quotaColor(remaining), value)}${reset}`;
}

function formatCompactCard(
  card: MagpieQuotaCard,
  mode: CompactMode,
  showProvider: boolean,
  now: number,
  colorize: Colorize,
  display: QuotaDisplay,
): string {
  const title = showProvider ? card.alias || card.name : "";
  if (card.error) return colorize("warning", title ? `${title}: error` : "error");
  // A subscription may also list a wallet, spending cap and reset credits.
  // Keep those details on the dashboard when there are quota gauges to show.
  const focus = (mode === "adaptive" || mode === "minimal") &&
    card.windows.some(window => isPercentWindow(card, window));
  const windows = focus
    ? card.windows.filter(window => window.balance === undefined && !(window.limit && window.amount !== undefined))
    : card.windows;
  const parts = windows.map(window => formatCompactWindow(card, window, mode, now, colorize, display));
  if (!focus) {
    if (card.balance) parts.push(`${colorize("dim", "bal:")}${card.balance}`);
    if (card.resets && card.resets.count > 0) parts.push(`${colorize("dim", "resets:")}${card.resets.count}`);
  }
  const body = parts.join("  ") || "no usage data";
  return title ? `${colorize("dim", title)}  ${body}` : body;
}

function countCardWarnings(card: MagpieQuotaCard, now: number): number {
  if (card.error) return 1;
  let count = 0;
  for (const window of card.windows) {
    if (assessWindow(card, window, now).severity !== "none") count++;
  }
  return count;
}

export interface FormatStatusOptions {
  activeCards: MagpieQuotaCard[];
  allCards?: MagpieQuotaCard[];
  modelId?: string;
  route?: MagpieSessionRoute;
  groupOff?: GroupOff;
  theme?: Pick<Theme, "fg">;
  now?: number;
  mode?: StatusMode;
  showProvider?: boolean;
  quotaDisplay?: QuotaDisplay;
}

export function formatStatus(options: FormatStatusOptions): string {
  const {
    activeCards,
    allCards = activeCards,
    modelId,
    route,
    groupOff,
    theme,
    now = Date.now(),
    mode = "adaptive",
    showProvider = true,
    quotaDisplay = "remaining",
  } = options;
  const colorize: Colorize = (color, text) => (theme ? theme.fg(color, text) : text);

  const segments: string[] = [];

  if (groupOff && modelId) {
    segments.push(colorize("error", `${modelId} ${formatGroupOff(groupOff, now)}`));
  } else if (modelId && route && (isGroup(modelId) || route.tries.length > 1) && route.model) {
    const fallback = route.tries.length > 1 ? ` fallback(${route.tries.length - 1})` : "";
    segments.push(colorize("accent", `${modelId} → ${route.model}${fallback}`));
  }

  const lows = lowElsewhereEntries(allCards, activeCards, now);

  if (mode === "classic") {
    for (const card of activeCards) {
      segments.push(formatClassicCard(card, showProvider, now, colorize, quotaDisplay));
    }
    if (lows.length) {
      const low = lowElsewhereSummary(lows, quotaDisplay);
      segments.push(colorize(quotaColor(lows[0]!.remaining), low));
    }
  } else {
    const [primary, ...hidden] = activeCards;
    if (primary) {
      segments.push(formatCompactCard(primary, mode, showProvider, now, colorize, quotaDisplay));
      if (hidden.length) segments.push(colorize("dim", `+${hidden.length}`));
    }
    let extraWarnings = lows.length;
    for (const card of hidden) extraWarnings += countCardWarnings(card, now);
    if (extraWarnings > 0) segments.push(colorize("warning", `⚠ ${extraWarnings}`));
  }

  return maskEmails(segments.join(" · "));
}
