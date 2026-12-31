import type { Theme } from "@earendil-works/pi-coding-agent";
import { formatGroupOff, isGroup, type GroupOff } from "../../lib/groups.js";
import { cardKey } from "../../lib/usage.js";
import type { MagpieQuotaCard, MagpieSessionRoute } from "../../types/magpie.js";
import { maskEmails } from "../../utils/privacy.js";
import {
  assessWindow,
  isPercentWindow,
  isUnreadSinceReset,
  parseIsoMs,
  remainingPercent,
  windowLabel,
} from "../../utils/quotas-severity.js";

const LOW_ELSEWHERE_THRESHOLD = 20;
const STALE_AFTER_MS = 15 * 60_000;

function isFreshCard(card: MagpieQuotaCard, now: number): boolean {
  if (card.error) return false;
  const readMs = parseIsoMs(card.readAt ?? card.asOf);
  if (readMs === null) return true;
  return readMs <= now && now - readMs < STALE_AFTER_MS;
}

function lowElsewhereSummary(
  allCards: MagpieQuotaCard[],
  activeCards: MagpieQuotaCard[],
  now: number,
): string {
  const activeKeys = new Set(activeCards.map(cardKey));
  const lows: Array<{ card: MagpieQuotaCard; label: string; remaining: number }> = [];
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
  if (!lows.length) return "";
  lows.sort((a, b) => a.remaining - b.remaining);
  const first = lows[0]!;
  const who = first.card.alias || first.card.provider;
  const more = lows.length > 1 ? ` +${lows.length - 1}` : "";
  return `low: ${who} ${first.label} ${Math.round(first.remaining)}%${more}`;
}

export interface FormatStatusOptions {
  activeCards: MagpieQuotaCard[];
  allCards?: MagpieQuotaCard[];
  modelId?: string;
  route?: MagpieSessionRoute;
  groupOff?: GroupOff;
  theme?: Pick<Theme, "fg">;
  now?: number;
}

export function formatStatus(options: FormatStatusOptions): string {
  const { activeCards, allCards = activeCards, modelId, route, groupOff, theme, now = Date.now() } = options;
  const colorize = (color: "dim" | "warning" | "error" | "success" | "accent", text: string) =>
    theme ? theme.fg(color, text) : text;

  const segments: string[] = [];

  if (groupOff && modelId) {
    segments.push(colorize("error", `${modelId} ${formatGroupOff(groupOff, now)}`));
  } else if (modelId && route && (isGroup(modelId) || route.tries.length > 1) && route.model) {
    const fallback = route.tries.length > 1 ? ` fallback(${route.tries.length - 1})` : "";
    segments.push(colorize("accent", `${modelId} → ${route.model}${fallback}`));
  }

  for (const card of activeCards) {
    const title = card.alias || card.name;
    if (card.error) {
      segments.push(colorize("warning", `${title}: error`));
      continue;
    }
    const parts: string[] = [];
    for (const window of card.windows) {
      const label = windowLabel(window);
      if (isUnreadSinceReset(window)) {
        parts.push(colorize("dim", `${label}:?`));
        continue;
      }
      if (typeof window.limit === "number" && window.limit > 0 && typeof window.amount === "number") {
        const left = Math.max(0, Math.round(window.limit - window.amount));
        parts.push(`${label}:${left}/${Math.round(window.limit)}`);
        continue;
      }
      if (window.balance !== undefined) {
        const unit = window.unit ? ` ${window.unit}` : "";
        parts.push(`${label}:${window.balance}${unit}`);
        continue;
      }
      const remaining = remainingPercent(card, window);
      if (remaining === null) continue;
      const severity = assessWindow(card, window, now).severity;
      const color = severity === "critical" || severity === "high"
        ? "error"
        : severity === "warning"
          ? "warning"
          : "success";
      parts.push(colorize(color, `${label}:${Math.round(remaining)}%`));
    }
    if (card.balance) parts.push(`bal:${card.balance}`);
    if (card.resets && card.resets.count > 0) parts.push(`resets:${card.resets.count}`);
    segments.push(`${title} ${parts.join(" ") || "no usage data"}`);
  }

  const low = lowElsewhereSummary(allCards, activeCards, now);
  if (low) segments.push(colorize("warning", low));

  return maskEmails(segments.join(" · "));
}
